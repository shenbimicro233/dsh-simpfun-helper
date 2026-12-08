/**
 * SFTP 网关：校验输入，读取当前权限，获取实例凭据并执行远程或本地文件操作。
 * 结果经过脱敏和长度限制；不支持的归档操作返回能力提示。
 */

import { createHash } from 'node:crypto';
import { readVolatile } from './config.js';
import { join } from 'node:path';
import { authGuidance, authState } from './auth-state.js';
import { readSftpRecord, sftpKey, writeSftpRecord } from './credentials.js';
import { normalizeResult } from './normalize.js';
import { maskSecrets } from './api-client.js';
import { runSftpOperation, runSftpBatchUpload } from './sftp-client.js';
import { assertInstanceId, checkLocalPath, resolveLocalPath, sanitizeApprovalText } from './validate.js';
import { permissionSourceText, resolveSandboxWritableRoots, resolveSimpfunPermissions } from './permissions.js';
import { persistOperationGrant } from './permission-preferences.js';
import { formatBytes } from './read-format.js';
import { createTransferPool } from './transfer-pool.js';
import { probeJobs, startSftpBackgroundJob } from './sftp-jobs.js';
import {
  assertTransferQuota,
  buildUploadPreview,
  findUnconfirmedEntries,
  renderBatchQuestion,
  renderBatchUploadOutcome,
  verifyPlannedSources,
} from './sftp-transfer.js';

/** SFTP 凭据缓存 TTL（默认 24 小时）。 */
export const SFTP_TTL_MS = 24 * 3600 * 1000;

/** 传输并发池：预设内共享（测试经 deps.sftpTransferPool 注入隔离实例）。 */
let sharedTransferPool = null;

/** 取传输并发池：deps 注入优先，否则模块级单例（默认上限 2）。 */
function resolveTransferPool(deps) {
  const injected = deps && deps.sftpTransferPool;
  if (injected) return injected;
  if (!sharedTransferPool) sharedTransferPool = createTransferPool(2);
  return sharedTransferPool;
}

/** 每次后台任务启动前读取并发上限快照应用到池；配置不可读时沿用池当前上限。 */
function applyTransferPoolMax(config, pool) {
  try {
    const snapshot = readVolatile(config && config.sftpMaxConcurrentTransfers);
    if (Number.isFinite(snapshot) && snapshot >= 1) pool.setMax(snapshot);
  } catch {
    // 配置不可读：沿用池当前上限
  }
}

/** 每次上传操作读取单文件并行参数快照；非法/不可读时由 SFTP 客户端回默认。 */
function resolveUploadTuning(config) {
  try {
    return {
      uploadWriteConcurrency: readVolatile(config && config.sftpUploadWriteConcurrency),
      uploadChunkSizeBytes: readVolatile(config && config.sftpUploadChunkSizeBytes),
    };
  } catch {
    return {};
  }
}

/** simpfun_sftp 支持的操作 id（免审批名单粒度为 sftp:<operation>）。 */
export const SFTP_OPERATION_IDS = ['list', 'read', 'stat', 'write', 'edit', 'mkdir', 'delete', 'rename', 'chmod', 'upload', 'download', 'archive', 'unarchive'];

/** 可写入持久授权名单的 sftp 操作 id：只读操作无审批门、传输只逐次授权、归档未实现，均不可持久豁免。 */
export const SFTP_GRANTABLE_OPERATION_IDS = ['sftp:write', 'sftp:edit', 'sftp:mkdir', 'sftp:delete', 'sftp:rename', 'sftp:chmod'];

/** write 的 content 上限（字符）。 */
const WRITE_CONTENT_MAX_CHARS = 1048576;

/** 审批问题稳定 id（答案回执按它定位）。 */
const SFTP_APPROVAL_QUESTION_ID = 'simpfun-sftp-approval';

/** configEditor 中的插件条目 id（cordis.patch.yml `- id: simpfun-agent`）。 */
const CONFIG_ENTRY_ID = 'simpfun-agent';

/** approval 三选项标签（须与 options 一一对应，见 dsh-user-questions 校验）。 */
const APPROVE_LABEL = '允许';
const REJECT_LABEL = '拒绝';
const ALWAYS_LABEL = '总是允许';

/** 操作注册表：label=审批正文用中文操作名；approval=是否需要逐次审批（list/read/stat 免）。 */
const OPERATIONS = {
  list: { label: '列出远程目录', approval: false },
  read: { label: '读取远程文件', approval: false },
  stat: { label: '查询远程文件元数据', approval: false },
  write: { label: '写入远程文件', approval: true },
  edit: { label: '编辑远程文件内容', approval: true },
  mkdir: { label: '创建远程目录', approval: true },
  delete: { label: '删除远程文件/目录', approval: true },
  rename: { label: '重命名远程文件/目录', approval: true },
  chmod: { label: '修改远程文件权限', approval: true },
  upload: { label: '上传本地文件到远程', approval: true },
  download: { label: '下载远程文件到本地', approval: true },
  archive: { label: '压缩远程目录为归档包', approval: true },
  unarchive: { label: '下载归档包解压回远程', approval: true },
};

/** 判断 SFTP 四元组是否完整（port 接受 string|number）。 */
function isCompleteQuad(value) {
  return Boolean(value) && typeof value === 'object'
    && typeof value.ip === 'string' && value.ip !== ''
    && (typeof value.port === 'string' || typeof value.port === 'number') && String(value.port) !== ''
    && typeof value.user_name === 'string' && value.user_name !== ''
    && typeof value.password === 'string';
}

