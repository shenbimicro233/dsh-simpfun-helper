/**
 * SFTP 客户端（ssh2-sftp-client）。
 */

import Client from 'ssh2-sftp-client';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname } from 'node:path';
import { maskSecrets } from './api-client.js';
import { joinRemotePath } from './sftp-transfer.js';

/** 输出文本上限（字节字符数），超限截断并附提示。 */
export const SFTP_OUTPUT_LIMIT = 4096;

/** read 读回内存上限：32KB / 200 行（超限提示改用 download）。 */
export const DEFAULT_READ_MAX_BYTES = 32 * 1024;
export const DEFAULT_READ_MAX_LINES = 200;

/** list 单次展示条目上限。 */
export const DEFAULT_LIST_LIMIT = 200;

/** 单文件上传并行 WRITE 请求数默认值（与 ssh2 fastPut 默认一致）。 */
export const DEFAULT_UPLOAD_WRITE_CONCURRENCY = 64;

/** 单文件上传 WRITE 块大小默认值（与 ssh2 fastPut 默认一致）。 */
export const DEFAULT_UPLOAD_CHUNK_SIZE_BYTES = 32768;

/** WRITE 块大小下限：过小的块只会放大协议往返开销。 */
export const MIN_UPLOAD_CHUNK_SIZE_BYTES = 1024;

/** 单文件并行 WRITE 请求数上限：限制最坏内存占用并降低远端限流风险。 */
export const MAX_UPLOAD_WRITE_CONCURRENCY = 256;

/** WRITE 块大小上限：限制最坏内存占用并降低远端兼容性风险。 */
export const MAX_UPLOAD_CHUNK_SIZE_BYTES = 1024 * 1024;

/** 并行写入缓冲上限：即使用户同时调高并发与块大小，也避免内存失控。 */
export const MAX_UPLOAD_BUFFER_BYTES = 64 * 1024 * 1024;

/** 连接被拒/认证失败特征（命中后强制刷新凭据重试一次）。 */
const REFUSED_RE = /connection refused|econnrefused|authentication|auth fail|permission denied/i;

/** 缺省客户端工厂：生产代码走真实 ssh2-sftp-client；测试注入 fake 工厂。 */
export function defaultClientFactory() {
  return new Client();
}

/** 由凭据四元组构造连接参数（port 归一为数字；四元组只进本对象）。 */
export function buildConnectOptions(credential) {
  const port = Number(credential.port);
  return {
    host: credential.ip,
    port: Number.isFinite(port) && port > 0 ? port : 22,
    username: credential.user_name,
    password: credential.password,
  };
}

function ensureNotAborted(signal) {
  if (signal && signal.aborted) {
    const err = new Error('SFTP 操作已取消（收到中止信号）');
    err.aborted = true;
    throw err;
  }
}

/** 尽力关闭客户端（幂等；失败静默——连接已由 finally 兜底）。 */
async function closeClient(client) {
  if (!client || typeof client.end !== 'function') return;
  try {
    await Promise.resolve(client.end());
  } catch {
    // 连接已断/已关闭：无需处理
  }
}

/** 让操作与中止信号竞速：abort 时立刻关闭底层连接并抛 aborted 错误。 */
function raceAbort(promise, signal, onAbort) {
  if (!signal) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      if (onAbort) onAbort();
      const err = new Error('SFTP 操作已取消（收到中止信号）');
      err.aborted = true;
      reject(err);
    };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abort);
        reject(err);
      },
    );
  });
}

/**
 * 四元组零外泄兜底：把凭据四元组的任一字段值从文本中替换为 ***。
 * maskSecrets 只覆盖常见形态（sftp:// URL、password 字段），此处直接按值擦除。
 */
function maskCredentialText(text, credential) {
  let out = text;
  const values = credential
    ? [credential.password, credential.user_name, credential.ip, credential.port]
    : [];
  for (const value of values) {
    if (typeof value === 'string' && value !== '') {
      out = out.split(value).join('***');
    }
  }
  return out;
}

/** 有界脱敏文本（超过上限截断并附提示）。 */
function boundText(text) {
  if (text.length <= SFTP_OUTPUT_LIMIT) return text;
  return text.slice(0, SFTP_OUTPUT_LIMIT) + '\n（输出已截断至 4KB）';
}

function isDirectoryEntry(entry) {
  if (!entry) return false;
  if (typeof entry.isDirectory === 'function') return entry.isDirectory();
  if (entry.type === 'd' || entry.type === 'directory') return true;
  return entry.isDirectory === true;
}

function statSaysDirectory(info) {
  if (!info) return false;
  if (typeof info.isDirectory === 'function') return info.isDirectory();
  if (info.type === 'd' || info.type === 'directory') return true;
  return info.isDirectory === true;
}

/** 读取 Stats 上的布尔标志（容忍方法形态与布尔属性形态；ssh2 Stats 两种都存在）。 */
function statFlag(info, flag) {
  if (!info) return undefined;
  const value = typeof info[flag] === 'function' ? info[flag]() : info[flag];
  return value === true;
}

/** mode 渲染为 '0o' + 3 位以上八进制（如 0o755、0o4755）。 */
function octalMode(mode) {
  return `0o${(mode & 0o7777).toString(8).padStart(3, '0')}`;
}

/** 有界错误摘要（完整脱敏在 runSftpOperation 出口统一做）。 */
function shortErr(err) {
  return String((err && err.message) || err).slice(0, 160);
}

