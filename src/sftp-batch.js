/** 在已授权的清单内复用连接，按输入顺序保存各项结果。 */
import { posix } from 'node:path';
import { maskSecrets } from './api-client.js';
import { formatBytes } from './read-format.js';
import {
  buildConnectOptions, closeClient, defaultClientFactory, maskCredentialText, operationError, raceAbort,
  REFUSED_RE, resolveStartShSnapshot, runClientOperation, statDownloadSize,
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

/** 首个名额可排队，附加连接只使用当下空闲名额。 */
async function connectWorkers(spec, clients) {
  const { pool, concurrency, signal, credential, clientFactory = defaultClientFactory } = spec;
  if (pool.activeCount() >= pool.getMax()) spec.onProgress?.(`等待并发槽位（${pool.activeCount()}/${pool.getMax()} 使用中）…`);
  await pool.acquire(signal);
  let count = 1;
  while (count < concurrency && !signal?.aborted && pool.tryAcquire()) count++;
  const errors = [];
  await Promise.all(Array.from({ length: count }, async () => {
    let client;
    try {
      if (signal?.aborted) throw signal.reason;
      client = clientFactory();
      await raceAbort(client.connect(buildConnectOptions(credential)), signal);
      clients.push(client);
      spec.metrics.open++;
      spec.metrics.peak = Math.max(spec.metrics.peak, spec.metrics.open);
    } catch (err) {
      errors.push(err);
      await closeClient(client);
      pool.release();
    }
  }));
  return errors;
}

export async function runSftpBatch(spec) {
  const { batch, signal, credential, pool, resume, onItem, onProgress } = spec;
  const { operation, files, maxBytes, directories } = batch;
  const safe = text => maskSecrets(maskCredentialText(String(text ?? ''), credential));
  const startedAt = Date.now();
  spec.metrics = { open: 0, peak: 0 };
  const clients = [];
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
  let snapshot;
  let last = 0;
  const stopped = () => Boolean(message || signal?.aborted);
  function progress(force = false) {
    if (!onProgress || (!force && Date.now() - last < 500)) return;
    last = Date.now();
    const size = operation === 'delete' ? '' : ` · ${formatBytes(bytes + inFlightBytes)}/${formatBytes(totalBytes)}`;
    onProgress(`已完成 ${done}/${files.length} 项${size}`);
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
      if (!stopped()) snapshot = await raceAbort(resolveStartShSnapshot(clients[0]), signal);
      if (!stopped()) unconfirmed = await checkNewSources(batch, signal);
    }
    if (operation !== 'download') return;
    await distribute(clients, files, stopped, async (client, file, index) => {
      const item = items[index];
      try {
        item.bytes = await raceAbort(statDownloadSize(client, file.remote), signal);
        totalBytes += item.bytes;
        if (totalBytes > maxBytes) message = `远程文件总大小 ${formatBytes(totalBytes)} 超过受限传输配额（${formatBytes(maxBytes)}）：未写入本地文件。`;
      } catch (err) {
        item.status = signal?.aborted ? 'aborted' : 'failed';
        item.note = safe(err?.message).slice(0, 200);
        onItem?.(safe(itemLine(item)));
        if (err?.disconnected) {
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
        catch (err) { message = safe(err.message); throw err; }
      };
      const result = await runClientOperation(client, {
        operation, remote: file.remote, local: file.abs ?? file.local, credential, signal, resume,
        sizeBytes: file.bytes, sizeMB: file.bytes / 1048576, snapshot,
        uploadWriteConcurrency: spec.uploadWriteConcurrency, uploadChunkSizeBytes: spec.uploadChunkSizeBytes,
        remoteSize: item.bytes, maxBytes, consumeBytes, validateLocalWrite,
        onProgress: files.length === 1 ? onProgress : undefined,
        onBytes: onProgress && files.length > 1 ? onBytes : undefined,
      });
      item.status = 'done';
      item.note = safe(files.length === 1 || resume ? result : operation === 'upload' ? result.split('\n').slice(1).join(' ') : '');
      bytes += item.bytes ?? 0;
      done++;
    } catch (err) {
      item.status = err?.unknown ? 'unknown' : signal?.aborted || err?.aborted ? 'aborted' : 'failed';
      item.note = item.status === 'aborted' ? '已取消（收到中止信号）' : safe(err?.message || err).slice(0, 200);
      if (err?.disconnected) return false;
    } finally {
      inFlightBytes -= currentBytes;
      if (item.status !== 'not-started') onItem?.(safe(itemLine(item)));
      progress();
    }
  }
  try {
    const errors = await connectWorkers(spec, clients);
    if (!clients.length && !signal?.aborted) {
      if (errors.some(err => REFUSED_RE.test(err?.message))) return { ok: false, refused: true };
      message = `SFTP 连接失败：${safe(errors[0]?.message).slice(0, 200)}`;
    }
    if (!stopped()) await preflight();
    await distribute(clients.filter(client => !disconnected.has(client)), files, stopped, execute);
    if (!stopped() && items.some(item => item.status === 'not-started')) message = '没有可用的 SFTP 连接，剩余项目未开始。';
  } catch (err) {
    if (!signal?.aborted) message = safe(err?.message || err).slice(0, 300);
  } finally {
    await Promise.all(clients.map(async client => {
      try { await closeClient(client); } finally { spec.metrics.open--; pool.release(); }
    }));
    progress(true);
  }
  const aborted = signal?.aborted === true;
  const text = renderBatchOutcome({ items, preview: batch, aborted, changedSources, unconfirmed, message });
  const elapsedMs = Date.now() - startedAt;
  const metrics = { connectionLimit: spec.transferLimit ?? spec.concurrency, peakConnections: spec.metrics.peak, elapsedMs,
    filesPerSecond: elapsedMs > 0 ? done * 1000 / elapsedMs : null };
  const summary = String.fromCharCode(10) + '连接上限 ' + metrics.connectionLimit + ' · 实测峰值 ' + metrics.peakConnections
    + ' · 含排队耗时 ' + elapsedMs + ' ms' + (metrics.filesPerSecond === null ? '' : ' · 成功文件/秒 ' + metrics.filesPerSecond.toFixed(2));
  return { ok: done === items.length && !aborted, items, aborted, metrics, text: safe(text + summary) };
}
