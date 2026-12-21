/** 在已授权的清单内复用连接，按输入顺序保存各项结果。 */
import { posix } from 'node:path';
import { maskSecrets, safeText } from './safe-text.js';
import { classifySftpError } from './errors.js';
import { formatBytes } from './read-format.js';
import { recordSftpEvent } from './diagnostics.js';
import {
  buildConnectOptions, closeClient, defaultClientFactory, maskCredentialText, operationError, raceAbort,
  REFUSED_RE, runClientOperation, statDownloadSize,
} from './sftp-client.js';
import { checkNewSources, itemLine, renderBatchOutcome, verifyPlannedSources } from './sftp-transfer.js';

/** 每个可用连接只处理一项在途操作，异常后等其他工作单元收尾。 */
async function distribute(clients, entries, stopped, visit) {
  let next = 0;
  let error;
  await Promise.all(clients.map(async client => {
    while (!error && !stopped() && next < entries.length) {
      const index = next++;
      try {
        if (await visit(client, entries[index], index) === false) break;
      } catch (err) {
        error = err;
      }
    }
  }));
  if (error) throw error;
}

/** 共享建目录请求。明确失败允许后续项重试，结果未知时禁止自动重放。 */
function directoryCache(signal) {
  const created = new Map();
  return async (client, directory) => {
    if (directory === '/' || directory === '.' || directory === '~') return;
    const pending = created.get(directory);
    if (pending) {
      try { await pending; }
      catch (err) {
        // 只有发送请求的连接发生了断连，等待者没有写入文件。
        if (err.unknown) throw new Error('父目录创建结果未知，文件未上传，请先核对远端目录。');
        throw err;
      }
      return;
    }
    const promise = raceAbort(client.mkdir(directory, true), signal).catch(cause => {
      const err = operationError(cause, true);
      if (!err.unknown) created.delete(directory);
      throw err;
    });
    created.set(directory, promise);
    return promise;
  };
}

async function checkUploadRoots(client, directories, signal) {
  for (const root of new Set(directories.map(dir => dir.remoteRoot))) {
    if (signal?.aborted) return;
    let info;
    try {
      info = await raceAbort(client.stat(root), signal);
    } catch (err) {
      if (err.code === 2 || err.code === 'ENOENT' || /no such file|not exist/i.test(err.message)) continue;
      throw err;
    }
    const directory = typeof info?.isDirectory === 'function' ? info.isDirectory() : info?.isDirectory;
    if (!directory && info?.type !== 'd') {
      throw new Error(`远程目标 ${root} 已存在且不是目录，不能作为批量上传根目录；未写入任何远程文件。`);
    }
  }
}

/**
 * 首个名额排队（多 job 竞争时 FIFO 等待既有槽位释放），附加连接只使用当下空闲名额；
 * 接池时优先取池内同实例空闲连接。
 */
async function connectWorkers(spec, clients, handles) {
  const { pool, concurrency, signal, credential, clientFactory = defaultClientFactory, connectionPool } = spec;
  if (pool.activeCount() >= pool.getMax()) spec.onProgress?.(`等待并发槽位（${pool.activeCount()}/${pool.getMax()} 使用中）…`);
  await pool.acquire(signal);
  let count = 1;
  while (count < concurrency && !signal?.aborted && pool.tryAcquire()) count++;
  const errors = [];
  await Promise.all(Array.from({ length: count }, async () => {
    let client;
    let handle = null;
    try {
      if (signal?.aborted) throw signal.reason;
      if (connectionPool) {
        // 仅当调用方显式注入工厂时覆盖池创建时的工厂（未注入时由池自行决定）。
        handle = await connectionPool.acquire(spec.instanceId, credential, signal, spec.clientFactory);
        client = handle.client;
      } else {
        client = clientFactory();
        await raceAbort(client.connect(buildConnectOptions(credential)), signal);
      }
      clients.push(client);
      handles.push(handle);
      spec.metrics.open++;
      spec.metrics.peak = Math.max(spec.metrics.peak, spec.metrics.open);
    } catch (err) {
      errors.push(err);
      if (handle) handle.discard();
      else await closeClient(client);
      pool.release();
    }
  }));
  return { errors };
}