/** 规格化四元组（port 统一为字符串）。 */
function toQuad(value) {
  return { ip: value.ip, port: String(value.port), user_name: value.user_name, password: value.password };
}

/** 各实例进行中的凭据获取请求（settle 后移除；并发调用共享同一次请求）。 */
const sftpCredentialInFlight = new Map();

/** 获取指定实例的 SFTP 凭据（懒获取 + TTL 缓存 + 单飞去重）；四元组永不进入任何错误文案。 */
export function getSftpCredential(ctx, config, deps, instanceId, signal) {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, kind: 'aborted', msg: 'SFTP 凭据获取已取消，操作未执行。' });
  }
  const key = String(instanceId);
  const existing = sftpCredentialInFlight.get(key);
  if (existing) return existing;
  const task = fetchSftpCredential(ctx, config, deps, instanceId, signal);
  sftpCredentialInFlight.set(key, task);
  const clear = () => {
    if (sftpCredentialInFlight.get(key) === task) sftpCredentialInFlight.delete(key);
  };
  task.then(clear, clear);
  return task;
}

/** 单次凭据获取流程：读缓存 → 过期则请求 API → 写缓存。 */
async function fetchSftpCredential(ctx, config, deps, instanceId, signal) {
  let failureStage = '读取本地 SFTP 凭据缓存';
  try {
    const record = await readSftpRecord(ctx, instanceId);
    if (signal?.aborted) return { ok: false, kind: 'aborted', msg: 'SFTP 凭据获取已取消，操作未执行。' };
    const payload = record && record.payload;
    if (isCompleteQuad(payload) && typeof payload.fetchedAt === 'string') {
      const age = Date.now() - Date.parse(payload.fetchedAt);
      if (Number.isFinite(age) && age >= 0 && age < SFTP_TTL_MS) {
        return { ok: true, ...toQuad(payload), fetchedAt: payload.fetchedAt, fromCache: true };
      }
    }
    failureStage = '请求简幻欢 SFTP 凭据';
    const raw = await deps.api.get(`/api/ins/${String(instanceId)}/sftp`, signal ? { signal } : undefined);
    if (signal?.aborted) return { ok: false, kind: 'aborted', msg: 'SFTP 凭据获取已取消，操作未执行。' };
    const result = normalizeResult(raw);
    if (!result.ok) {
      return {
        ok: false,
        kind: result.kind,
        status: result.status,
        code: result.code,
        msg: maskSecrets(typeof result.msg === 'string' ? result.msg : String(result.msg ?? '')).slice(0, 500),
      };
    }
    const body = result.data;
    // 容忍直接四元组形态（信封 data 或顶层均可）。
    const candidate = (body && typeof body === 'object')
      ? (isCompleteQuad(body.data) ? body.data : (isCompleteQuad(body) ? body : null))
      : null;
    if (!candidate) {
      return { ok: false, kind: 'shape', status: result.status, msg: '服务端返回的 SFTP 凭据不完整（ip/port/user_name/password 缺失）' };
    }
    const quad = toQuad(candidate);
    failureStage = '保存 SFTP 凭据缓存';
    const saved = await writeSftpRecord(ctx, instanceId, quad);
    return { ok: true, ...quad, fetchedAt: saved.payload.fetchedAt, fromCache: false };
  } catch {
    return { ok: false, kind: 'credential', msg: `${failureStage}时发生内部错误，操作未执行。` };
  }
}

/** 规范化远程路径：posix 风格折叠，拒绝 '..' 段与 NUL，空白 → '/'，'~' 前缀整体保留；非法输入返回 null。 */
export function normalizeRemotePath(userPath) {
  if (typeof userPath !== 'string') return null;
  if (userPath.includes('\u0000')) return null;
  // 通配符拒绝：SFTP 客户端在服务端展开 * / ?，rm 等操作会波及审批所示路径之外的文件。
  if (userPath.includes('*') || userPath.includes('?')) return null;
  const trimmed = userPath.trim();
  if (trimmed === '') return '/';
  const rawSegs = trimmed.split('/');
  if (rawSegs.includes('..')) return null;
  const homeLead = trimmed.startsWith('~');
  const bodySegs = (homeLead ? rawSegs.slice(1) : rawSegs).filter((seg) => seg !== '' && seg !== '.');
  if (homeLead) {
    const lead = rawSegs[0];
    if (lead === '~') return bodySegs.length ? '~/' + bodySegs.join('/') : '~';
    return bodySegs.length ? lead + '/' + bodySegs.join('/') : lead;
  }
  return bodySegs.length ? '/' + bodySegs.join('/') : '/';
}

/**
 * 发起 SFTP 审批提问并归一化用户决定（拒绝/空选跳过/自定义输入一律视为 deny，安全缺省）。
 * allowAlways=false 用于 upload/download：本地路径每次不同，按操作免审批会聚合成本机任意读写。
 */
