/**
 * SFTP 文件通道网关：凭据门（TTL 缓存 + 被拒强制刷新重试）、路径门（防穿越）、
 * 审批门（list/read/stat 免审批；「总是允许」按 sftp:<operation> 粒度，路径永不入名单）、
 * 执行门（in-process ssh2-sftp-client，输出一律脱敏+有界）。
 * 零外泄：SFTP 四元组永不进入返回模型的内容、日志或错误文案。
 */

import { createHash } from 'node:crypto';
import { readVolatileConfig } from './config.js';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { authGuidance, authState } from './auth-state.js';
import { readSftpRecord, sftpKey, writeSftpRecord } from './credentials.js';
import { normalizeResult } from './normalize.js';
import { runSftpOperation } from './sftp-client.js';
import { assertInstanceId, checkLocalPath, sanitizeApprovalText } from './validate.js';

/** SFTP 凭据缓存 TTL（默认 24 小时）。 */
export const SFTP_TTL_MS = 24 * 3600 * 1000;

/** simpfun_sftp 支持的操作 id（免审批名单粒度为 sftp:<operation>）。 */
export const SFTP_OPERATION_IDS = ['list', 'read', 'stat', 'write', 'edit', 'mkdir', 'delete', 'rename', 'chmod', 'upload', 'download', 'archive', 'unarchive'];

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