function formatSize(size) {
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1048576) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / 1048576).toFixed(1)}MB`;
}

/** 进度行节流发射器：至少 500ms 一次；force 跳过节流；文本先脱敏。 */
function makeProgressReporter(onProgress, credential) {
  if (typeof onProgress !== 'function') return null;
  let lastEmit = 0;
  const safe = (line) => {
    try {
      onProgress(maskSecrets(maskCredentialText(String(line ?? ''), credential)));
    } catch {
      // 观察者失败不影响传输本身
    }
  };
  return {
    line(line, force = false) {
      const now = Date.now();
      if (!force && now - lastEmit < 500) return;
      lastEmit = now;
      safe(line);
    },
  };
}

/** 上传流逐字节计数器：回调接收累计字节数。 */
class CountTransform extends Transform {
  constructor(onTick) {
    super();
    this.sent = 0;
    this.onTick = onTick;
  }

  _transform(chunk, _encoding, callback) {
    this.sent += chunk.length;
    if (typeof this.onTick === 'function') this.onTick(this.sent);
    callback(null, chunk);
  }
}

/** 本地文件大小：优先取传入值，否则 stat；都失败返回 null。 */
async function resolveLocalSize(sizeBytes, local) {
  if (Number.isFinite(sizeBytes)) return sizeBytes;
  try {
    const info = await stat(local);
    return Number.isFinite(info && info.size) ? info.size : null;
  } catch {
    return null;
  }
}

/** 归一化正整数值：非法/低于下限回默认，超过上限按上限夹取。 */
function normalizePositiveInteger(value, fallback, min, max = Number.POSITIVE_INFINITY) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < min) return fallback;
  return Math.min(Math.floor(num), max);
}

/** 底层 SFTP open → Promise（保持方法调用形式，避免 this 丢失）。 */
function sftpOpen(sftp, path, flags) {
  return new Promise((resolve, reject) => {
    sftp.open(path, flags, (err, handle) => (err ? reject(err) : resolve(handle)));
  });
}

/** 底层 SFTP write → Promise。 */
function sftpWrite(sftp, handle, buffer, offset, length, position) {
  return new Promise((resolve, reject) => {
    sftp.write(handle, buffer, offset, length, position, (err, bytes) => {
      if (err) reject(err);
      else resolve(bytes);
    });
  });
}

/** 底层 SFTP close → Promise；清理失败不掩盖主错误。 */
function sftpClose(sftp, handle) {
  return new Promise((resolve, reject) => {
    sftp.close(handle, (err) => (err ? reject(err) : resolve()));
  });
}

/** 底层 SFTP fstat → Promise；用于校验恢复/最终写入结果。 */
function sftpFstat(sftp, handle) {
  return new Promise((resolve, reject) => {
    sftp.fstat(handle, (err, stats) => (err ? reject(err) : resolve(stats)));
  });
}

/** 底层 SFTP fsetstat → Promise；用于关闭句柄前恢复远端文件长度。 */
function sftpFsetstat(sftp, handle, attrs) {
  return new Promise((resolve, reject) => {
    sftp.fsetstat(handle, attrs, (err) => (err ? reject(err) : resolve()));
  });
}

/** 判断底层客户端是否具备安全并行续传所需的全部 API。 */
function supportsParallelResume(client) {
  const sftp = client && client.sftp;
  return Boolean(
    sftp
    && typeof sftp.open === 'function'
    && typeof sftp.write === 'function'
    && typeof sftp.close === 'function'
    && typeof sftp.fstat === 'function'
    && typeof sftp.fsetstat === 'function',
  );
}

/** 渲染 list 结果（目录加 / 后缀区分、文件带大小；有界）。 */
function formatListing(remote, entries, limit) {
  const head = `远程目录 ${remote} 列表：`;
  if (!Array.isArray(entries) || entries.length === 0) {
    return `${head}\n（空目录或无可列出内容）`;
  }
  const shown = entries.slice(0, limit).map((entry) => {
    const name = String((entry && entry.name) ?? '');
    if (isDirectoryEntry(entry)) return `${name}/`;
    const sizeNote = formatSize(entry && entry.size);
    return sizeNote ? `${name}（${sizeNote}）` : name;
  });
  const truncNote = entries.length > limit
    ? `\n（仅显示前 ${limit} 项，共 ${entries.length} 项；如需完整列表请缩小目录范围）`
    : '';
  return boundText(`${head}\n${shown.join('\n')}${truncNote}`);
}

/** 渲染 stat 元数据（类型/大小/mode/uid/gid/修改时间；缺失字段如实标注未知，绝不编造）。 */
function formatStat(remote, info) {
  if (!info) {
    return `远程文件 ${remote} 元数据不可读（服务端未返回信息）。`;
  }
  const type = statFlag(info, 'isDirectory') ? '目录'
    : statFlag(info, 'isFile') ? '文件'
      : statFlag(info, 'isSymbolicLink') ? '符号链接' : '其他';
  const mode = Number.isFinite(info.mode) ? octalMode(info.mode) : '未知';
  const uid = Number.isFinite(info.uid) ? String(info.uid) : '未知';
  const gid = Number.isFinite(info.gid) ? String(info.gid) : '未知';
  const sizeNote = formatSize(info.size) || (Number.isFinite(info.size) ? `${info.size} B` : '未知');
  const mtime = Number.isFinite(info.modifyTime) && info.modifyTime > 0
    ? new Date(info.modifyTime).toISOString()
    : '未知';
  return boundText(
    `远程文件 ${remote} 元数据：类型 ${type}，大小 ${sizeNote}，mode ${mode}，uid ${uid}，gid ${gid}，修改时间 ${mtime}。`,
  );
}

/** 读取远程文件内容（限流收集；超限返回改用 download 的建议文案）。 */
async function readRemoteFile(client, remote, readMaxBytes, readMaxLines) {
  const stream = await client.get(remote);
  const chunks = [];
  let total = 0;
  let oversize = false;
  for await (const chunk of stream) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += part.length;
    if (total > readMaxBytes) {
      oversize = true;
      if (typeof stream.destroy === 'function') stream.destroy();
      break;
    }
    chunks.push(part);
  }
  if (oversize) {
    return `远程文件 ${remote} 超过读取上限（>32KB）：请改用 download 操作保存到本地路径查看。`;
  }
  const content = Buffer.concat(chunks).toString('utf8');
  // 行数统计：split 末尾若因行尾换行产生空段，不计入行数（200 行文本文件不应误判超限）。
  let lineCount = content.split(/\r?\n/).length;
  if (content.endsWith('\n')) lineCount -= 1;
  if (lineCount > readMaxLines) {
    return `远程文件 ${remote} 超过读取上限（当前 ${lineCount} 行，上限 ${readMaxLines} 行）：请改用 download 操作保存到本地路径查看。`;
  }
  return `远程文件 ${remote} 内容：\n${maskSecrets(content)}`;
}

/** edit 读回上限（与 write 的 1MB 上限对齐：读回结果必须仍能走 write 写回）。 */
const EDIT_READ_MAX_BYTES = 1048576;

/** edit 用全文读回（无行数上限，字节数受 EDIT_READ_MAX_BYTES 约束）；超限返回改用 download 的建议。 */
async function readRemoteTextForEdit(client, remote) {
  const stream = await client.get(remote);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += part.length;
    if (total > EDIT_READ_MAX_BYTES) {
      if (typeof stream.destroy === 'function') stream.destroy();
      return {
        ok: false,
        message: `远程文件 ${remote} 超过 edit 读回上限（>1MB）：请改用 download 下载到本地编辑后再 upload 回传。`,
      };
    }
    chunks.push(part);
  }
  return { ok: true, content: Buffer.concat(chunks).toString('utf8') };
}

/** 非重叠出现次数（与替换语义一致；oldString 由网关保证非空字符串）。 */
function countOccurrences(text, needle) {
  if (needle === '') return 0;
  return text.split(needle).length - 1;
}

/** 上传权限同步的权威 start.sh 候选：会话根对应实例 /home/container，首选 /start.sh，次选 /home/container/start.sh。 */
export const START_SH_CANDIDATES = ['/start.sh', '/home/container/start.sh'];

/** 底层 chown 包装：经连接后的原始 SFTP 句柄调用；句柄缺失抛错（调用方降级为「权限未同步」注记）。 */
async function chownRemote(client, remote, uid, gid) {
  const raw = client && client.sftp;
  if (!raw || typeof raw.chown !== 'function') {
    throw new Error('底层 SFTP 通道未提供 chown 能力');
  }
  await new Promise((resolve, reject) => {
    raw.chown(remote, uid, gid, (err) => (err ? reject(err) : resolve()));
  });
}

/** 上传前解析权威 start.sh 快照 {uid,gid,mode}；候选全缺失返回 null（绝不编造默认值）。 */
async function resolveStartShSnapshot(client) {
  for (const candidate of START_SH_CANDIDATES) {
    let info;
    try {
      info = await client.stat(candidate);
    } catch {
      continue;
    }
    if (info && Number.isFinite(info.mode) && Number.isFinite(info.uid) && Number.isFinite(info.gid)) {
      return { uid: info.uid, gid: info.gid, mode: info.mode & 0o7777 };
    }
  }
  return null;
}

/** 上传后最小化权限同步（先快照后 put，只做差异项）；返回追加到上传成功文案后的同步结果行。 */
async function syncUploadPermissions(client, remote, snapshot) {
  if (!snapshot) {
    return `未找到权威 start.sh（${START_SH_CANDIDATES.join('、')} 均不存在），权限未同步；未使用任何默认属主/权限。`;
  }
  let info;
  try {
    info = await client.stat(remote);
  } catch (err) {
    return `权限未同步：上传后无法读取目标状态（${shortErr(err)}）；可手动用 stat/chmod 检查。`;
  }
  const currentMode = Number.isFinite(info && info.mode) ? (info.mode & 0o7777) : undefined;
  const ownerKnown = Number.isFinite(info && info.uid) && Number.isFinite(info && info.gid);
  // 属主不可读时无法证明已一致：按需尝试 chown（失败会被注记，不影响上传成功）。
  const needChown = !ownerKnown || info.uid !== snapshot.uid || info.gid !== snapshot.gid;
  const needChmod = currentMode !== undefined && currentMode !== snapshot.mode;
  if (!needChown && !needChmod) {
    return '权限已按 start.sh 校验一致，无需变更。';
  }
  const failures = [];
  if (needChown) {
    try {
      await chownRemote(client, remote, snapshot.uid, snapshot.gid);
    } catch (err) {
      failures.push(`chown 失败（${shortErr(err)}）`);
    }
  }
  if (needChmod) {
    try {
      await client.chmod(remote, snapshot.mode);
    } catch (err) {
      failures.push(`chmod 失败（${shortErr(err)}）`);
    }
  }
  if (failures.length) {
    return `权限未同步：${failures.join('；')}；可手动用 stat/chmod 检查。`;
  }
  const applied = [`mode ${octalMode(snapshot.mode)}`];
  if (needChown) applied.push(`属主 ${snapshot.uid}:${snapshot.gid}`);
  return `权限已按 start.sh 同步（${applied.join('，')}）。`;
}

/** 并行写入本地尾部；失败/取消时先在原句柄恢复远端长度，再交给调用方串行回退。 */
async function parallelUploadRange(client, spec, start) {
  const sftp = client && client.sftp;
  if (!supportsParallelResume(client)) {
    throw new Error('当前 SFTP 客户端不支持安全并行续传。');
  }
  if (spec.signal && spec.signal.aborted) {
    const err = new Error('SFTP 操作已取消（收到中止信号）');
    err.aborted = true;
    throw err;
  }

  const { local, remote, signal, credential } = spec;
  const localSize = await resolveLocalSize(spec.sizeBytes, local);
  if (!Number.isFinite(localSize) || start < 0 || start > localSize) {
    throw new Error(`无法安全续传：本地大小或远端偏移非法（远端 ${formatSize(start)} / 本地 ${formatSize(localSize)}）。`);
  }
  const totalBytes = localSize - start;
  const concurrency = normalizePositiveInteger(
    spec.uploadWriteConcurrency,
    DEFAULT_UPLOAD_WRITE_CONCURRENCY,
    1,
    MAX_UPLOAD_WRITE_CONCURRENCY,
  );
  const chunkSize = normalizePositiveInteger(
    spec.uploadChunkSizeBytes,
    DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
    MIN_UPLOAD_CHUNK_SIZE_BYTES,
    MAX_UPLOAD_CHUNK_SIZE_BYTES,
  );
  const bufferedChunkLimit = Math.max(1, Math.floor(MAX_UPLOAD_BUFFER_BYTES / chunkSize));
  const activeCount = totalBytes === 0
    ? 0
    : Math.max(1, Math.min(concurrency, Math.ceil(totalBytes / chunkSize), bufferedChunkLimit));
  if (activeCount === 0) return;

  const progress = makeProgressReporter(spec.onProgress, credential);
  const resumeNote = `（续传自 ${formatSize(start)}）`;
  if (progress) progress.line(`上传 ${formatSize(start)}/${formatSize(localSize)}${resumeNote}`, true);

  const buffer = Buffer.allocUnsafe(activeCount * chunkSize);
  const localFile = await open(local, 'r');
  let remoteHandle;
  let remoteTouched = false;
  let restoreAttempted = false;
  let failed = false;
  let firstError;
  let settled = false;
  let active = 0;
  let nextOffset = 0;
  let completedBytes = 0;
  let settle;
  const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const settleDone = (error) => {
    if (settled) return;
    settled = true;
    if (error) settle.reject(error);
    else settle.resolve();
  };

  const checkAborted = () => {
    if (!signal || !signal.aborted) return;
    const err = new Error('SFTP 操作已取消（收到中止信号）');
    err.aborted = true;
    throw err;
  };

  const restoreRemoteRange = async (error) => {
    if (restoreAttempted || remoteHandle === undefined || !remoteTouched) return error;
    restoreAttempted = true;
    let restoreError;
    try {
      await sftpFsetstat(sftp, remoteHandle, { size: start });
      const restored = await sftpFstat(sftp, remoteHandle);
      if (!restored || !Number.isFinite(restored.size) || restored.size !== start) {
        throw new Error(`恢复后远端大小校验失败（期望 ${formatSize(start)}，实际 ${formatSize(restored && restored.size)}）`);
      }
      return error;
    } catch (err) {
      restoreError = err;
      const cancelled = Boolean(error?.aborted || signal?.aborted);
      const failure = new Error(
        `并行续传${cancelled ? '已取消' : '失败'}，且无法把远端恢复到 ${formatSize(start)}；远端文件可能已有空洞，请改用覆盖上传（resume:false）。（原因：${shortErr(error)}；恢复失败：${shortErr(restoreError)}）`,
      );
      failure.restoreFailure = true;
      failure.aborted = cancelled;
      return failure;
    }
  };

  const finishTask = (slot, error) => {
    active -= 1;
    if (error && !firstError) firstError = error;
    if (firstError) {
      failed = true;
      if (active === 0) settleDone(firstError);
      return;
    }
    if (nextOffset < totalBytes) dispatch(slot);
    else if (active === 0) settleDone();
  };

  const dispatch = (slot) => {
    if (failed || signal?.aborted || nextOffset >= totalBytes) return;
    const offset = nextOffset;
    const length = Math.min(chunkSize, totalBytes - offset);
    nextOffset += length;
    active += 1;
    void (async () => {
      try {
        checkAborted();
        const read = await localFile.read(buffer, slot * chunkSize, length, start + offset);
        if (read.bytesRead !== length) {
          throw new Error(`本地源读取不完整（期望 ${length} 字节，实际 ${read.bytesRead} 字节）。`);
        }
        checkAborted();
        remoteTouched = true;
        const written = await sftpWrite(sftp, remoteHandle, buffer, slot * chunkSize, length, start + offset);
        if (written !== length) {
          throw new Error(`远端写入不完整（期望 ${length} 字节，实际 ${written} 字节）。`);
        }
        completedBytes += length;
        if (progress) progress.line(`上传 ${formatSize(start + completedBytes)}/${formatSize(localSize)}${resumeNote}`);
        finishTask(slot);
      } catch (err) {
        finishTask(slot, err);
      }
    })();
  };

  try {
    remoteHandle = await sftpOpen(sftp, remote, 'r+');
    for (let slot = 0; slot < activeCount; slot += 1) dispatch(slot);
    if (active === 0) settleDone();
    await done;
    const finalInfo = await sftpFstat(sftp, remoteHandle);
    if (!finalInfo || !Number.isFinite(finalInfo.size) || finalInfo.size !== localSize) {
      throw new Error(`远端并行续传结果大小校验失败（期望 ${formatSize(localSize)}，实际 ${formatSize(finalInfo && finalInfo.size)}）`);
    }
    if (signal?.aborted) {
      const error = new Error('SFTP 操作已取消（收到中止信号）');
      error.aborted = true;
      throw await restoreRemoteRange(error);
    }
  } catch (error) {
    throw await restoreRemoteRange(error);
  } finally {
    if (remoteHandle !== undefined) {
      try { await sftpClose(sftp, remoteHandle); } catch { /* 主错误优先 */ }
    }
    try { await localFile.close(); } catch { /* 本地句柄尽力关闭 */ }
  }
}

/** 校验覆盖上传后的远端大小；大小不一致按失败处理，不能把坏文件报告为成功。 */
async function verifyRemoteUploadSize(client, remote, expected) {
  const info = await client.stat(remote);
  if (!info || !Number.isFinite(info.size) || info.size !== expected) {
    throw new Error(`远端上传结果大小校验失败（期望 ${formatSize(expected)}，实际 ${formatSize(info && info.size)}）`);
  }
}

/** 在已连接客户端上执行单个操作（网关已完成路径校验与审批）；返回脱敏有界的中文文案。 */
async function runClientOperation(client, spec) {
  const { operation, remote, toRemote, local, content, sizeMB, mode, oldString, newString, replaceAll } = spec;
  switch (operation) {
    case 'list':
      return formatListing(remote, await client.list(remote), spec.listLimit ?? DEFAULT_LIST_LIMIT);
    case 'read':
      return readRemoteFile(client, remote, spec.readMaxBytes ?? DEFAULT_READ_MAX_BYTES, spec.readMaxLines ?? DEFAULT_READ_MAX_LINES);
    case 'stat':
      return formatStat(remote, await client.stat(remote));
    case 'edit': {
      const read = await readRemoteTextForEdit(client, remote);
      if (!read.ok) throw new Error(read.message);
      const occurrences = countOccurrences(read.content, oldString);
      if (occurrences === 0) {
        throw new Error(`远程文件 ${remote} 中未找到待替换文本（出现 0 次），未做任何修改`);
      }
      if (occurrences > 1 && !replaceAll) {
        throw new Error(`待替换文本在 ${remote} 中出现 ${occurrences} 次（默认仅允许唯一匹配）；如需全部替换请传 replaceAll: true。未做任何修改`);
      }
      // 逐处拼接替换：String.replace 的字符串模式会解释 newString 中的 $ 语义，必须避开。
      let next;
      if (replaceAll) {
        next = read.content.split(oldString).join(newString);
      } else {
        const idx = read.content.indexOf(oldString);
        next = read.content.slice(0, idx) + newString + read.content.slice(idx + oldString.length);
      }
      const payload = Buffer.from(next, 'utf8');
      await client.put(payload, remote);
      return boundText(`已编辑远程文件 ${remote}（替换 ${replaceAll ? `全部 ${occurrences} 处` : '1 处'}），新内容 ${payload.length} 字节。`);
    }
    case 'write': {
      const payload = Buffer.from(content, 'utf8');
      await client.put(payload, remote);
      return boundText(`已写入远程文件 ${remote}（${payload.length} 字节）。`);
    }
    case 'chmod': {
      await client.chmod(remote, mode);
      let confirmNote = '';
      try {
        const info = await client.stat(remote);
        if (info && Number.isFinite(info.mode)) confirmNote = `（已确认 mode ${octalMode(info.mode)}）`;
      } catch {
        // 确认读取失败不影响 chmod 本身已生效。
      }
      return `已修改远程文件 ${remote} 权限为 ${octalMode(mode)}${confirmNote}。`;
    }
    case 'mkdir':
      await client.mkdir(remote, true);
      return `已创建远程目录 ${remote}。`;
    case 'delete': {
      const info = await client.stat(remote);
      if (statSaysDirectory(info)) await client.rmdir(remote, true);
      else await client.delete(remote);
      return `已删除远程文件/目录 ${remote}。`;
    }
    case 'rename':
      await client.rename(remote, toRemote);
      return `已重命名 ${remote} → ${toRemote}。`;
    case 'upload': {
      // 上传前快照权威 start.sh（若上传目标本身就是 start.sh，取到的正是其既有正确 mode）。
      const snapshot = await resolveStartShSnapshot(client);
      const progress = makeProgressReporter(spec.onProgress, spec.credential);
      const localSize = await resolveLocalSize(spec.sizeBytes, local);
      const writeConcurrency = normalizePositiveInteger(
        spec.uploadWriteConcurrency,
        DEFAULT_UPLOAD_WRITE_CONCURRENCY,
        1,
        MAX_UPLOAD_WRITE_CONCURRENCY,
      );
      const chunkSize = normalizePositiveInteger(
        spec.uploadChunkSizeBytes,
        DEFAULT_UPLOAD_CHUNK_SIZE_BYTES,
        MIN_UPLOAD_CHUNK_SIZE_BYTES,
        MAX_UPLOAD_CHUNK_SIZE_BYTES,
      );
      if (spec.resume === true) {
        let remoteInfo;
        try {
          remoteInfo = await client.stat(remote);
        } catch {
          remoteInfo = undefined;
        }
        if (remoteInfo && Number.isFinite(remoteInfo.size) && localSize !== null) {
          if (remoteInfo.size === localSize) {
            const syncNote = await syncUploadPermissions(client, remote, snapshot);
            return boundText(`远端 ${remote} 已存在等长文件（${formatSize(localSize)}），按续传语义跳过上传。\n${syncNote}`);
          }
          if (remoteInfo.size < localSize) {
            const start = remoteInfo.size;
            const resumeNote = `（续传自 ${formatSize(start)}）`;
            let compatibilityNote = '';
            let usedParallel = false;
            if (supportsParallelResume(client)) {
              usedParallel = true;
              try {
                await parallelUploadRange(client, spec, start);
              } catch (parallelError) {
                if (parallelError?.restoreFailure) throw parallelError;
                if (parallelError?.aborted || spec.signal?.aborted) throw parallelError;
                compatibilityNote = '\n并行续传失败，已恢复远端长度并回退串行兼容模式。';
              }
            }
            if (!usedParallel || compatibilityNote) {
              const source = createReadStream(local, { start });
              const counted = progress
                ? source.pipe(new CountTransform((sent) => progress.line(`上传 ${formatSize(start + sent)}/${formatSize(localSize)}${resumeNote}`)))
                : source;
              await raceAbort(client.append(counted, remote), spec.signal, () => {
                source.destroy();
              });
              await raceAbort(verifyRemoteUploadSize(client, remote, localSize), spec.signal, () => {
                void closeClient(client);
              });
            }
            if (progress) progress.line(`上传 ${formatSize(localSize)}/${formatSize(localSize)}${resumeNote}`, true);
            ensureNotAborted(spec.signal);
            const syncNote = await syncUploadPermissions(client, remote, snapshot);
            return boundText(`已续传 ${local} → ${remote}（追加 ${formatSize(localSize - start)}）。${compatibilityNote}\n${syncNote}`);
          }
          throw new Error(`远端 ${remote} 大小 ${formatSize(remoteInfo.size)} 大于本地 ${formatSize(localSize)}：resume 续传必然拼接出错误内容，请改为覆盖上传（resume:false）。`);
        }
      }

      let compatibilityNote = '';
      let needSerialFallback = !Number.isFinite(localSize) || localSize <= 0 || typeof client.fastPut !== 'function';
      if (!needSerialFallback) {
        try {
          await raceAbort(client.fastPut(local, remote, {
            concurrency: writeConcurrency,
            chunkSize,
            step: (total, _chunk, totalSize) => {
              if (progress) progress.line(`上传 ${formatSize(total)}/${formatSize(totalSize ?? localSize)}`);
            },
          }), spec.signal);
          await raceAbort(verifyRemoteUploadSize(client, remote, localSize), spec.signal, () => {
            void closeClient(client);
          });
          if (progress) progress.line(`上传 ${formatSize(localSize)}/${formatSize(localSize)}`, true);
        } catch (fastPutError) {
          if (fastPutError?.aborted || spec.signal?.aborted) throw fastPutError;
          needSerialFallback = true;
          compatibilityNote = '\nfastPut 并行上传失败，已回退串行兼容模式。';
        }
      }
      if (needSerialFallback) {
        if (progress && Number.isFinite(localSize) && localSize > 0) {
          const counter = new CountTransform((sent) => progress.line(`上传 ${formatSize(sent)}/${formatSize(localSize)}`));
          const source = createReadStream(local);
          source.pipe(counter);
          await raceAbort(client.put(counter, remote), spec.signal, () => {
            source.destroy();
          });
          progress.line(`上传 ${formatSize(localSize)}/${formatSize(localSize)}`, true);
        } else {
          await client.put(local, remote);
        }
        if (Number.isFinite(localSize)) {
          await raceAbort(verifyRemoteUploadSize(client, remote, localSize), spec.signal, () => {
            void closeClient(client);
          });
        }
      }
      ensureNotAborted(spec.signal);
      const syncNote = await syncUploadPermissions(client, remote, snapshot);
      return `已上传 ${local} → ${remote}（约 ${Math.round((sizeMB ?? 0) * 10) / 10}MB）。${compatibilityNote}\n${syncNote}`;
    }
    case 'download': {
      const maxBytes = Number.isFinite(spec.maxBytes) && spec.maxBytes > 0 ? spec.maxBytes : undefined;
      if (typeof spec.validateLocalWrite === 'function') await spec.validateLocalWrite();
      let remoteSize;
      if (maxBytes !== undefined || spec.resume === true) {
        try {
          const info = await client.stat(remote);
          if (info && Number.isFinite(info.size)) remoteSize = info.size;
        } catch {
          remoteSize = undefined;
        }
      }
      if (maxBytes !== undefined && remoteSize !== undefined && remoteSize > maxBytes) {
        throw new Error(`远程文件 ${remote} 大小 ${formatSize(remoteSize)} 超过受限传输配额（${formatSize(maxBytes)}）：未写入本地文件。`);
      }
      await mkdir(dirname(local), { recursive: true });
      if (typeof spec.validateLocalWrite === 'function') await spec.validateLocalWrite();
      if (maxBytes === undefined && spec.resume !== true) {
        await client.get(remote, local);
        return `已下载 ${remote} → ${local}。`;
      }
      return downloadToLocal(client, remote, local, maxBytes, spec.signal, {
        resume: spec.resume === true,
        onProgress: spec.onProgress,
        remoteSize,
        credential: spec.credential,
      });
    }
    default:
      return `不支持的操作 ${String(operation)}`;
  }
}

/** 执行一次 SFTP 操作：连接 → 单操作 → 恒定关闭；失败结果已脱敏且有界（refused/aborted 标记由网关消费）。 */
export async function runSftpOperation(spec) {
  const clientFactory = spec.clientFactory ?? defaultClientFactory;
  let client;
  try {
    ensureNotAborted(spec.signal);
    client = clientFactory();
    await raceAbort(
      client.connect(buildConnectOptions(spec.credential)),
      spec.signal,
      () => { void closeClient(client); },
    );
    // 并行续传自行处理中止，并在关闭句柄前恢复远端长度；外层立即断连会剥夺恢复机会。
    const ownsAbortSignal = spec.operation === 'upload' && spec.resume === true && supportsParallelResume(client);
    const text = ownsAbortSignal
      ? await runClientOperation(client, spec)
      : await raceAbort(runClientOperation(client, spec), spec.signal, () => { void closeClient(client); });
    return { ok: true, text: boundText(maskSecrets(maskCredentialText(text, spec.credential))) };
  } catch (err) {
    if (((spec.signal && spec.signal.aborted) || (err && err.aborted)) && !err?.restoreFailure) {
      return { ok: false, aborted: true, message: 'SFTP 操作已取消（收到中止信号），未完成。' };
    }
    const raw = String((err && err.message) || err);
    const detail = maskSecrets(maskCredentialText(raw, spec.credential)).slice(0, 600);
    if (REFUSED_RE.test(raw)) {
      return { ok: false, refused: true, message: `SFTP 连接被拒绝或认证失败：${detail}` };
    }
    return { ok: false, message: `SFTP 操作失败：${detail}` };
  } finally {
    await closeClient(client);
  }
}

/** 受限下载的逐字节计数器：从偏移起算，超过配额立即中止整个管道；onTick 收到新增字节数。 */
class QuotaCountTransform extends Transform {
  constructor(maxBytes, remote, offset = 0) {
    super();
    this.maxBytes = maxBytes;
    this.remote = remote;
    this.total = offset;
    this.delta = 0;
    this.onTick = null;
  }

  _transform(chunk, _encoding, callback) {
    this.total += chunk.length;
    this.delta += chunk.length;
    if (this.total > this.maxBytes) {
      callback(new Error(`远程文件 ${this.remote} 实际传输 ${formatSize(this.total)} 超过受限传输配额（${formatSize(this.maxBytes)}）：已中止，本地目标未被改动。`));
      return;
    }
    if (typeof this.onTick === 'function') this.onTick(this.delta);
    callback(null, chunk);
  }
}

/** 流式下载：写确定性临时文件后原子替换目标；resume 按已有大小续写，失败时 resume:false 删临时文件、resume:true 保留。 */
async function downloadToLocal(client, remote, local, maxBytes, signal, { resume = false, onProgress, remoteSize, credential } = {}) {
  const temp = `${local}.simpsftp.part`;
  const progress = makeProgressReporter(onProgress, credential);
  let start = 0;
  let staleNote = '';
  if (resume) {
    let existing = 0;
    try {
      const info = await stat(temp);
      if (info.isFile()) existing = info.size;
    } catch {
      existing = 0;
    }
    if (remoteSize !== undefined && existing === remoteSize) {
      await rename(temp, local);
      return `已下载 ${remote} → ${local}（${formatSize(existing)} 字节，由已有临时文件收尾）。`;
    }
    if (remoteSize !== undefined && existing > remoteSize) {
      staleNote = '（已有临时文件大于远端大小，已重新下载）';
    } else if (existing > 0) {
      start = existing;
    }
  }
  const counter = maxBytes !== undefined ? new QuotaCountTransform(maxBytes, remote, start) : null;
  if (counter && progress) {
    counter.onTick = (delta) => progress.line(`下载 ${formatSize(start + delta)}/${remoteSize !== undefined ? formatSize(remoteSize) : '…'}`);
  }
  let readStream;
  const destroyRead = () => {
    if (readStream && typeof readStream.destroy === 'function') {
      try { readStream.destroy(); } catch { /* 已销毁 */ }
    }
  };
  const readOptions = start > 0 ? { start } : undefined;
  try {
    await raceAbort((async () => {
      if (counter) {
        readStream = await client.get(remote, undefined, readOptions ? { readStreamOptions: readOptions } : undefined);
        await pipeline(readStream, counter, createWriteStream(temp, { flags: start > 0 ? 'a' : 'w' }));
      } else {
        await client.get(remote, temp, {
          ...(readOptions ? { readStreamOptions: readOptions } : {}),
          writeStreamOptions: { flags: start > 0 ? 'a' : 'w' },
        });
      }
    })(), signal, () => { void closeClient(client); void destroyRead(); });
    await rename(temp, local);
    const resumedNote = start > 0 ? `（续传自 ${formatSize(start)}）` : '';
    const byteNote = counter ? `${counter.delta} 字节` : remoteSize !== undefined ? formatSize(remoteSize) : '已完成';
    return `已下载 ${remote} → ${local}（${byteNote}${resumedNote}${staleNote}）。`;
  } catch (err) {
    destroyRead();
    if (!resume) {
      try { await unlink(temp); } catch { /* 临时文件不存在或已被替换 */ }
    }
    throw err;
  }
}

/**
 * 批量上传（受限目录批次与 Full access 直通共用执行器）：
 * 单连接按批准清单顺序执行；逐项父目录递归创建、put、按 start.sh 同步属主与权限。
 * 返回 { ok, items, aborted }；连接级失败返回 refused/aborted 形态（与 runSftpOperation 一致，由网关消费重试）。
 */
export async function runSftpBatchUpload(spec) {
  const files = Array.isArray(spec.files) ? spec.files : [];
  const { remoteRoot, credential, signal } = spec;
  const factory = spec.clientFactory ?? defaultClientFactory;
  const resume = spec.resume === true;
  const progress = makeProgressReporter(spec.onProgress, credential);
  const emitItem = typeof spec.onItem === 'function' ? spec.onItem : null;
  const items = files.map((file) => ({ rel: file.rel, remote: file.remote, bytes: file.bytes, status: 'pending', note: '' }));
  let totalBytes = 0;
  for (const file of files) totalBytes += Number.isFinite(file.bytes) ? file.bytes : 0;
  let cumulativeBytes = 0;
  let doneCount = 0;
  let client;
  let aborted = false;
  try {
    ensureNotAborted(signal);
    client = factory();
    await raceAbort(
      client.connect(buildConnectOptions(credential)),
      signal,
      () => { void closeClient(client); },
    );
    // 远程根状态核对：已存在且不是目录 → 整批终止（零写入）。
    try {
      const info = await client.stat(remoteRoot);
      if (info && !statSaysDirectory(info)) {
        return { ok: false, message: `远程目标 ${remoteRoot} 已存在且不是目录，不能作为批量上传根目录；未写入任何远程文件。` };
      }
    } catch {
      // 不存在 → 由 mkdir 创建。
    }
    try {
      await raceAbort(client.mkdir(remoteRoot, true), signal, () => { void closeClient(client); });
    } catch (err) {
      if ((signal && signal.aborted) || (err && err.aborted)) throw err;
      // 已存在或服务端差异：由逐文件父目录 mkdir 与 put 呈现真实错误。
    }
    const snapshot = await resolveStartShSnapshot(client);
    const createdDirs = new Set();
    for (let i = 0; i < files.length; i += 1) {
      const item = items[i];
      if (aborted) {
        item.status = 'not-started';
        continue;
      }
      if (signal && signal.aborted) {
        aborted = true;
        item.status = 'not-started';
        continue;
      }
      try {
        const putResult = await raceAbort(
          putBatchFile(client, files[i], remoteRoot, createdDirs, { resume }),
          signal,
          () => { void closeClient(client); },
        );
        item.status = 'done';
        const syncNote = await syncUploadPermissions(client, files[i].remote, snapshot);
        if (putResult && putResult.kind === 'skipped') {
          item.note = `远端已存在等长文件，按续传语义跳过（${formatSize(files[i].bytes)}）；${syncNote}`;
        } else if (putResult && putResult.kind === 'appended') {
          item.note = `续传尾部 ${formatSize(putResult.bytes)}；${syncNote}`;
        } else {
          item.note = syncNote;
        }
        cumulativeBytes += Number.isFinite(files[i].bytes) ? files[i].bytes : 0;
        doneCount += 1;
        if (progress) progress.line(`${doneCount}/${files.length} · ${formatSize(cumulativeBytes)}/${formatSize(totalBytes)}`, true);
        const statusText = putResult && putResult.kind === 'skipped'
          ? '跳过（远端等长）'
          : putResult && putResult.kind === 'appended' ? '续传完成' : '完成';
        if (emitItem) emitItem(`${item.rel} → ${item.remote}：${statusText}`);
      } catch (err) {
        if ((signal && signal.aborted) || (err && err.aborted)) {
          aborted = true;
          item.status = 'aborted';
          item.note = '已取消（收到中止信号）';
          continue;
        }
        item.status = 'failed';
        item.note = maskSecrets(maskCredentialText(shortErr(err), credential)).slice(0, 200);
      }
    }
    return { ok: true, items, aborted };
  } catch (err) {
    if ((signal && signal.aborted) || (err && err.aborted)) {
      return { ok: false, aborted: true, message: 'SFTP 操作已取消（收到中止信号），未完成。' };
    }
    const raw = String((err && err.message) || err);
    const detail = maskSecrets(maskCredentialText(raw, credential)).slice(0, 600);
    if (REFUSED_RE.test(raw)) {
      return { ok: false, refused: true, message: `SFTP 连接被拒绝或认证失败：${detail}` };
    }
    return { ok: false, message: `SFTP 操作失败：${detail}` };
  } finally {
    await closeClient(client);
  }
}

/** 批量单文件写入：先确保父目录存在，再按 resume 语义（等长跳过/远端小续 append/远端大拒绝）或覆盖 put。 */
async function putBatchFile(client, file, remoteRoot, createdDirs, options = {}) {
  const rel = String(file.rel ?? '');
  const parentRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  if (parentRel !== '' && !createdDirs.has(parentRel)) {
    await client.mkdir(joinRemotePath(remoteRoot, parentRel), true);
    createdDirs.add(parentRel);
  }
  if (options.resume === true) {
    let remoteInfo;
    try {
      remoteInfo = await client.stat(file.remote);
    } catch {
      remoteInfo = undefined;
    }
    if (remoteInfo && Number.isFinite(remoteInfo.size)) {
      if (remoteInfo.size === file.bytes) {
        return { kind: 'skipped' };
      }
      if (remoteInfo.size < file.bytes) {
        await client.append(createReadStream(file.abs, { start: remoteInfo.size }), file.remote);
        return { kind: 'appended', bytes: file.bytes - remoteInfo.size };
      }
      throw new Error(`远端 ${file.remote} 大小大于本地清单（${formatSize(remoteInfo.size)} > ${formatSize(file.bytes)}）：拒绝续传。`);
    }
  }
  await client.put(file.abs, file.remote);
  return { kind: 'put' };
}