export async function askSftpApproval(ctx, question, detail, agent, signal, allowAlways = true) {
  const options = [
    { label: REJECT_LABEL, description: '取消本次操作，不建立任何 SFTP 连接' },
    { label: APPROVE_LABEL, description: '允许本次执行' },
  ];
  const intent = {
    kind: 'approval',
    approve: APPROVE_LABEL,
    reject: REJECT_LABEL,
    subject: { name: '简幻欢助手' },
  };
  if (allowAlways) {
    options.push({ label: ALWAYS_LABEL, description: '允许本次及今后同操作类型免审批' });
    intent.always = ALWAYS_LABEL;
  }
  const answer = await ctx.userQuestions.ask({
    agent,
    questions: [{
      id: SFTP_APPROVAL_QUESTION_ID,
      question,
      detail,
      options,
      intent,
    }],
    ...(signal ? { signal } : {}),
  });
  const item = Array.isArray(answer && answer.answers)
    ? answer.answers.find((entry) => entry && entry.id === SFTP_APPROVAL_QUESTION_ID)
    : undefined;
  const selected = Array.isArray(item && item.selected) ? item.selected : [];
  if (selected.length !== 1) return 'deny';
  if (selected[0] === ALWAYS_LABEL) return 'always';
  if (selected[0] === APPROVE_LABEL) return 'allow';
  return 'deny';
}

export async function persistSftpAutoApproval(ctx, operationId) {
  return persistOperationGrant(ctx, operationId);
}

/** 按操作组装审批正文（操作中文 + 实例 + 路径；永不含凭据；全部经 sanitizeApprovalText 清洗）。 */
function summarizeApproval(operation, instanceId, check) {
  const spec = OPERATIONS[operation];
  if (operation === 'upload' && check.batch) {
    // 目录批次：清单 + 额度 + 覆盖风险 + 一次性说明要点。
    return renderBatchQuestion({
      preview: check.batch,
      instanceId,
      outsideRoots: check.outsideRoots === true,
    });
  }
  const parts = [sanitizeApprovalText(`${spec.label}：实例 ${instanceId}`, 160)];
  parts.push(`远程路径 ${sanitizeApprovalText(check.remote, 200)}`);
  if (operation === 'rename') parts.push(`新路径 ${sanitizeApprovalText(check.toRemote, 200)}`);
  if (operation === 'chmod') parts.push(`新权限 ${sanitizeApprovalText(`0o${check.mode.toString(8)}`, 16)}`);
  if (operation === 'edit') {
    // edit 审批摘要：old/new 摘录 + 替换策略，让用户看清实际改动。
    const oldExcerpt = check.oldString.split(/\r?\n/, 1)[0] ?? '';
    const newExcerpt = (check.newString || '').split(/\r?\n/, 1)[0] ?? '';
    const strategy = check.replaceAll ? '全部替换' : '仅唯一匹配时替换';
    parts.push(`替换「${sanitizeApprovalText(oldExcerpt, 80)}」（共 ${check.oldString.length} 字符）→「${sanitizeApprovalText(newExcerpt, 80)}」（共 ${check.newString.length} 字符），${strategy}`);
  }
  if (check.local !== undefined) {
    if (operation === 'upload') {
      const sizeNote = check.sizeBytes !== undefined ? `（约 ${formatBytes(check.sizeBytes)}）` : '';
      const rootNote = check.outsideRoots === true ? '；该文件不在 localFileRoots 配置目录内（本次一次性授权）' : '';
      parts.push(`本地文件 ${sanitizeApprovalText(check.local, 200)}${sizeNote}${rootNote}`);
    } else {
      const overwrite = check.overwrite;
      const stateNote = overwrite && overwrite.exists
        ? `（将覆盖已有文件，当前 ${overwrite.sizeBytes !== undefined ? formatBytes(overwrite.sizeBytes) : '大小未知'}）`
        : '（目标不存在，将创建新文件）';
      parts.push(`本地目标 ${sanitizeApprovalText(check.local, 200)}${stateNote}`);
    }
  }
  if (check.content !== undefined) {
    // write 审批内容摘要：首行预览 + SHA-256 前 12 位，让用户看清实际写入什么。
    const firstLine = check.content.split(/\r?\n/, 1)[0] ?? '';
    const hash = createHash('sha256').update(check.content, 'utf8').digest('hex').slice(0, 12);
    parts.push(`内容摘要「${sanitizeApprovalText(firstLine, 80)}」/ SHA-256 ${hash} / 共 ${check.content.length} 字符`);
  }
  if (operation === 'upload') {
    // 权限同步在 upload 审批范围内一次性说明：不触发第二次审批。
    parts.push('上传成功后将尝试按 start.sh 同步属主与权限（未能同步时会在结果中注明）');
  }
  return parts.join('，');
}

/** 审批 detail 正文：受限传输说明一次性授权语义；其余说明三选项语义与免审批粒度。 */
function buildApprovalDetail(operation, instanceId, check, isTransfer) {
  const layerNote = '本确认属于插件的持久授权层；DSH 会话审批策略决定本次能否询问。';
  if (isTransfer) {
    const batchNote = check && check.batch ? '整批清单一次批准：传输中取消会停止剩余文件并报告已完成项。' : '';
    return `即将通过 SFTP 在实例 ${instanceId} 上执行受限文件传输。`
      + '该确认只授权本次展示的文件与目标：不写入免审批名单；更换文件、实例、远程路径或目标后需重新确认，新会话同样需要重新确认。'
      + '允许：执行本次传输；拒绝：取消，不建立任何 SFTP 连接。'
      + '如需长期在固定目录内传输，可在插件设置 localFileRoots 配置常用目录（目录内的传输仍需逐次确认）。'
      + batchNote
      + layerNote;
  }
  return `即将通过 SFTP 在实例 ${instanceId} 上执行 ${operation}（操作类型 id：sftp:${operation}）。`
    + '允许：仅本次执行；总是允许：该操作类型今后免审批（免审批粒度为操作类型，具体路径不写入免审批名单）；'
    + '拒绝：取消，不建立任何 SFTP 连接。'
    + layerNote;
}