/** 获取指定实例的 SFTP 凭据（懒获取 + TTL 缓存）；四元组永不进入任何错误文案。 */
export async function getSftpCredential(ctx, config, deps, instanceId) {
  const record = await readSftpRecord(ctx, instanceId);
  const payload = record && record.payload;
  if (isCompleteQuad(payload) && typeof payload.fetchedAt === 'string') {
    const age = Date.now() - Date.parse(payload.fetchedAt);
    if (Number.isFinite(age) && age >= 0 && age < SFTP_TTL_MS) {
      return { ok: true, ...toQuad(payload), fetchedAt: payload.fetchedAt, fromCache: true };
    }
  }
  const raw = await deps.api.get(`/api/ins/${String(instanceId)}/sftp`);
  const result = normalizeResult(raw);
  if (!result.ok) {
    return { ok: false, kind: result.kind, status: result.status, code: result.code, msg: result.msg };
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
  const saved = await writeSftpRecord(ctx, instanceId, quad);
  return { ok: true, ...quad, fetchedAt: saved.payload.fetchedAt, fromCache: false };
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
  if (selected.includes(ALWAYS_LABEL)) return 'always';
  if (selected.includes(APPROVE_LABEL)) return 'allow';
  return 'deny';
}

/** 「总是允许」→ 把 operationId（如 sftp:write）追加进 autoApprovedOperations（幂等去重）；具体路径永不写入名单。 */
export async function persistSftpAutoApproval(ctx, operationId) {
  try {
    const entries = typeof ctx.configEditor?.entries === 'function' ? ctx.configEditor.entries() : [];
    const entry = entries.find((candidate) => candidate && candidate.options && candidate.options.id === CONFIG_ENTRY_ID);
    if (!entry) throw new Error('config entry not found');
    await ctx.configEditor.edit(entry, (current) => ({
      ...current,
      autoApprovedOperations: [...new Set([...((current && current.autoApprovedOperations) || []), operationId])],
    }));
    return '';
  } catch {
    return '（提示：免审批偏好写入失败，下次同操作仍会再次询问。）';
  }
}

/** 按操作组装审批正文（操作中文 + 实例 + 路径；永不含凭据；全部经 sanitizeApprovalText 清洗）。 */
function summarizeApproval(operation, instanceId, check) {
  const spec = OPERATIONS[operation];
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
    parts.push(operation === 'upload' ? `本地文件 ${sanitizeApprovalText(check.local, 200)}` : `本地目标 ${sanitizeApprovalText(check.local, 200)}`);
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

/** 审批 detail 正文（说明三选项语义与免审批粒度）。 */
function buildApprovalDetail(operation, instanceId) {
  return `即将通过 SFTP 在实例 ${instanceId} 上执行 ${operation}（操作类型 id：sftp:${operation}）。`
    + '允许：仅本次执行；总是允许：该操作类型今后免审批（免审批粒度为操作类型，具体路径不写入免审批名单）；'
    + '拒绝：取消，不建立任何 SFTP 连接。';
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
      let sizeMB = 0;
      try {
        const info = await stat(args.localPath);
        sizeMB = info.size / 1048576;
      } catch {
        return { ok: false, message: `本地文件不存在：${args.localPath}` };
      }
      return { ok: true, remote, local: args.localPath, sizeMB };
    }
    case 'download': {
      if (remote === undefined) return needRemote();
      if (typeof args.localPath !== 'string' || args.localPath.trim() === '') {
        return { ok: false, message: 'download 需要参数 localPath（本地保存路径）' };
      }
      return { ok: true, remote, local: args.localPath };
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
async function runOperation({ operation, check, credential, exec, clientFactory }) {
  return runSftpOperation({
    operation,
    remote: check.remote,
    toRemote: check.toRemote,
    local: check.local,
    content: check.content,
    sizeMB: check.sizeMB,
    mode: check.mode,
    oldString: check.oldString,
    newString: check.newString,
    replaceAll: check.replaceAll,
    credential,
    signal: exec && exec.signal,
    clientFactory,
  });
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
  const configured = Array.isArray(cfg.localFileRoots) ? cfg.localFileRoots.filter((root) => typeof root === 'string' && root.trim() !== '') : [];
  return configured.length ? configured : builtinLocalRoots();
}

/**
 * 执行一次 simpfun_sftp 调用：参数校验（含本地白名单）→ 登录态预检 → 审批门 →
 * 凭据门 → 执行（连接被拒强制刷新凭据重试一次）→ 渲染。
 * 全流程无子进程；除真实执行路径外不产生网络请求；输出一律脱敏+有界。
 */
export async function executeSftp(ctx, config, deps, args, exec = {}) {
  // volatile 合规：每次操作入口做一次配置快照；快照可跨本次操作内的 await，不跨操作复用。
  const cfg = readVolatileConfig(config ?? {});
  const operation = args && args.operation;
  // 实例 id 白名单（纯数字；杜绝 ../ 与命令行元字符进入 URL）。
  const instanceId = assertInstanceId(args ? args.instanceId : undefined);
  if (!instanceId) {
    return 'instanceId 非法：实例 ID（serverid）只能是 1–16 位数字，可先用 simpfun_instances 查看。';
  }
  const spec = Object.prototype.hasOwnProperty.call(OPERATIONS, operation) ? OPERATIONS[operation] : undefined;
  if (!spec) {
    return `不支持的操作类型 ${JSON.stringify(operation) ?? 'undefined'}；可用操作：${SFTP_OPERATION_IDS.join(' / ')}。`;
  }

  // 参数与路径校验（含防穿越；失败零审批零连接）。
  const check = await validateOperationArgs(operation, args ?? {});
  if (!check.ok) return check.message;

  // archive/unarchive 暂不支持：识别 id 但返回明确文案，不走审批、不建连接。
  if (operation === 'archive' || operation === 'unarchive') {
    return '当前版本暂不支持 archive/unarchive（归档需要单独的压缩方案）；可改用 upload/download 逐个传输文件。';
  }

  // 本地路径白名单（upload/download 的 localPath 唯一入口）；
  // 通过后 check.local 换成解析后的绝对路径——审批所示即实际传给 SFTP 客户端的路径。
  const isLocalTransfer = operation === 'upload' || operation === 'download';
  if (isLocalTransfer) {
    const localCheck = await checkLocalPath(check.local, resolveLocalRoots(cfg), { mustExist: operation === 'upload' });
    if (!localCheck.ok) return localCheck.message;
    check.local = localCheck.resolved;
    if (operation === 'upload') check.sizeMB = localCheck.sizeMB;
  }
  if (operation === 'download') {
    // 尽力创建本地父目录（本地文件系统准备，无连接、无凭据）。
    await mkdir(dirname(check.local), { recursive: true }).catch(() => {});
  }

  // 登录态预检（工具层未登录拒绝：absent/invalid 短路）。
  const state = await authState(ctx);
  if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);

  // 审批门：list/read 免审批；其余按 sftp:<operation> 粒度（路径永不入免审批名单）。
  // upload/download 例外：永远逐次确认、无「总是允许」，且忽略免审批名单——
  // 历史残留的 sftp:upload/sftp:download 条目一律视为无效。
  const operationId = `sftp:${operation}`;
  const autoList = Array.isArray(cfg.autoApprovedOperations) ? cfg.autoApprovedOperations : [];
  const autoAllowed = spec.approval && !autoList.includes(operationId);
  const needsApproval = spec.approval && (isLocalTransfer || autoAllowed);
  let persistNote = '';
  if (needsApproval) {
    let decision;
    try {
      decision = await askSftpApproval(
        ctx,
        summarizeApproval(operation, instanceId, check),
        buildApprovalDetail(operation, instanceId),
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

  // 凭据门（懒获取 + TTL；四元组永不进任何返回文案）。
  const credential = await getSftpCredential(ctx, cfg, deps, instanceId);
  if (!credential.ok) return renderSftpCredentialFailure(credential);

  // 执行（in-process ssh2-sftp-client）；连接被拒/认证失败 → 删记录强制刷新凭据，重试一次。
  const audit = `已执行操作：sftp:${operation}（实例 ${instanceId}）`;
  const runWith = (cred) => runOperation({
    operation,
    check,
    credential: cred,
    exec,
    clientFactory: deps && deps.sftpClientFactory,
  });
  let result = await runWith(credential);
  if (result && result.refused) {
    try {
      await ctx.credentials.deleteRecord(sftpKey(instanceId));
    } catch {
      // 删除失败不阻断：继续重取
    }
    const refreshed = await getSftpCredential(ctx, cfg, deps, instanceId);
    if (!refreshed.ok) {
      return renderSftpCredentialFailure(refreshed) + '\n' + audit;
    }
    result = await runWith(refreshed);
    if (result && result.refused) {
      const lines = [
        '连接被拒绝：已强制刷新凭据并重试一次仍失败。可能是实例未开机、端口未放行或平台已轮换凭据，请稍后重试或到简幻欢官方面板确认。',
      ];
      if (persistNote) lines.push(persistNote);
      lines.push(audit);
      return lines.join('\n');
    }
  }
  const body = result.ok ? result.text : renderSftpFailure(result);
  const lines = [body];
  if (persistNote) lines.push(persistNote);
  lines.push(audit);
  return lines.join('\n');
}
