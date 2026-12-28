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
import { maskSecrets, safeGet, safeText } from './safe-text.js';
import { classifySftpError, toToolError } from './errors.js';
import { recentConnectionFailures, recordSftpEvent } from './diagnostics.js';
import {
  DEFAULT_READ_MAX_LINES, buildConnectOptions, closeClient, defaultClientFactory, ensureNotAborted,
  maskCredentialText, operationError, raceAbort, remoteType, remoteWalk, runSftpOperation,
} from './sftp-client.js';
import { TRANSFER_DEFAULTS } from './transfer-settings.js';
import { runSftpBatch } from './sftp-batch.js';
import { assertInstanceId, checkLocalPath, sanitizeApprovalText } from './validate.js';
import { permissionSourceText, resolveSandboxWritableRoots, resolveSimpfunPermissions } from './permissions.js';
import { persistOperationGrant } from './permission-preferences.js';
import { reportFailure } from './error-boundaries.js';
import { acquireInstanceLock, createTransferPool } from './transfer-pool.js';
import { createSftpConnectionPool } from './connection-pool.js';
import { probeJobs, startSftpBackgroundJob } from './sftp-jobs.js';
import {
  TRANSFER_WALK_CAP, assertLocalSourcesExist, parseBatch, planBatch, renderBatchQuestion, verifyPlannedSources,
} from './sftp-transfer.js';

/** SFTP 凭据缓存 TTL（默认 24 小时）。 */
export const SFTP_TTL_MS = 24 * 3600 * 1000;

/** 传输并发池：预设内共享（测试经 deps.sftpTransferPool 注入隔离实例）。 */
let sharedTransferPool = null;

/** 取传输并发池：deps 注入优先，否则模块级单例（初始上限取自共享默认值，每次请求再按配置快照同步）。 */
function resolveTransferPool(deps) {
  const injected = deps && deps.sftpTransferPool;
  if (injected) return injected;
  if (!sharedTransferPool) sharedTransferPool = createTransferPool(TRANSFER_DEFAULTS.sftpMaxConcurrentTransfers);
  return sharedTransferPool;
}

/** SFTP 空闲连接池：预设内共享（测试经 deps.sftpConnectionPool 注入隔离实例）。 */
let sharedConnectionPool = null;

/** 取空闲连接池：deps 注入优先，否则模块级单例（上限由每次请求的快照同步）。 */
function resolveConnectionPool(deps) {
  const injected = deps && deps.sftpConnectionPool;
  if (injected) return injected;
  if (!sharedConnectionPool) sharedConnectionPool = createSftpConnectionPool();
  return sharedConnectionPool;
}

/** 测试与诊断读取：当前模块级 SFTP 池单例（未创建时为 null）。 */
export function getSftpPools() {
  return { transfer: sharedTransferPool, connection: sharedConnectionPool };
}

/** 释放模块级 SFTP 池单例（幂等，可重入）：置空引用并关闭连接池空闲连接，下次执行按需重建；返回是否执行了释放，dispose 异常经 reportFailure 报告不逃逸。 */
export function disposeSftpPools() {
  const connectionPool = sharedConnectionPool;
  const transferPool = sharedTransferPool;
  sharedTransferPool = null;
  sharedConnectionPool = null;
  if (!connectionPool && !transferPool) return false;
  try {
    if (connectionPool) connectionPool.dispose();
  } catch (error) {
    reportFailure(error, { operation: 'sftp-pools-dispose', domain: 'sftp' });
    return false;
  }
  return true;
}