/** 解析受限传输额度配置（volatile 容忍；数值范围由 assertTransferQuota 校验）。 */
function resolveTransferQuota(config) {
  let maxFiles;
  let maxMB;
  try {
    maxFiles = readVolatile(config?.sftpBatchMaxFiles);
    maxMB = readVolatile(config?.sftpBatchMaxMB);
  } catch {
    return { ok: false, message: '受限传输额度配置不可读；操作未执行。' };
  }
  return { ok: true, maxFiles, maxMB };
}

/**
 * 上传执行前核对源文件身份（批准内容 → 实际内容一致性；TOCTOU 防护）：
 * 批次：变化项剔除出执行清单并记录（清单外新增只报告、绝不传输）；全部变化时远程零写入直接返回。
 * 单文件：realpath 与字节数必须与批准内容一致，否则拒绝执行。
 */
async function verifyUploadBeforeExecution(check) {
  if (check.batch) {
    const verified = await verifyPlannedSources(check.batch.files);
    const unconfirmed = await findUnconfirmedEntries(
      check.batch.rootAbs,
      new Set(check.batch.files.map((file) => file.rel)),
    );
    if (verified.unchanged.length === 0) {
      const notes = verified.changed.slice(0, 5).map((entry) => `${entry.rel}：${entry.note}`).join('；');
      return `批准后源目录内容已全部变化，未传输任何文件（远程零写入）：${notes}`
        + (unconfirmed.rels.length ? `；清单外新增 ${unconfirmed.rels.length} 项须重新确认` : '')
        + '。请重新发起批量上传。';
    }
    check.executable = verified.unchanged;
    check.changedSources = verified.changed;
    check.unconfirmed = unconfirmed;
    return undefined;
  }
  const recheck = await resolveLocalPath(check.local, { mustExist: true });
  if (!recheck.ok) return '源文件在确认后无法访问或已消失；未执行，请重新发起上传。';
  if (!sameLocalTarget(recheck.resolved, check.local) || recheck.sizeBytes !== check.sizeBytes) {
    return '源文件在确认后发生变化（路径或大小与批准内容不一致）；未执行，请重新发起上传。';
  }
  return undefined;
}

/** 按操作校验并规范化参数（审批前完成——绝不先审批后失败）。 */
async function validateOperationArgs(operation, args) {
  const hasRemote = args.remotePath !== undefined && args.remotePath !== null;
  const remote = hasRemote ? normalizeRemotePath(args.remotePath) : undefined;
  if (hasRemote && remote === null) {
    return { ok: false, message: `远程路径非法（含 ".." 段、空字节或通配符 *?）：${sanitizeApprovalText(String(args.remotePath), 200)}` };
  }
  const needRemote = () => ({ ok: false, message: `${OPERATIONS[operation].label} 需要参数 remotePath（远程路径）` });
  switch (operation) {
    case 'list':
      return { ok: true, remote: remote ?? '/' };
    case 'read':
    case 'stat':
    case 'mkdir':
    case 'delete':
      if (remote === undefined) return needRemote();
      return { ok: true, remote };
    case 'edit': {
      if (remote === undefined) return needRemote();
      if (typeof args.oldString !== 'string' || args.oldString === '') {
        return { ok: false, message: 'edit 需要参数 oldString（待替换的原文，非空字符串）' };
      }
      if (args.oldString.length > WRITE_CONTENT_MAX_CHARS) {
        return { ok: false, message: `oldString 共 ${args.oldString.length} 字符超过 1MB 上限：请改用 download + upload 流程。` };
      }
      if (args.newString !== undefined && args.newString !== null && typeof args.newString !== 'string') {
        return { ok: false, message: 'edit 的 newString 必须是字符串（可为空串表示删除）' };
      }
      const newString = args.newString === undefined || args.newString === null ? '' : args.newString;
      if (newString.length > WRITE_CONTENT_MAX_CHARS) {
        return { ok: false, message: `newString 共 ${newString.length} 字符超过 1MB 上限：请改用 download + upload 流程。` };
      }
      if (args.replaceAll !== undefined && args.replaceAll !== null && typeof args.replaceAll !== 'boolean') {
        return { ok: false, message: 'edit 的 replaceAll 必须是布尔值（默认 false：仅唯一匹配时替换）' };
      }
      const replaceAll = args.replaceAll === true;
      return { ok: true, remote, oldString: args.oldString, newString, replaceAll };
    }
    case 'chmod': {
      if (remote === undefined) return needRemote();
      const rawMode = args.mode;
      if (typeof rawMode !== 'string' || !/^0?[0-7]{3,4}$/.test(rawMode)) {
        return { ok: false, message: `chmod 需要参数 mode（3–4 位八进制字符串，如 0755）：收到 ${sanitizeApprovalText(String(rawMode), 24)}` };
      }
      return { ok: true, remote, mode: parseInt(rawMode, 8) };
    }
    case 'rename': {
      if (remote === undefined) return needRemote();
      if (args.toPath === undefined || args.toPath === null) {
        return { ok: false, message: 'rename 需要参数 toPath（新路径）' };
      }
      const toRemote = normalizeRemotePath(args.toPath);
      if (toRemote === null) return { ok: false, message: `rename 的新路径非法（含 ".." 段、空字节或通配符 *?）：${sanitizeApprovalText(String(args.toPath), 200)}` };
      return { ok: true, remote, toRemote };
    }
    case 'write': {
      if (remote === undefined) return needRemote();
      if (typeof args.content !== 'string') {
        return { ok: false, message: 'write 需要参数 content（文件内容字符串）' };
      }
      if (args.content.length > WRITE_CONTENT_MAX_CHARS) {
        return { ok: false, message: `content 共 ${args.content.length} 字符超过 1MB 上限：请改用 upload 从本地上传，或分多次 write。` };
      }
      return { ok: true, remote, content: args.content };
    }
    case 'upload': {
      if (remote === undefined) return needRemote();
      if (typeof args.localPath !== 'string' || args.localPath.trim() === '') {
        return { ok: false, message: 'upload 需要参数 localPath（本地文件路径）' };
      }
      return { ok: true, remote, local: args.localPath, resume: args.resume === true };
    }
    case 'download': {
      if (remote === undefined) return needRemote();
      if (typeof args.localPath !== 'string' || args.localPath.trim() === '') {
        return { ok: false, message: 'download 需要参数 localPath（本地保存路径）' };
      }
      return { ok: true, remote, local: args.localPath, resume: args.resume === true };
    }
    case 'archive': {
      if (remote === undefined) return needRemote();
      let toRemote;
      if (args.toPath !== undefined && args.toPath !== null) {
        toRemote = normalizeRemotePath(args.toPath);
        if (toRemote === null) return { ok: false, message: `archive 的 toPath 非法（含 ".." 段、空字节或通配符 *?）：${sanitizeApprovalText(String(args.toPath), 200)}` };
      } else {
        toRemote = remote.replace(/\/+$/, '') + '.zip';
      }
      return { ok: true, remote, toRemote };
    }
    case 'unarchive': {
      if (remote === undefined) return needRemote();
      let toRemote;
      if (args.toPath !== undefined && args.toPath !== null) {
        toRemote = normalizeRemotePath(args.toPath);
        if (toRemote === null) return { ok: false, message: `unarchive 的 toPath 非法（含 ".." 段、空字节或通配符 *?）：${sanitizeApprovalText(String(args.toPath), 200)}` };
      } else {
        const base = remote.split('/').filter((seg) => seg !== '').pop() ?? 'archive';
        const baseNoExt = base.replace(/\.(zip|tar|gz|tgz|tar\.gz)$/i, '') || 'unpacked';
        toRemote = normalizeRemotePath(remote.slice(0, remote.length - base.length) + '/' + baseNoExt);
      }
      return { ok: true, remote, toRemote };
    }
    default:
      return { ok: false, message: `不支持的操作 ${String(operation)}` };
  }
}

