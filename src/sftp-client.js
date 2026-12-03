/**
 * SFTP 客户端（ssh2-sftp-client）。
 */

import Client from 'ssh2-sftp-client';
import { maskSecrets } from './api-client.js';

/** 输出文本上限（字节字符数），超限截断并附提示。 */
export const SFTP_OUTPUT_LIMIT = 4096;

/** read 读回内存上限：32KB / 200 行（超限提示改用 download）。 */
export const DEFAULT_READ_MAX_BYTES = 32 * 1024;
export const DEFAULT_READ_MAX_LINES = 200;

/** list 单次展示条目上限。 */
export const DEFAULT_LIST_LIMIT = 200;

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
      await client.put(local, remote);
      const syncNote = await syncUploadPermissions(client, remote, snapshot);
      return `已上传 ${local} → ${remote}（约 ${Math.round((sizeMB ?? 0) * 10) / 10}MB）。\n${syncNote}`;
    }
    case 'download': {
      await client.get(remote, local);
      return `已下载 ${remote} → ${local}。`;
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
    const text = await raceAbort(runClientOperation(client, spec), spec.signal, () => { void closeClient(client); });
    return { ok: true, text: boundText(maskSecrets(maskCredentialText(text, spec.credential))) };
  } catch (err) {
    if ((spec.signal && spec.signal.aborted) || (err && err.aborted)) {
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