export async function runSftpBatch(spec) {
  const { batch, signal, credential, pool, resume, onItem, onProgress } = spec;
  const { operation, files, maxBytes, directories } = batch;
  const safe = text => maskSecrets(maskCredentialText(safeText(text, { limit: Number.MAX_SAFE_INTEGER, fallback: '' }), credential));
  const startedAt = Date.now();
  spec.metrics = { open: 0, peak: 0 };
  const clients = [];
  const handles = [];
  const disconnected = new Set();
  const items = files.map(file => ({ remote: file.remote, local: file.local, rel: file.rel, bytes: file.bytes, status: 'not-started' }));
  const changedSources = [];
  const mkdir = directoryCache(signal);
  let unconfirmed;
  let message = '';
  let done = 0;
  let bytes = 0;
  let inFlightBytes = 0;
  let totalBytes = batch.totalBytes;
  let remaining = maxBytes;
  let last = 0;
  const facts = { aborted: false, unknown: false, disconnected: false, refused: false };
  let lastFailure;
  const pendingObservers = new Set();
  function remember(error) {
    const failure = classifySftpError(error);
    for (const key of Object.keys(facts)) facts[key] ||= failure[key];
    lastFailure = { ...failure, message: safe(failure.message) };
    return failure;
  }
  function emit(callback, text) {
    if (typeof callback !== 'function') return;
    const failed = error => {
      remember(error);
      message ||= `SFTP 任务输出失败：${safe(error).slice(0, 200)}`;
    };
    try {
      let pending;
      pending = Promise.resolve(callback(safe(text))).catch(failed).finally(() => pendingObservers.delete(pending));
      pendingObservers.add(pending);
    } catch (error) { failed(error); }
  }
  const stopped = () => Boolean(message || signal?.aborted);
  function progress(force = false) {
    if (!onProgress || (!force && Date.now() - last < 500)) return;
    last = Date.now();
    // Full access 文件清单下载的大小在执行期 fstat 后逐文件得知：分母未知时只显示已传输字节。
    const knownTotal = operation !== 'delete' && Number.isFinite(totalBytes) && totalBytes > 0;
    const size = knownTotal ? ` · ${formatBytes(bytes + inFlightBytes)}/${formatBytes(totalBytes)}`
      : operation === 'delete' ? '' : ` · ${formatBytes(bytes + inFlightBytes)}`;
    emit(onProgress, `已完成 ${done}/${files.length} 项${size}`);
  }
  function consumeBytes(delta) {
    if (remaining === undefined) return;
    if (delta > remaining) {
      message = '实际下载总量超过受限传输配额，已停止领取新项。';
      throw new Error(message);
    }
    remaining -= delta;
  }
  async function preflight() {
    if (operation === 'upload') {
      await checkUploadRoots(clients[0], directories, signal);
      if (!stopped()) unconfirmed = await checkNewSources(batch, signal);
    }
    if (operation !== 'download') return;
    if (maxBytes === undefined) {
      // Full access 无配额概念：不做批级逐文件 stat——大小在执行期 open+fstat 取得（每文件省 1 往返），
      // 普通文件判断/大小合法性/单文件超配额检查仍在写入前完成（downloadToLocal validateSize）。
      // 受限下载（maxBytes 有配额）保持下方批级逐文件 stat：配额预检在任何写入前完成。
      return;
    }
    await distribute(clients, files, stopped, async (client, file, index) => {
      const item = items[index];
      try {
        item.bytes = await raceAbort(statDownloadSize(client, file.remote), signal);
        totalBytes += item.bytes;
        if (totalBytes > maxBytes) message = `远程文件总大小 ${formatBytes(totalBytes)} 超过受限传输配额（${formatBytes(maxBytes)}）：未写入本地文件。`;
      } catch (err) {
        const failure = remember(err);
        item.status = signal?.aborted ? 'aborted' : 'failed';
        item.note = safe(err).slice(0, 200);
        emit(onItem, itemLine(item));
        if (failure.disconnected) {
          disconnected.add(client);
          return false;
        }
      }
    });
  }
  async function execute(client, file, index) {
    const item = items[index];
    if (item.status !== 'not-started') return;
    let currentBytes = 0;
    const onBytes = value => {
      if (!Number.isFinite(value) || value < 0 || value > item.bytes || item.status !== 'not-started') return;
      inFlightBytes += value - currentBytes;
      currentBytes = value;
      progress();
    };
    try {
      if (operation === 'upload') {
        const { changed } = await verifyPlannedSources([file], signal);
        if (changed.length) {
          changedSources.push(changed[0]);
          throw new Error(changed[0].note);
        }
        if (stopped()) return;
        if (file.root) await mkdir(client, file.root);
        if (stopped()) return;
        await mkdir(client, posix.dirname(file.remote));
      }
      if (stopped()) return;
      const validateLocalWrite = async () => {
        try { await file.validateLocalWrite(); }
        catch (err) { message = safe(err); throw err; }
      };
      const result = await runClientOperation(client, {
        operation, remote: file.remote, local: file.abs ?? file.local, credential, signal, resume,
        sizeBytes: file.bytes, sizeMB: file.bytes / 1048576,
        uploadWriteConcurrency: spec.uploadWriteConcurrency, uploadChunkSizeBytes: spec.uploadChunkSizeBytes,
        downloadReadConcurrency: spec.downloadReadConcurrency,
        remoteSize: maxBytes === undefined ? undefined : item.bytes, maxBytes, consumeBytes, validateLocalWrite,
        onSize: maxBytes === undefined ? (size) => {
          // Full access：大小一律执行期取得（含目录展开项，readdir 快照只用于审批摘要），回填清单供进度与完成字节数累计。
          item.bytes = size;
          totalBytes += size;
        } : undefined,
        onProgress: files.length === 1 ? line => emit(onProgress, line) : undefined,
        onBytes: onProgress && files.length > 1 ? onBytes : undefined,
      });
      item.status = 'done';
      item.note = safe(files.length === 1 || resume ? result : operation === 'upload' ? result.split('\n').slice(1).join(' ') : '');
      bytes += item.bytes ?? 0;
      done++;
    } catch (err) {
      const failure = remember(err);
      item.status = failure.unknown ? 'unknown' : signal?.aborted || failure.aborted ? 'aborted' : 'failed';
      item.note = item.status === 'aborted' ? '已取消（收到中止信号）' : safe(err).slice(0, 200);
      if (failure.disconnected) {
        disconnected.add(client);
        return false;
      }
    } finally {
      inFlightBytes -= currentBytes;
      if (item.status !== 'not-started') emit(onItem, itemLine(item));
      progress();
    }
  }
  try {
    const { errors } = await connectWorkers({ ...spec, onProgress: line => emit(onProgress, line) }, clients, handles);
    for (const error of errors) remember(error);
    if (!clients.length && !signal?.aborted) {
      facts.refused = errors.some(err => REFUSED_RE.test(safeText(err, { limit: 4000 })));
      message = `SFTP 连接${facts.refused ? '被拒绝或认证失败' : '失败'}：${safe(errors[0]).slice(0, 200)}`;
    }
    if (clients.length && !stopped()) await preflight();
    await distribute(clients.filter(client => !disconnected.has(client)), files, stopped, execute);
    if (!stopped() && items.some(item => item.status === 'not-started')) message = '没有可用的 SFTP 连接，剩余项目未开始。';
  } catch (err) {
    remember(err);
    if (!signal?.aborted) message = safe(err).slice(0, 300);
  } finally {
    await Promise.all(clients.map(async (client, index) => {
      const handle = handles[index];
      const healthy = !disconnected.has(client) && !(signal?.aborted === true);
      try {
        if (handle) {
          // 接池路径：健康连接归还；断连/取消连接丢弃关闭。
          if (healthy) handle.release(true);
          else handle.discard();
        } else {
          await closeClient(client);
        }
      } finally { spec.metrics.open--; pool.release(); }
    }));
    progress(true);
  }
  while (pendingObservers.size) await Promise.all([...pendingObservers]);
  const aborted = signal?.aborted === true || facts.aborted;
  facts.aborted = aborted;
  facts.unknown ||= items.some(item => item.status === 'unknown');
  const ok = done === items.length && !aborted && !message;
  const category = facts.unknown ? 'unknown' : aborted ? 'aborted' : facts.refused ? 'refused' : facts.disconnected ? 'disconnected' : 'internal';
  const failure = ok ? undefined : { ...lastFailure, ...facts, code: `SIMPFUN_SFTP_${category === 'internal' ? 'FAILED' : category.toUpperCase()}`, domain: 'sftp', category, message: safe(message || lastFailure?.message || 'SFTP 批次未全部完成。') };
  const text = renderBatchOutcome({ items, preview: batch, aborted, changedSources, unconfirmed, message });
  const elapsedMs = Date.now() - startedAt;
  const metrics = { connectionLimit: spec.transferLimit ?? spec.concurrency, peakConnections: spec.metrics.peak, elapsedMs,
    filesPerSecond: elapsedMs > 0 ? done * 1000 / elapsedMs : null };
  const summary = String.fromCharCode(10) + '连接上限 ' + metrics.connectionLimit + ' · 实测峰值 ' + metrics.peakConnections
    + ' · 含排队耗时 ' + elapsedMs + ' ms' + (metrics.filesPerSecond === null ? '' : ' · 成功文件/秒 ' + metrics.filesPerSecond.toFixed(2));
  try {
    recordSftpEvent({
      operation,
      instanceId: spec.instanceId,
      outcome: facts.unknown ? 'unknown' : aborted ? 'aborted' : ok ? 'ok' : facts.refused ? 'refused' : 'failed',
      durationMs: elapsedMs,
      errorClass: facts.disconnected ? 'disconnect' : facts.refused ? 'refused' : aborted ? 'aborted' : ok ? null : 'other',
      message: message || lastFailure?.message || '',
      code: failure?.code,
      ...facts,
    });
  } catch {
    // 诊断失败不影响批次结果
  }
  return { ok, items, ...facts, refused: !clients.length && facts.refused, failure, metrics, text: safe(text + summary) };
}