/** 执行单个 SFTP 操作（in-process ssh2-sftp-client；假定凭据已就绪）。 */
async function runOperation({ operation, check, credential, signal, clientFactory, onProgress, uploadWriteConcurrency, uploadChunkSizeBytes }) {
  return runSftpOperation({
    operation,
    remote: check.remote,
    toRemote: check.toRemote,
    local: check.local,
    content: check.content,
    sizeMB: check.sizeMB,
    sizeBytes: check.sizeBytes,
    resume: check.resume === true,
    validateLocalWrite: check.validateLocalWrite,
    maxBytes: check.maxBytes,
    mode: check.mode,
    oldString: check.oldString,
    newString: check.newString,
    replaceAll: check.replaceAll,
    credential,
    signal,
    clientFactory,
    onProgress,
    uploadWriteConcurrency,
    uploadChunkSizeBytes,
  });
}

/** 后台任务 label：单行描述操作源/目标（路径不含凭据；适配器再做脱敏截断）。 */
function buildJobLabel(operation, instanceId, check) {
  if (operation === 'upload') {
    return `upload ${String(check.local ?? '')} → ${instanceId}:${check.remote}`;
  }
  if (operation === 'download') {
    return `download ${check.remote} → ${String(check.local ?? '')}`;
  }
  return `${OPERATIONS[operation].label} ${check.remote}`;
}

/** upload/download 可并行；其余操作保持独占。 */
export function isConcurrencySafeSftp(args) {
  return Boolean(args && (args.operation === 'upload' || args.operation === 'download'));
}