/** 每次请求前读取并发上限快照，配置不可读时沿用当前上限。 */
function applyTransferPoolMax(config, pool) {
  try {
    const snapshot = readVolatile(config && config.sftpMaxConcurrentTransfers);
    pool.setMax(Number.isInteger(snapshot) && snapshot >= 1 ? snapshot : TRANSFER_DEFAULTS.sftpMaxConcurrentTransfers);
  } catch {
    pool.setMax(TRANSFER_DEFAULTS.sftpMaxConcurrentTransfers);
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

/** 每次下载操作读取单文件并行 READ 并发快照；非法/不可读时由 SFTP 客户端回默认。 */
function resolveDownloadReadConcurrency(config) {
  try {
    return readVolatile(config && config.sftpDownloadReadConcurrency);
  } catch {
    return undefined;
  }
}

/** read 字节上限配置快照（sftpReadMaxKB，1–1024 夹取；非法/不可读回默认 128）。 */
function resolveReadMaxKB(config) {
  try {
    const value = Number(readVolatile(config && config.sftpReadMaxKB));
    if (!Number.isFinite(value)) return TRANSFER_DEFAULTS.sftpReadMaxKB;
    return Math.min(Math.max(Math.floor(value), 1), 1024);
  } catch {
    return TRANSFER_DEFAULTS.sftpReadMaxKB;
  }
}

/** simpfun_sftp 支持的操作 id（免审批名单粒度为 sftp:<operation>）。 */
export const SFTP_OPERATION_IDS = ['list', 'read', 'stat', 'write', 'edit', 'mkdir', 'delete', 'rename', 'chmod', 'upload', 'download', 'archive', 'unarchive'];

/** 可写入持久授权名单的 sftp 操作 id：只读操作无审批门、传输只逐次授权、归档未实现，均不可持久豁免；chmod 平台不支持（已降级为能力提示）。 */
export const SFTP_GRANTABLE_OPERATION_IDS = ['sftp:write', 'sftp:edit', 'sftp:mkdir', 'sftp:delete', 'sftp:rename'];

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
  delete: { label: '删除远程文件/空目录', approval: true },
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
    // 单一文档形态（api-177911612）：信封 {code, data:{ip, port, user_name, password}} 双层 data；
    // 信封顶层平级四元组非文档形态，不做兜底容错。
    const candidate = (body && typeof body === 'object') ? (isCompleteQuad(body.data) ? body.data : null) : null;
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

/**
 * 规范化远程路径：posix 风格折叠，拒绝 '..' 段与 NUL，空白 → '/'，'~' 前缀整体保留；非法输入返回 null。
 * allowGlob=true 时放行 * ?（仅用于 list 只读浏览；变更类操作必须保持拒绝）。
 */
export function normalizeRemotePath(userPath, { allowGlob = false } = {}) {
  if (typeof userPath !== 'string') return null;
  if (userPath.includes('\u0000')) return null;
  // 通配符默认拒绝：变更类操作（rm 等）会波及审批所示路径之外的文件。
  if (!allowGlob && (userPath.includes('*') || userPath.includes('?'))) return null;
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
  if (allowAlways && selected[0] === ALWAYS_LABEL) return 'always';
  if (selected[0] === APPROVE_LABEL) return 'allow';
  return 'deny';
}

export async function persistSftpAutoApproval(ctx, operationId) {
  return persistOperationGrant(ctx, operationId);
}

/** 按操作组装审批正文（操作中文 + 实例 + 路径；永不含凭据；全部经 sanitizeApprovalText 清洗）。 */
function summarizeApproval(operation, instanceId, check) {
  const spec = OPERATIONS[operation];
  if (check.batch) {
    return renderBatchQuestion({ preview: check.batch, instanceId, concurrency: check.concurrency, resume: check.resume });
  }
  const parts = [sanitizeApprovalText(`${spec.label}：实例 ${instanceId}`, 160)];
  parts.push(`远程路径 ${sanitizeApprovalText(maskSecrets(check.remote), 200)}`);
  if (operation === 'rename') parts.push(`新路径 ${sanitizeApprovalText(maskSecrets(check.toRemote), 200)}`);
  if (operation === 'chmod') parts.push(`新权限 ${sanitizeApprovalText(`0o${check.mode.toString(8)}`, 16)}`);
  if (operation === 'edit') {
    // edit 审批摘要：old/new 摘录 + 替换策略，让用户看清实际改动。
    const oldExcerpt = maskSecrets(check.oldString).split(/\r?\n/, 1)[0] ?? '';
    const newExcerpt = maskSecrets((check.newString || '')).split(/\r?\n/, 1)[0] ?? '';
    const strategy = check.replaceAll ? '全部替换' : '仅唯一匹配时替换';
    parts.push(`替换「${sanitizeApprovalText(oldExcerpt, 80)}」（共 ${check.oldString.length} 字符）→「${sanitizeApprovalText(newExcerpt, 80)}」（共 ${check.newString.length} 字符），${strategy}`);
  }
  if (check.content !== undefined) {
    // write 审批内容摘要：首行预览 + SHA-256 前 12 位，让用户看清实际写入什么。
    const firstLine = maskSecrets(check.content).split(/\r?\n/, 1)[0] ?? '';
    const hash = createHash('sha256').update(check.content, 'utf8').digest('hex').slice(0, 12);
    parts.push(`内容摘要「${sanitizeApprovalText(firstLine, 80)}」/ SHA-256 ${hash} / 共 ${check.content.length} 字符`);
  }
  return parts.join('，');
}

/** 审批 detail 正文：受限传输说明一次性授权语义；其余说明三选项语义与免审批粒度。 */
function buildApprovalDetail(operation, instanceId, check, isTransfer) {
  const layerNote = '本确认属于插件的持久授权层；DSH 会话审批策略决定本次能否询问。';
  if (isTransfer || check.batch?.files.length > 1) {
    return `实例 ${instanceId} 的 ${operation} 整批清单一次批准，只授权本次来源与目标，不写入免审批名单。`
      + '更换文件、实例、远程路径或目标后需重新确认。拒绝将取消整批操作，不建立任何 SFTP 连接。';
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

/** 目录展开上限快照（sftpWalkCap，1–1000000 夹取；缺失/非法回退 TRANSFER_WALK_CAP 保持向后兼容）。 */
function resolveWalkCap(config) {
  try {
    const value = Number(readVolatile(config && config.sftpWalkCap));
    if (!Number.isFinite(value)) return TRANSFER_WALK_CAP;
    return Math.min(Math.max(Math.floor(value), 1), 1000000);
  } catch {
    return TRANSFER_WALK_CAP;
  }
}

/**
 * 受限传输的授权输入准备（审批策略/沙箱/本地白名单/额度形态的拒绝性检查）。
 * 必须在远程目录展开（免审批只读 stat/readdir）之前完成，使本地与策略问题零凭据零连接即拒绝；
 * download 目标在此做宽松本地白名单预检（只查根归属，不判文件/目录形态——形态由 planBatch 精确复核）。
 */
async function prepareTransferOptions(operation, check, config, permissions, signal) {
  const options = { normalizeRemote: normalizeRemotePath };
  if (!permissions.fullAccess && operation !== 'delete') {
    if (operation === 'download') {
      // 下载逐次授权，不聚合免审批——审批策略先行 fail closed（零凭据零连接）。
      if (permissions.approvalPolicy === 'never') {
        return { ok: false, message: '当前 DSH 会话审批策略为 never，且没有适用的 SFTP 操作授权；操作未执行。' };
      }
      if (permissions.approvalPolicy !== 'ask') {
        return { ok: false, message: '无法确认当前 DSH 会话审批策略；SFTP 操作未执行。' };
      }
      const sandbox = permissions.sandboxPolicy;
      if (!sandbox) return { ok: false, message: '无法确认当前 DSH 本地文件策略，不能证明下载目标可写；下载未执行。' };
      if (sandbox.mode === 'read-only') return { ok: false, message: '当前 DSH 会话为 read-only：下载需要修改本地文件，操作未执行。' };
      if (sandbox.mode === 'workspace-write') {
        const native = await resolveSandboxWritableRoots(sandbox);
        if (!native.ok) return native;
        options.nativeRoots = native.roots;
      } else if (sandbox.mode !== 'danger-full-access') {
        return { ok: false, message: '无法确认当前 DSH 本地写入范围；下载未执行。' };
      }
    }
    try {
      options.roots = resolveLocalRoots({ localFileRoots: readVolatile(config?.localFileRoots) });
    } catch {
      return { ok: false, message: '本地传输目录配置不可读；操作未执行。' };
    }
    if (!options.roots) return { ok: false, message: '本地传输目录配置格式无效；操作未执行。' };
    options.quota = resolveTransferQuota(config);
    if (!options.quota.ok) return options.quota;
    if (operation === 'download') {
      for (const [index, input] of check.inputs.entries()) {
        if (signal?.aborted) return { ok: false, message: 'SFTP 操作已取消。' };
        if (options.roots) {
          const allowed = await checkLocalPath(input.local, options.roots, {});
          if (!allowed.ok) return { ok: false, message: `items[${index}] ${allowed.message}` };
        }
        if (options.nativeRoots) {
          const native = await checkLocalPath(input.local, options.nativeRoots, {});
          if (!native.ok) {
            return { ok: false, message: `items[${index}] DSH workspace-write 不允许写入该下载目标。${native.message ?? ''}` };
          }
        }
      }
    }
  }
  return { ok: true, options };
}

/**
 * 审批前对 download 清单做远程目录判定与展开（免审批只读，与 list/stat 同级）：
 * 每项一次 client.stat 判目录（失败 ENOENT 报「文件不存在」）；目录项经同一池连接跑 remoteWalk。
 * 展开失败/取消不自动重试（免凭据刷新重试语义），直接返回错误文案让模型重试；
 * 连接被拒时删除凭据缓存，使下次重试重新获取凭据。返回 { ok, expansion, skipped } 或 { ok:false, message }。
 */
async function expandRemoteDownloadItems({ ctx, instanceId, check, credential, signal, connectionPool, clientFactory, walkCap }) {
  const expansion = new Map();
  const skipped = [];
  let handle = null;
  let client;
  let failureClass = null; // 'aborted' | 'unknown' | 'disconnected' | 'business'
  /** 展开失败进入诊断环形缓冲（安全白名单字段，与操作层同一脱敏口径）。 */
  const noteFailure = (err) => {
    try {
      const failure = classifySftpError(err);
      recordSftpEvent({
        operation: 'download（目录展开）',
        instanceId,
        outcome: failure.aborted ? 'aborted' : failure.refused ? 'refused' : failure.unknown ? 'unknown' : 'failed',
        durationMs: null,
        errorClass: failure.disconnected ? 'disconnect' : failure.refused ? 'refused' : failure.aborted ? 'aborted' : 'other',
        message: maskSecrets(maskCredentialText(safeText(err, { limit: 160 }), credential)),
        code: failure.code,
        aborted: failure.aborted, unknown: failure.unknown,
        disconnected: failure.disconnected, refused: failure.refused,
      });
    } catch {
      // 诊断失败不影响结果
    }
  };
  const renderFailure = (index, err, remote) => {
    if (err?.aborted || signal?.aborted) return { ok: false, aborted: true, message: 'SFTP 操作已取消（收到中止信号），未建立连接。' };
    const code = err && err.code;
    const notFound = code === 2 || code === 4 || code === 'ENOENT'
      || /no such file|not exist|not found/i.test(String(err?.message || ''));
    if (notFound) {
      return { ok: false, message: `items[${index}] 文件不存在：${sanitizeApprovalText(maskSecrets(maskCredentialText(remote, credential)), 200)}；操作未执行。` };
    }
    if (err instanceof Error && /目录树超过展开上限/.test(err.message)) {
      return { ok: false, message: `items[${index}] ${err.message} 操作未执行。` };
    }
    const failure = classifySftpError(err);
    return { ok: false, message: `items[${index}] 远程目录展开失败：${maskSecrets(maskCredentialText(failure.message, credential)).slice(0, 200)}；操作未执行，请稍后重试。` };
  };
  try {
    if (connectionPool) {
      handle = await connectionPool.acquire(instanceId, credential, signal, clientFactory);
      client = handle.client;
    } else {
      client = clientFactory ? clientFactory() : defaultClientFactory();
      await raceAbort(client.connect(buildConnectOptions(credential)), signal);
    }
    for (const [index, input] of check.inputs.entries()) {
      ensureNotAborted(signal);
      let info;
      try {
        info = await raceAbort(client.stat(input.remote), signal);
      } catch (cause) {
        const err = operationError(cause);
        const failure = classifySftpError(err);
        failureClass = failure.aborted ? 'aborted' : failure.unknown ? 'unknown' : failure.disconnected ? 'disconnected' : 'business';
        if (failure.refused && !failure.aborted) {
          try { await ctx.credentials.deleteRecord(sftpKey(instanceId)); } catch { /* 删除失败不阻断报错 */ }
        }
        noteFailure(err);
        return renderFailure(index, err, input.remote);
      }
      if (remoteType(info) !== 'directory') continue; // 文件项走现有路径
      try {
        const walk = await remoteWalk(client, input.remote, { cap: walkCap, signal });
        expansion.set(index, walk.files);
        skipped.push(...walk.skipped);
      } catch (cause) {
        const err = cause instanceof Error && /目录树超过展开上限|的列表不可读|远程名称非法/.test(cause.message) ? cause : operationError(cause);
        const failure = classifySftpError(err);
        failureClass = failure.aborted ? 'aborted' : failure.unknown ? 'unknown' : failure.disconnected ? 'disconnected' : 'business';
        noteFailure(err);
        return renderFailure(index, err, input.remote);
      }
    }
    return { ok: true, expansion, skipped };
  } catch (err) {
    const failure = classifySftpError(err);
    failureClass = failure.aborted ? 'aborted' : failure.unknown ? 'unknown' : failure.disconnected ? 'disconnected' : 'business';
    if (failure.refused && !failure.aborted) {
      try { await ctx.credentials.deleteRecord(sftpKey(instanceId)); } catch { /* 删除失败不阻断报错 */ }
    }
    noteFailure(err);
    if (failure.aborted || signal?.aborted) return { ok: false, aborted: true, message: 'SFTP 操作已取消（收到中止信号），未建立连接。' };
    return { ok: false, message: `远程目录展开连接失败：${maskSecrets(maskCredentialText(failure.message, credential)).slice(0, 200)}；操作未执行，请稍后重试。` };
  } finally {
    if (handle) {
      if (failureClass === null) handle.release(true);
      else if (failureClass === 'aborted' || failureClass === 'unknown' || failureClass === 'disconnected') handle.discard();
      else handle.release(false);
    } else {
      await closeClient(client);
    }
  }
}

/** 按操作校验并规范化参数（审批前完成——绝不先审批后失败）。 */
async function validateOperationArgs(operation, args) {
  if (['delete', 'upload', 'download'].includes(operation)) return parseBatch(operation, args, normalizeRemotePath);
  if (Object.hasOwn(args, 'items')) return { ok: false, message: `${operation} 不接受 items，请使用原有路径字段。` };
  const hasRemote = args.remotePath !== undefined && args.remotePath !== null;
  // 通配符分级：仅 list（只读浏览）放行 * ?——实测 ssh2-sftp-client 的 stat/read 走单路径字面查找，
  // 服务端不做 glob 展开，放行只会误导；变更类操作一律保持拒绝。
  const allowGlob = operation === 'list';
  const remote = hasRemote ? normalizeRemotePath(args.remotePath, { allowGlob }) : undefined;
  if (hasRemote && remote === null) {
    return { ok: false, message: `远程路径非法（含 ".." 段、空字节或通配符 *?）：${sanitizeApprovalText(maskSecrets(String(args.remotePath)), 200)}` };
  }
  const needRemote = () => ({ ok: false, message: `${OPERATIONS[operation].label} 需要参数 remotePath（远程路径）` });
  switch (operation) {
    case 'list':
      return { ok: true, remote: remote ?? '/' };
    case 'read':
    case 'stat':
    case 'mkdir':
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
        return { ok: false, message: `chmod 需要参数 mode（3–4 位八进制字符串，如 0755）：收到 ${sanitizeApprovalText(maskSecrets(String(rawMode)), 24)}` };
      }
      return { ok: true, remote, mode: parseInt(rawMode, 8) };
    }
    case 'rename': {
      if (remote === undefined) return needRemote();
      if (args.toPath === undefined || args.toPath === null) {
        return { ok: false, message: 'rename 需要参数 toPath（新路径）' };
      }
      const toRemote = normalizeRemotePath(args.toPath);
      if (toRemote === null) return { ok: false, message: `rename 的新路径非法（含 ".." 段、空字节或通配符 *?）：${sanitizeApprovalText(maskSecrets(String(args.toPath)), 200)}` };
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
    case 'archive': {
      if (remote === undefined) return needRemote();
      let toRemote;
      if (args.toPath !== undefined && args.toPath !== null) {
        toRemote = normalizeRemotePath(args.toPath);
        if (toRemote === null) return { ok: false, message: `archive 的 toPath 非法（含 ".." 段、空字节或通配符 *?）：${sanitizeApprovalText(maskSecrets(String(args.toPath)), 200)}` };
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
        if (toRemote === null) return { ok: false, message: `unarchive 的 toPath 非法（含 ".." 段、空字节或通配符 *?）：${sanitizeApprovalText(maskSecrets(String(args.toPath)), 200)}` };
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

/** 后台任务 label：单行描述操作源/目标（路径不含凭据；适配器再做脱敏截断）。 */
function buildJobLabel(operation, instanceId, check) {
  if (check.batch) return `${OPERATIONS[operation].label}（实例 ${instanceId}，共 ${check.batch.files.length} 项）`;
  return `${OPERATIONS[operation].label} ${check.remote}`;
}

/** upload/download 可并行；其余操作保持独占。 */
export function isConcurrencySafeSftp(args) {
  return Boolean(args && (args.operation === 'upload' || args.operation === 'download'));
}

/** 进入清单执行前终止，所有项均未开始。 */
function unstartedSummary(check) {
  const count = check.batch?.files.length;
  return count ? `总计 ${count} 项，完成 0，失败 0，已取消 0，未开始 ${count}，结果未知 0。` : '';
}

/** SFTP 执行段（同步与后台共用）：连接并执行，拒绝时刷新凭据重试一次；返回 {ok,text}，后台据其映射终态。 */
export async function executeSftpWork(ctx, config, deps, prepared, signal, hooks = {}) {
  const { operation, instanceId, check, pool } = prepared;
  let unlock;
  let held = false;
  try {
    unlock = await acquireInstanceLock(instanceId, operation === 'delete', signal);
    if (!check.batch) {
      if (pool.activeCount() >= pool.getMax()) await hooks.onProgress?.('等待并发槽位…');
      await pool.acquire(signal);
      held = true;
    }
    return await executeLocked(ctx, config, deps, prepared, signal, hooks);
  } catch (err) {
    const classified = classifySftpError(err);
    const failure = { ...classified, message: maskCredentialText(classified.message, prepared.credential) };
    const facts = { unknown: failure.unknown, disconnected: failure.disconnected, refused: failure.refused, aborted: failure.aborted || signal?.aborted === true };
    if (facts.unknown) {
      return { ok: false, ...facts, failure, text: 'SFTP 操作结果未知，请核对已执行的项目和远端状态。' };
    }
    if (facts.aborted) {
      return { ok: false, ...facts, failure, text: `SFTP 操作已取消。${unstartedSummary(check)}` };
    }
    return { ok: false, ...facts, failure, text: 'SFTP 操作执行异常，请核对已执行的项目。' };
  } finally {
    if (held) pool.release();
    unlock?.();
  }
}

async function executeLocked(ctx, config, deps, prepared, signal, hooks) {
  const { operation, instanceId, check, credential, permissionNote, persistNote, audit, clientFactory, pool, connectionPool } = prepared;
  const { onProgress, onItem } = hooks;
  const uploadTuning = check.uploadTuning ?? {};
  const runWith = (cred, disableReadRetry = false) => check.batch
    ? runSftpBatch({ ...check, instanceId, credential: cred, signal, clientFactory, pool, connectionPool, onProgress, onItem, ...uploadTuning })
    : runSftpOperation({ ...check, operation, instanceId, credential: cred, signal, clientFactory, pool: connectionPool, onProgress, disableReadRetry });
  let usedCredential = credential;
  let result = await runWith(credential);
  if (result?.refused && !signal?.aborted) {
    if (onProgress) await onProgress('连接被拒，正在刷新凭据并重试…');
    try {
      await ctx.credentials.deleteRecord(sftpKey(instanceId));
    } catch {
      // 删除失败不阻断：继续重取
    }
    const refreshed = await getSftpCredential(ctx, config, deps, instanceId, signal);
    if (signal && signal.aborted) {
      return { ok: false, aborted: true, text: `SFTP 操作已取消（收到中止信号），未建立连接。${unstartedSummary(check)}` };
    }
    if (!refreshed.ok) {
      const lines = [renderSftpCredentialFailure(refreshed)];
      const networkNote = networkContextNote();
      if (networkNote) lines.push(networkNote);
      if (check.batch) lines.push(unstartedSummary(check));
      if (persistNote) lines.push(persistNote);
      lines.push(`${permissionNote}；执行结果：失败（凭据刷新失败）。`);
      lines.push(audit);
      return { ...result, ok: false, text: lines.join('\n') };
    }
    usedCredential = refreshed;
    connectionPool?.invalidate(instanceId); // 凭据已轮换：作废同实例旧指纹的全部池内连接
    result = await runWith(refreshed, true);
    if (result && result.refused) {
      const lines = [
        '连接被拒绝：已强制刷新凭据并重试一次仍失败。可能是实例未开机、端口未放行或平台已轮换凭据，请稍后重试或到简幻欢官方面板确认。',
      ];
      const networkNote = networkContextNote();
      if (networkNote) lines.push(networkNote);
      if (check.batch) lines.push(unstartedSummary(check));
      if (persistNote) lines.push(persistNote);
      lines.push(`${permissionNote}；执行结果：失败（重试后仍被拒绝）。`);
      lines.push(audit);
      return { ...result, ok: false, text: lines.join('\n') };
    }
  }
  const body = result.text || result.message || 'SFTP 操作失败。';
  const lines = [maskSecrets(maskCredentialText(body, usedCredential))];
  const networkNote = !result.ok && (result.disconnected || result.refused) ? networkContextNote() : '';
  if (networkNote) lines.push(networkNote);
  if (persistNote) lines.push(persistNote);
  lines.push(result.items ? `${permissionNote}。` : `${permissionNote}；执行结果：${result.ok ? '成功' : '失败'}。`);
  lines.push(audit);
  return { ...result, ok: result.ok === true, aborted: result.aborted === true, text: lines.join('\n') };
}

/** 渲染凭据获取失败（403 任务队列透传 msg 并建议稍后重试）。 */
export function renderSftpCredentialFailure(credential) {
  const head = `SFTP 连接未建立：凭据获取失败（${safeText(safeGet(credential, 'msg'), { fallback: '服务端未给出说明' })}）。`;
  const lines = [head];
  const msgText = String(credential.msg || '');
  const isNoPermission = msgText.includes('没有权限');
  const isQueue = !isNoPermission && (credential.kind === 'business' || credential.kind === 'http')
    && (credential.status === 403 || credential.code === 403 || msgText.includes('任务队列'));
  if (isNoPermission) {
    lines.push('实例可能已被删除或重建（可用 simpfun_instances 对照当前实例列表后再操作）。');
  } else if (isQueue) {
    lines.push('实例任务队列占用中：请稍后重试。');
  } else if (credential.kind === 'auth-invalid') {
    lines.push('简幻欢凭据已失效，操作未完成；请提示用户在「简幻欢」侧栏重新登录后重试。');
  } else if (credential.kind === 'auth-blocked') {
    lines.push('当前网络/运营商被简幻欢访问策略限制：请更换网络环境或按平台提示完成认证后重试。');
  } else if (credential.kind === 'network' || credential.kind === 'timeout') {
    lines.push('网络异常：请稍后重试。');
  } else if (credential.kind === 'shape') {
    lines.push('请稍后重试；若持续出现请反馈平台接口变更。');
  }
  return lines.join('\n');
}

/** 近期多次连接类失败时的网络归因提示（只提示线索不判定；无近期聚集返回空串）。 */
function networkContextNote() {
  try {
    const recent = recentConnectionFailures(120000);
    if (!recent) return '';
    return `检测到近期多次连接类失败（2 分钟内 ${recent.count} 次）：疑似本地网络中断或服务端不可达，建议检查网络后重试。`;
  } catch {
    return '';
  }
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

/** 失败投影是否指向远端路径不存在（上游 ENOENT/无此文件语义）。 */
function isNotFoundFailure(result) {
  const failure = result && result.failure;
  if (!failure) return false;
  if (failure.upstreamCode === 2 || failure.upstreamCode === 4 || failure.upstreamCode === 'ENOENT') return true;
  return /no such file|not exist|not found/i.test(failure.message || '');
}

/**
 * 只读 SFTP 快捷执行路径（list/read/stat，免审批）：与 simpfun_sftp 共享凭据缓存、连接池与错误分类。
 * list 返回 rawList 条目数组（名称已脱敏）；read 返回行窗口对象（{ lines, startLine, totalLines, reachedEnd, hitLineLimit }
 * 或 oversize 建议）；stat 返回已渲染文本。任何真实失败经 toToolError 抛出安全 Error。
 */
export async function runSftpReadonly(ctx, config, deps, { operation, instanceId, remotePath, signal, offset, limit }) {
  if (signal?.aborted) {
    throw toToolError('SFTP 操作已取消（收到中止信号），未获取凭据。');
  }
  if (operation !== 'list' && operation !== 'read' && operation !== 'stat') {
    throw toToolError(`runSftpReadonly 仅支持 list/read/stat，收到 ${JSON.stringify(operation)}`);
  }
  const id = assertInstanceId(instanceId);
  if (!id) {
    throw toToolError('instanceId 非法：实例 ID（serverid）只能是 1–16 位数字，可先用 simpfun_instances 查看。');
  }
  const remote = normalizeRemotePath(remotePath, { allowGlob: operation === 'list' });
  if (remote === null) {
    throw toToolError(`远程路径非法（含 ".." 段、空字节或通配符 *?）：${sanitizeApprovalText(maskSecrets(String(remotePath)), 200)}`);
  }
  const pool = resolveTransferPool(deps);
  const connectionPool = resolveConnectionPool(deps);
  applyTransferPoolMax(config, pool);
  connectionPool.setMax(pool.getMax());
  if (signal?.aborted) {
    throw toToolError('SFTP 操作已取消（收到中止信号），未获取凭据。');
  }
  let credential = await getSftpCredential(ctx, config, deps, id, signal);
  if (signal?.aborted) {
    throw toToolError('SFTP 操作已取消（收到中止信号），未建立连接。');
  }
  if (!credential.ok) {
    throw toToolError(renderSftpCredentialFailure(credential));
  }
  const spec = {
    operation,
    instanceId: id,
    remote,
    credential,
    clientFactory: deps && deps.sftpClientFactory,
    pool: connectionPool,
    signal,
  };
  if (operation === 'list') spec.rawList = true; // 返回条目数组，由渲染层分页
  if (operation === 'read') {
    spec.window = {
      offset: Number.isFinite(offset) && offset >= 1 ? Math.floor(offset) : 1,
      limit: Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : DEFAULT_READ_MAX_LINES,
      maxBytes: resolveReadMaxKB(config) * 1024,
    };
  }
  let result = await runSftpOperation(spec);
  if (result?.refused && !signal?.aborted) {
    try { await ctx.credentials.deleteRecord(sftpKey(id)); } catch { /* 删除失败不阻断：继续重取 */ }
    const refreshed = await getSftpCredential(ctx, config, deps, id, signal);
    if (signal?.aborted) {
      throw toToolError('SFTP 操作已取消（收到中止信号），未建立连接。');
    }
    if (!refreshed.ok) {
      const note = (refreshed.kind === 'network' || refreshed.kind === 'timeout') ? networkContextNote() : '';
      throw toToolError(renderSftpCredentialFailure(refreshed) + note);
    }
    credential = refreshed;
    connectionPool.invalidate(id);
    result = await runSftpOperation({ ...spec, credential: refreshed, disableReadRetry: true });
    if (result?.refused) {
      const note = networkContextNote();
      throw toToolError('连接被拒绝：已强制刷新凭据并重试一次仍失败。可能是实例未开机、端口未放行或平台已轮换凭据，请稍后重试或到简幻欢官方面板确认。' + note);
    }
  }
  if (!result.ok) {
    if (operation === 'read' && isNotFoundFailure(result)) {
      throw toToolError(maskSecrets(maskCredentialText(`文件不存在：${remote}`, credential)));
    }
    const note = (result.disconnected || result.refused) ? networkContextNote() : '';
    throw toToolError((result.message || 'SFTP 操作失败。') + note);
  }
  if (operation === 'read') return result.text;
  if (operation === 'list') {
    const entries = Array.isArray(result.text) ? result.text : [];
    for (const entry of entries) {
      if (entry && typeof entry.name === 'string') {
        entry.name = maskSecrets(maskCredentialText(entry.name, credential));
      }
    }
    return entries;
  }
  return result.text;
}

/**
 * 执行一次 simpfun_sftp 调用：先校验请求，再按当前 DSH 会话权限选择直通或受限路径。
 * 下载在授权和本地可写范围验证完成前不创建目录、不连接 SFTP。
 */
export async function executeSftp(ctx, config, deps, args, exec = {}, options = {}) {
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
    return '当前版本暂不支持 archive/unarchive（归档需要单独的压缩方案）；可改用 upload/download 传输文件清单。';
  }
  // chmod 降级：平台 SFTP 不支持（FileZilla 中同样不可用）。在审批门与凭据读取之前直接返回能力提示，
  // 不弹审批、不取凭据、不建连接；枚举与校验逻辑保留以兼容旧会话 schema 与已配置的免审批键。
  if (operation === 'chmod') {
    return '平台 SFTP 不支持 chmod（FileZilla 中同样不可用）；权限与字符集问题请用 simpfun_action fix_permission_and_charset。';
  }

  const isLocalTransfer = operation === 'upload' || operation === 'download';
  const state = await authState(ctx);
  if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);
  const permissions = resolveSimpfunPermissions(ctx, exec, { includeSandbox: true });
  const fullAccess = permissions.fullAccess;
  const pool = resolveTransferPool(deps);
  const connectionPool = resolveConnectionPool(deps);
  applyTransferPoolMax(config, pool);
  connectionPool.setMax(pool.getMax()); // 连接池容量与传输并发上限保持同步
  check.transferLimit = pool.getMax();
  check.readMaxBytes = resolveReadMaxKB(config) * 1024;
  check.uploadTuning = operation === 'upload' ? resolveUploadTuning(config) : {};
  check.downloadReadConcurrency = operation === 'download' ? resolveDownloadReadConcurrency(config) : undefined;
  const walkCap = resolveWalkCap(config);
  if (check.inputs) {
    // 拒绝性授权检查先行（零凭据零连接），再做审批前的免审批只读目录展开，最后本地清单规划。
    const prepared = await prepareTransferOptions(operation, check, config, permissions, exec.signal);
    if (!prepared.ok) return prepared.message;
    let remoteExpansion;
    let remoteSkipped;
    if (operation === 'download') {
      if (exec.signal?.aborted) return 'SFTP 操作已取消（收到中止信号），未获取凭据。';
      const expandCredential = await getSftpCredential(ctx, config, deps, instanceId, exec.signal);
      if (exec.signal?.aborted) return 'SFTP 操作已取消（收到中止信号），未建立连接。';
      if (!expandCredential.ok) {
        const note = (expandCredential.kind === 'network' || expandCredential.kind === 'timeout') ? networkContextNote() : '';
        return renderSftpCredentialFailure(expandCredential) + note;
      }
      const expanded = await expandRemoteDownloadItems({
        ctx,
        instanceId,
        check,
        credential: expandCredential,
        signal: exec.signal,
        connectionPool,
        clientFactory: deps && deps.sftpClientFactory,
        walkCap,
      });
      if (!expanded.ok) return expanded.message;
      remoteExpansion = expanded.expansion;
      remoteSkipped = expanded.skipped;
    }
    const plan = await planBatch(operation, check, { ...prepared.options, remoteExpansion, remoteSkipped, walkCap, signal: exec.signal });
    if (!plan.ok) return plan.message;
    check.batch = plan.batch;
    check.concurrency = Math.min(pool.getMax(), check.batch.files.length);
  }
  if (exec.signal?.aborted) return 'SFTP 操作已取消，未获取凭据。';
  const canPersist = !isLocalTransfer && !(operation === 'delete' && check.batch.files.length > 1);
  const operationId = `sftp:${operation}`;
  let autoAllowed = false;
  if (!fullAccess && spec.approval && canPersist) {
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
        canPersist,
      );
    } catch {
      return '需要你在会话中确认该操作，当前没有活动的确认通道；操作未执行。';
    }
    if (decision === 'deny' || exec.signal?.aborted) return '操作已取消：未建立 SFTP 连接。';
    if (decision === 'always') persistNote = await persistSftpAutoApproval(ctx, operationId);
  }

  if (operation === 'upload') {
    if (exec.signal?.aborted) return 'SFTP 操作已取消，未获取凭据。';
    if (fullAccess) {
      // Full access 无审批等待窗口，仍在批次执行前逐项复核本地源存在且为常规文件
      // （只查存在性，不做大小/身份比对——那是受限审批后核对语义）。
      const sources = await assertLocalSourcesExist(check.batch.files, exec.signal);
      if (!sources.ok) return sources.message;
    } else {
      const verified = await verifyPlannedSources(check.batch.files, exec.signal);
      if (exec.signal?.aborted) return 'SFTP 操作已取消，未获取凭据。';
      if (!verified.unchanged.length) {
        const note = check.batch.directories.length
          ? '批准后源目录内容已全部变化，未传输任何文件（远程零写入）'
          : '源文件在确认后发生变化（路径或大小与批准内容不一致）；未执行';
        return `${note}。共 ${verified.changed.length} 项均未开始，请重新确认。`;
      }
    }
  }
  if (operation === 'download') {
    try {
      for (const file of check.batch.files) {
        if (exec.signal?.aborted) return 'SFTP 操作已取消，未获取凭据。';
        await file.validateLocalWrite();
      }
    } catch (error) {
      return `${safeText(error, { fallback: '下载目标权限复核失败' })} 下载未执行。`;
    }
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
    const networkNote = (credential.kind === 'network' || credential.kind === 'timeout') ? networkContextNote() : '';
    if (networkNote) lines.push(networkNote);
    lines.push(`${permissionNote}；执行结果：未执行（凭据获取失败）。`);
    if (options.throwOnFailure) throw toToolError(lines.join('\n'));
    return lines.join('\n');
  }

  const count = check.batch?.files.length;
  const batchLabel = count > 1 || check.batch?.directories.length ? `批量 ${count} 项，` : '';
  const audit = `已执行操作：sftp:${operation}（${batchLabel}实例 ${instanceId}）`;
  const prepared = {
    pool,
    connectionPool,
    operation,
    instanceId,
    check,
    credential,
    clientFactory: deps && deps.sftpClientFactory,
    permissionNote,
    persistNote,
    audit,
  };

  // background 默认策略：仅批量传输类（upload/download/delete）默认转后台；其余操作默认同步。
  // background:false 恒强制同步；background:true 在任何操作上显式转后台（尊重模型显式要求）。
  const BATCH_OPERATIONS = new Set(['upload', 'download', 'delete']);
  const wantBackground = BATCH_OPERATIONS.has(operation)
    ? !args || args.background !== false
    : args?.background === true;
  let degradeNote = '';
  if (wantBackground) {
    const jobs = probeJobs(ctx);
    if (!jobs) {
      degradeNote = '后台任务服务不可用，已同步执行。\n';
    } else if (!(exec && exec.agent)) {
      degradeNote = '后台任务不可用：当前调用没有归属会话，已同步执行。\n';
    } else {
      const started = startSftpBackgroundJob(jobs, {
        label: buildJobLabel(operation, instanceId, check),
        execute: async ({ signal, updateProgress, append }) => executeSftpWork(ctx, config, deps, prepared, signal, {
          onProgress: updateProgress,
          onItem: append,
        }),
      }, exec);
      if (started.ok) {
        return `SFTP 操作已转入后台：任务 ${started.jobId}（可用 job_output 读取、job_list 查看、job_kill 取消；完成时自动通知。）（本工具不接收 job_id；查询结果请用 job_output。）`;
      }
      degradeNote = '后台任务服务不可用，已同步执行。\n';
    }
  }
  const workResult = await executeSftpWork(ctx, config, deps, prepared, exec && exec.signal);
  if (options.throwOnFailure && !workResult.ok) {
    const error = toToolError(degradeNote + workResult.text, { limit: 16384 });
    if (workResult.aborted && !workResult.unknown) error.name = 'AbortError';
    throw error;
  }
  return degradeNote + workResult.text;
}