/** SFTP 执行段（同步与后台共用）：连接并执行，拒绝时刷新凭据重试一次；返回 {ok,text}，后台据其映射终态。 */
export async function executeSftpWork(ctx, config, deps, prepared, signal, hooks = {}) {
  const { operation, instanceId, check, credential, permissionNote, persistNote, audit, clientFactory } = prepared;
  const onProgress = typeof hooks.onProgress === 'function' ? hooks.onProgress : null;
  const onItem = typeof hooks.onItem === 'function' ? hooks.onItem : null;
  const uploadTuning = operation === 'upload' ? resolveUploadTuning(config) : {};
  const executableFiles = check.executable ?? check.batch?.files;
  const runWith = (cred) => (check.batch
    ? runSftpBatchUpload({
      files: executableFiles,
      remoteRoot: check.remote,
      credential: cred,
      signal,
      clientFactory,
      resume: check.resume === true,
      onProgress,
      onItem,
    })
    : runOperation({
      operation,
      check,
      credential: cred,
      signal,
      clientFactory,
      onProgress,
      ...uploadTuning,
    }));
  let result = await runWith(credential);
  if (result && result.refused) {
    if (onProgress) onProgress('连接被拒，正在刷新凭据并重试…');
    try {
      await ctx.credentials.deleteRecord(sftpKey(instanceId));
    } catch {
      // 删除失败不阻断：继续重取
    }
    const refreshed = await getSftpCredential(ctx, config, deps, instanceId, signal);
    if (signal && signal.aborted) {
      return { ok: false, aborted: true, text: 'SFTP 操作已取消（收到中止信号），未建立连接。' };
    }
    if (!refreshed.ok) {
      const lines = [renderSftpCredentialFailure(refreshed)];
      if (persistNote) lines.push(persistNote);
      lines.push(`${permissionNote}；执行结果：失败（凭据刷新失败）。`);
      lines.push(audit);
      return { ok: false, text: lines.join('\n') };
    }
    result = await runWith(refreshed);
    if (result && result.refused) {
      const lines = [
        '连接被拒绝：已强制刷新凭据并重试一次仍失败。可能是实例未开机、端口未放行或平台已轮换凭据，请稍后重试或到简幻欢官方面板确认。',
      ];
      if (persistNote) lines.push(persistNote);
      lines.push(`${permissionNote}；执行结果：失败（重试后仍被拒绝）。`);
      lines.push(audit);
      return { ok: false, text: lines.join('\n') };
    }
  }
  const body = result.ok
    ? (check.batch && Array.isArray(result.items)
      ? renderBatchUploadOutcome({
        items: result.items,
        preview: check.batch,
        aborted: result.aborted === true,
        changedSources: check.changedSources,
        unconfirmed: check.unconfirmed,
      })
      : result.text)
    : renderSftpFailure(result);
  const lines = [body];
  if (persistNote) lines.push(persistNote);
  lines.push(result.ok && !check.batch ? `${permissionNote}；执行结果：成功。` : result.ok ? `${permissionNote}。` : `${permissionNote}；执行结果：失败。`);
  lines.push(audit);
  return { ok: result.ok === true, text: lines.join('\n') };
}

/** 渲染 SFTP 执行失败结果（入口文本已经 runSftpOperation 脱敏+有界）。 */
function renderSftpFailure(r) {
  return r.message || 'SFTP 操作失败。';
}

/** 渲染凭据获取失败（403 任务队列透传 msg 并建议稍后重试）。 */
export function renderSftpCredentialFailure(credential) {
  const head = `SFTP 连接未建立：凭据获取失败（${credential.msg || '服务端未给出说明'}）。`;
  const lines = [head];
  const isQueue = (credential.kind === 'business' || credential.kind === 'http')
    && (credential.status === 403 || credential.code === 403 || String(credential.msg || '').includes('任务队列'));
  if (isQueue) {
    lines.push('实例任务队列占用中：请稍后重试。');
  } else if (credential.kind === 'auth-invalid') {
    lines.push('简幻欢凭据已失效，请重新执行 simpfun_login。');
  } else if (credential.kind === 'auth-blocked') {
    lines.push('当前网络/运营商被简幻欢访问策略限制：请更换网络环境或按平台提示完成认证后重试。');
  } else if (credential.kind === 'network' || credential.kind === 'timeout') {
    lines.push('网络异常：请稍后重试。');
  } else if (credential.kind === 'shape') {
    lines.push('请稍后重试；若持续出现请反馈平台接口变更。');
  }
  return lines.join('\n');
}

/** 内置本地白名单根（localFileRoots 未配置时的默认——工作区/桌面/下载）。 */
function builtinLocalRoots() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const roots = [process.cwd()];
  if (home) {
    roots.push(join(home, 'Desktop'), join(home, 'Downloads'));
  }
  return roots;
}

/** 解析生效的本地白名单根（配置 localFileRoots 非空时完全替换内置默认）。 */
function resolveLocalRoots(cfg) {
  const raw = cfg.localFileRoots;
  if (raw !== undefined && !Array.isArray(raw)) return null;
  if (Array.isArray(raw) && raw.some((root) => typeof root !== 'string')) return null;
  const configured = Array.isArray(raw) ? raw.filter((root) => root.trim() !== '') : [];
  return configured.length ? configured : builtinLocalRoots();
}

function sameLocalTarget(left, right) {
  const normalize = (value) => {
    const clean = process.platform === 'win32' && value.startsWith('\\\\?\\') ? value.slice(4) : value;
    return process.platform === 'win32' ? clean.toLowerCase() : clean;
  };
  return typeof left === 'string' && typeof right === 'string' && normalize(left) === normalize(right);
}

/**
 * 执行一次 simpfun_sftp 调用：先校验请求，再按当前 DSH 会话权限选择直通或受限路径。
 * 下载在授权和本地可写范围验证完成前不创建目录、不连接 SFTP。
 */
export async function executeSftp(ctx, config, deps, args, exec = {}) {
  const operation = args && args.operation;
  const instanceId = assertInstanceId(args ? args.instanceId : undefined);
  if (!instanceId) {
    return 'instanceId 非法：实例 ID（serverid）只能是 1–16 位数字，可先用 simpfun_instances 查看。';
  }
  const spec = Object.prototype.hasOwnProperty.call(OPERATIONS, operation) ? OPERATIONS[operation] : undefined;
  if (!spec) {
    return `不支持的操作类型 ${JSON.stringify(operation) ?? 'undefined'}；可用操作：${SFTP_OPERATION_IDS.join(' / ')}。`;
  }

  if (exec?.signal?.aborted) {
    return 'SFTP 操作已取消（收到中止信号），未获取凭据。';
  }
  const check = await validateOperationArgs(operation, args ?? {});
  if (!check.ok) return check.message;
  if (operation === 'archive' || operation === 'unarchive') {
    return '当前版本暂不支持 archive/unarchive（归档需要单独的压缩方案）；可改用 upload/download 逐个传输文件。';
  }

  const isLocalTransfer = operation === 'upload' || operation === 'download';
  if (isLocalTransfer) {
    const localCheck = await resolveLocalPath(check.local, {
      mustExist: operation === 'upload',
      rejectDirectory: operation === 'download',
      allowDirectory: operation === 'upload',
    });
    if (!localCheck.ok) return localCheck.message;
    check.local = localCheck.resolved;
    check.sizeBytes = localCheck.sizeBytes;
    check.isDirectory = localCheck.isDirectory === true;
    if (operation === 'upload' && !check.isDirectory) check.sizeMB = localCheck.sizeMB;
  }

  const state = await authState(ctx);
  if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);

  const permissions = resolveSimpfunPermissions(ctx, exec, { includeSandbox: true });
  const fullAccess = permissions.fullAccess;
  let localRoots;
  let nativeRoots;

  if (operation === 'download' && !fullAccess) {
    const sandbox = permissions.sandboxPolicy;
    if (!sandbox) {
      return '无法确认当前 DSH 本地文件策略，不能证明下载目标可写；下载未执行。';
    }
    if (sandbox.mode === 'read-only') {
      return '当前 DSH 会话为 read-only：下载需要修改本地文件，操作未执行。';
    }
    if (sandbox.mode !== 'workspace-write' && sandbox.mode !== 'danger-full-access') {
      return '无法确认当前 DSH 本地写入范围；下载未执行。';
    }
  }

  if (isLocalTransfer && fullAccess && operation === 'upload' && check.isDirectory) {
    // Full access 目录直传：仍做清单校验（映射合法性/遍历上限），但不询问、不受插件额度约束。
    const preview = await buildUploadPreview({
      rootAbs: check.local,
      remoteTarget: check.remote,
      normalizeRemote: normalizeRemotePath,
    });
    if (!preview.ok) return preview.message;
    check.batch = preview;
  }

  if (isLocalTransfer && !fullAccess) {
    let configuredRoots;
    try {
      configuredRoots = readVolatile(config?.localFileRoots);
    } catch {
      return '本地传输目录配置不可读；操作未执行。';
    }
    localRoots = resolveLocalRoots({ localFileRoots: configuredRoots });
    if (!localRoots) return '本地传输目录配置格式无效；操作未执行。';
    const quota = resolveTransferQuota(config);
    if (!quota.ok) return quota.message;

    if (operation === 'download') {
      const localCheck = await checkLocalPath(check.local, localRoots, { rejectDirectory: true });
      if (!localCheck.ok) return localCheck.message;
      check.local = localCheck.resolved;
      // 覆盖披露供确认卡展示：本地 stat 即可判定，不连接远端。
      check.overwrite = localCheck.exists
        ? { exists: true, sizeBytes: localCheck.sizeBytes }
        : { exists: false };
      const downloadQuota = assertTransferQuota({ count: 1, totalBytes: 0, maxFiles: quota.maxFiles, maxMB: quota.maxMB });
      if (!downloadQuota.ok) return downloadQuota.message;
      check.maxBytes = quota.maxMB * 1048576;

      if (permissions.sandboxPolicy.mode === 'workspace-write') {
        const resolvedRoots = await resolveSandboxWritableRoots(permissions.sandboxPolicy);
        if (!resolvedRoots.ok) return resolvedRoots.message;
        nativeRoots = resolvedRoots.roots;
        const nativeCheck = await checkLocalPath(check.local, nativeRoots, { rejectDirectory: true });
        if (!nativeCheck.ok) {
          return `DSH workspace-write 不允许写入该下载目标；操作未执行。${nativeCheck.message}`;
        }
        check.local = nativeCheck.resolved;
      }

      const approvedTarget = check.local;
      const sandbox = permissions.sandboxPolicy;
      check.validateLocalWrite = async () => {
        const pluginCheck = await checkLocalPath(approvedTarget, localRoots, { rejectDirectory: true });
        if (!pluginCheck.ok || !sameLocalTarget(pluginCheck.resolved, approvedTarget)) {
          throw new Error('下载目标在确认后发生变化或已不在插件允许目录内；未写入本地文件。');
        }
        if (sandbox.mode === 'workspace-write') {
          const nativeCheck = await checkLocalPath(approvedTarget, nativeRoots, { rejectDirectory: true });
          if (!nativeCheck.ok || !sameLocalTarget(nativeCheck.resolved, approvedTarget)) {
            throw new Error('下载目标在确认后发生变化或超出 DSH 可写范围；未写入本地文件。');
          }
        }
      };
    } else if (check.isDirectory) {
      // 目录批次（根内/根外一致）：清单预览 → 额度预检 → 整批一次确认。
      const insideCheck = await checkLocalPath(check.local, localRoots, {});
      check.outsideRoots = !insideCheck.ok || !sameLocalTarget(insideCheck.resolved, check.local);
      const preview = await buildUploadPreview({
        rootAbs: check.local,
        remoteTarget: check.remote,
        normalizeRemote: normalizeRemotePath,
      });
      if (!preview.ok) return preview.message;
      const batchQuota = assertTransferQuota({
        count: preview.files.length,
        totalBytes: preview.totalBytes,
        maxFiles: quota.maxFiles,
        maxMB: quota.maxMB,
      });
      if (!batchQuota.ok) return batchQuota.message;
      check.batch = preview;
    } else {
      const localCheck = await checkLocalPath(check.local, localRoots, { mustExist: true });
      if (localCheck.ok) {
        check.local = localCheck.resolved;
        const singleQuota = assertTransferQuota({
          count: 1,
          totalBytes: check.sizeBytes ?? 0,
          maxFiles: quota.maxFiles,
          maxMB: quota.maxMB,
        });
        if (!singleQuota.ok) return singleQuota.message;
      } else if (localCheck.reason === 'outside-roots') {
        // 根外单文件：一次性授权（不写名单；换文件/实例/远程路径需重新确认）。
        check.outsideRoots = true;
      } else {
        return localCheck.message;
      }
    }
  }

  const operationId = `sftp:${operation}`;
  let autoAllowed = false;
  if (!fullAccess && spec.approval && !isLocalTransfer) {
    try {
      const configured = readVolatile(config?.autoApprovedOperations);
      autoAllowed = Array.isArray(configured) && configured.includes(operationId);
    } catch {
      autoAllowed = false;
    }
  }
  const needsApproval = spec.approval && !fullAccess && !autoAllowed;
  let persistNote = '';
  if (needsApproval) {
    if (permissions.approvalPolicy === 'never') {
      return '当前 DSH 会话审批策略为 never，且没有适用的 SFTP 操作授权；操作未执行。';
    }
    if (permissions.approvalPolicy !== 'ask') {
      return '无法确认当前 DSH 会话审批策略；SFTP 操作未执行。';
    }
    let decision;
    try {
      decision = await askSftpApproval(
        ctx,
        summarizeApproval(operation, instanceId, check),
        buildApprovalDetail(operation, instanceId, check, isLocalTransfer),
        exec.agent,
        exec.signal,
        !isLocalTransfer,
      );
    } catch {
      return '需要你在会话中确认该操作，当前没有活动的确认通道；操作未执行。';
    }
    if (decision === 'deny') return '操作已取消：未建立 SFTP 连接。';
    if (decision === 'always') persistNote = await persistSftpAutoApproval(ctx, operationId);
  }

  if (operation === 'download' && typeof check.validateLocalWrite === 'function') {
    try {
      await check.validateLocalWrite();
    } catch (error) {
      return `${error?.message || '下载目标权限复核失败'} 下载未执行。`;
    }
  }

  if (operation === 'upload' && !fullAccess) {
    const verification = await verifyUploadBeforeExecution(check);
    if (verification) return verification;
  }

  const permissionNote = fullAccess
    ? `权限来源：${permissionSourceText(permissions)}`
    : autoAllowed
      ? `权限来源：插件免审批名单（${operationId}）`
      : needsApproval
        ? `权限来源：本次用户确认（${permissionSourceText(permissions)}）`
        : '权限来源：只读操作';

  if (exec && exec.signal && exec.signal.aborted) {
    return 'SFTP 操作已取消（收到中止信号），未获取凭据。';
  }
  const credential = await getSftpCredential(ctx, config, deps, instanceId, exec && exec.signal);
  if (exec && exec.signal && exec.signal.aborted) {
    return 'SFTP 操作已取消（收到中止信号），未建立连接。';
  }
  if (!credential.ok) {
    const lines = [renderSftpCredentialFailure(credential)];
    lines.push(`${permissionNote}；执行结果：未执行（凭据获取失败）。`);
    return lines.join('\n');
  }

  const executableFiles = check.executable ?? check.batch?.files;
  const audit = check.batch
    ? `已执行操作：sftp:upload（批量 ${executableFiles.length} 项，实例 ${instanceId}）`
    : `已执行操作：sftp:${operation}（实例 ${instanceId}）`;
  const prepared = {
    operation,
    instanceId,
    check,
    credential,
    clientFactory: deps && deps.sftpClientFactory,
    permissionNote,
    persistNote,
    audit,
  };

  const wantBackground = !args || args.background !== false;
  let degradeNote = '';
  if (wantBackground) {
    const jobs = probeJobs(ctx);
    if (!jobs) {
      degradeNote = '后台任务服务不可用，已同步执行。\n';
    } else if (!(exec && exec.agent)) {
      degradeNote = '后台任务不可用：当前调用没有归属会话，已同步执行。\n';
    } else {
      const pool = resolveTransferPool(deps);
      applyTransferPoolMax(config, pool);
      const started = startSftpBackgroundJob(jobs, {
        label: buildJobLabel(operation, instanceId, check),
        pool,
        execute: async ({ signal, updateProgress, append }) => executeSftpWork(ctx, config, deps, prepared, signal, {
          onProgress: updateProgress,
          onItem: append,
        }),
      }, exec);
      if (started.ok) {
        return `SFTP 操作已转入后台：任务 ${started.jobId}（可用 job_output 读取、job_list 查看、job_kill 取消；完成时自动通知）。`;
      }
      degradeNote = '后台任务服务不可用，已同步执行。\n';
    }
  }
  const workResult = await executeSftpWork(ctx, config, deps, prepared, exec && exec.signal);
  return degradeNote + workResult.text;
}
