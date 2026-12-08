/**
 * 终端通道：连接获取接口 + WebSocket 会话（auth 鉴权 → 输出收集）。
 * auth success 之前的 jwt error 按连接噪音宽限容忍，其后的判令牌失效；
 * stats 遥测帧忽略；token 绝不进返回值。
 */

import { normalizeResult } from './normalize.js';
import { maskSecrets } from './api-client.js';

/** exec 默认静默窗口（毫秒）：最后一帧后等待多久判定输出结束。 */
export const DEFAULT_QUIET_MS = 2500;
/** exec 总时长上限（毫秒），先到者收口。 */
export const MAX_TOTAL_MS = 15000;
/** 输出文本上限（字符，超限保留尾部）。 */
export const OUTPUT_LIMIT = 8000;
/** 连接+鉴权超时（毫秒）。 */
export const AUTH_TIMEOUT_MS = 6000;
/** jwt error 噪音帧宽限（毫秒）：auth success 未到前先容忍，超时仍未见成功才判失败。 */
export const JWT_GRACE_MS = 1500;
/** 未收到 auth success 时，待发帧（send logs/命令）的兜底发送延时（毫秒）。 */
export const FLUSH_FALLBACK_MS = 600;

/** 校验 socket 字段是合法的 ws/wss 地址。 */
export function isSocketUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'ws:' || url.protocol === 'wss:';
  } catch {
    return false;
  }
}

/** 单帧 → 文本行（宽容解析）：输出帧取行、stats 忽略、事件帧转状态行、纯文本原样收集。 */
export function frameToLines(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      raw = JSON.parse(trimmed);
    } catch {
      return [raw];
    }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const event = typeof raw.event === 'string' ? raw.event : '';
  if (!event) return null;
  const args = Array.isArray(raw.args) ? raw.args.filter((item) => typeof item === 'string') : [];
  if (event === 'stats') return [];
  if (/console|output|message|command feedback/i.test(event) && args.length > 0) {
    return args;
  }
  if (event === 'token expiring') return ['[事件] 终端令牌即将过期，会话将被断开'];
  if (event === 'jwt error') return ['[事件] 终端鉴权被拒' + (args.length ? '：' + args.join(' ') : '')];
  if (event === 'auth success' || event === 'auth') return [];
  const statusText = args.length ? ` [${args.join(' ')}]` : '';
  return [`[事件] ${event}${statusText}`];
}

function safeTerminalText(value, authToken) {
  let text = maskSecrets(typeof value === 'string' ? value : String(value ?? ''));
  if (typeof authToken === 'string' && authToken !== '') text = text.split(authToken).join('[已脱敏]');
  return text.slice(0, OUTPUT_LIMIT);
}

function safeTerminalError(error) {
  let detail;
  try {
    detail = error && typeof error.message === 'string' ? error.message : String(error);
  } catch {
    detail = '未知终端请求异常';
  }
  return maskSecrets(detail).slice(0, 500);
}

function tailJoin(chunks, limit, authToken) {
  let text = chunks.join('\n');
  if (text.length > limit) text = '…（前段已截断）\n' + text.slice(text.length - limit);
  return safeTerminalText(text, authToken);
}

/** 服务器控制台「未知命令」类回显的窄匹配（避免对普通输出误报）。 */
const UNKNOWN_COMMAND_PATTERN = /unknown (?:or incomplete )?command|未知(?:或未完成的)?命令/i;

/** 未知命令提示行（固定文案；只追加，不改写服务器原始输出）。 */
const UNKNOWN_COMMAND_HINT = '（提示：终端命令发往服务器程序的控制台，不是 shell。'
  + '可先用 simpfun_instance 确认游戏类型，再用 simpfun_onecmd_menu 查看该实例可用的一键命令。）';

/** exec 输出含「未知命令」类回显时返回追加提示行，否则空串。 */
export function unknownCommandHint(output) {
  return UNKNOWN_COMMAND_PATTERN.test(output) ? UNKNOWN_COMMAND_HINT : '';
}

/** 终端会话引擎：连 WS → auth → 发待发帧 → 收集输出直至静默窗口或总时长上限 → 关闭。 */
export function runTerminalSession({ socketUrl, authToken, commands = [], pullLogs = false, quietMs = DEFAULT_QUIET_MS, totalMs = MAX_TOTAL_MS, signal, wsFactory }) {
  return new Promise((resolve) => {
    const WS = wsFactory ?? (globalThis.WebSocket || undefined);
    if (typeof WS !== 'function') return resolve({ ok: false, stage: 'connect', msg: '当前运行环境没有可用的 WebSocket 客户端。' });
    if (!isSocketUrl(socketUrl)) return resolve({ ok: false, stage: 'connect', msg: '终端连接地址非法（socket 字段不是 ws/wss 地址）。' });

    let settled = false;
    let quietTimer;
    let hardTimer;
    let graceTimer;
    let flushFallbackTimer;
    const chunks = [];
    const pendingFrames = [];
    let sawAnyFrame = false;
    let authOk = false;
    let flushed = false;
    let jwtNoiseMsg = null;
    let ws;

    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(quietTimer);
      clearTimeout(hardTimer);
      clearTimeout(graceTimer);
      clearTimeout(flushFallbackTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      try { if (ws && ws.readyState <= 1) ws.close(); } catch { /* 尽力而为 */ }
      const safeResult = { ...result };
      if (typeof safeResult.output === 'string') safeResult.output = safeTerminalText(safeResult.output, authToken);
      if (typeof safeResult.msg === 'string') safeResult.msg = safeTerminalText(safeResult.msg, authToken).slice(0, 500);
      if (typeof safeResult.stage === 'string') safeResult.stage = safeTerminalText(safeResult.stage, authToken).slice(0, 80);
      resolve(safeResult);
    };

    const armQuiet = () => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(() => settle({ ok: true, output: tailJoin(chunks, OUTPUT_LIMIT, authToken) }), quietMs);
    };

    function onAbort() {
      settle({ ok: false, stage: 'connect', msg: '终端会话已取消。' });
    }
    if (signal) {
      if (signal.aborted) return settle({ ok: false, stage: 'connect', msg: '终端会话已取消。' });
      signal.addEventListener('abort', onAbort, { once: true });
    }

    hardTimer = setTimeout(() => {
      if (!authOk && jwtNoiseMsg) settle({ ok: false, stage: 'auth', msg: jwtNoiseMsg });
      else if (!sawAnyFrame) settle({ ok: false, stage: 'auth', msg: '终端鉴权超时：连接建立后未在时限内收到任何服务端帧。' });
      else settle({ ok: true, output: tailJoin(chunks, OUTPUT_LIMIT, authToken) });
    }, Math.max(totalMs, AUTH_TIMEOUT_MS));

    const send = (payload) => {
      try { ws.send(JSON.stringify(payload)); } catch { /* 连接可能已关，由 close/error 收口 */ }
    };

    /** 发出排队帧（send logs / 命令）并启动静默窗口；仅执行一次。 */
    const flushPending = () => {
      if (flushed) return;
      flushed = true;
      clearTimeout(flushFallbackTimer);
      for (const frame of pendingFrames) send(frame);
      if (pendingFrames.length > 0) armQuiet();
    };

    try {
      // wsFactory 可能是箭头函数（不可 new），工厂形式直接调用；默认路径才走 new。
      ws = wsFactory ? wsFactory(socketUrl) : new WS(socketUrl);
    } catch (err) {
      return settle({ ok: false, stage: 'connect', msg: '终端连接创建失败：' + (err && err.message ? err.message : String(err)) });
    }

    const add = (name, handler) => ws.addEventListener(name, handler);

    add('open', () => {
      send({ event: 'auth', args: [authToken] });
      // 待发帧统一排在 auth success 之后（同拍发出的命令会被服务端丢弃）
      if (pullLogs) pendingFrames.push({ event: 'send logs', args: [] });
      for (const command of commands) pendingFrames.push({ event: 'send command', args: [command] });
      // 兜底：个别部署不发 auth success 帧——600ms 后照发，避免会话挂死
      flushFallbackTimer = setTimeout(flushPending, FLUSH_FALLBACK_MS);
    });

    add('message', (ev) => {
      sawAnyFrame = true;
      const data = ev && typeof ev.data === 'string' ? ev.data : ev && ev.data !== undefined ? String(ev.data) : '';
      let frame = null;
      try { frame = JSON.parse(data); } catch { /* 非 JSON，交 frameToLines 按文本处理 */ }

      if (frame && typeof frame === 'object' && frame.event === 'auth success' && !authOk) {
        authOk = true;
        clearTimeout(graceTimer);
        flushPending();
        return;
      }

      const lines = frameToLines(frame ?? data);
      if (lines === null) return;

      const rejectedLine = lines.find((line) => line.startsWith('[事件] 终端鉴权被拒'));
      if (rejectedLine) {
        if (authOk) {
          // auth success 之后的 jwt error：令牌真失效/被拒
          settle({ ok: false, stage: 'auth', msg: rejectedLine.slice('[事件] '.length) });
        } else if (jwtNoiseMsg === null) {
          // auth success 之前：服务端连接噪音帧，宽限等待 auth success
          jwtNoiseMsg = rejectedLine.slice('[事件] '.length);
          graceTimer = setTimeout(() => {
            if (!authOk) settle({ ok: false, stage: 'auth', msg: jwtNoiseMsg });
          }, JWT_GRACE_MS);
        }
        return;
      }

      if (lines.length > 0) {
        chunks.push(...lines);
        armQuiet();
      }
    });

    add('close', () => {
      if (!authOk && jwtNoiseMsg) settle({ ok: false, stage: 'auth', msg: jwtNoiseMsg });
      else settle({ ok: true, output: tailJoin(chunks, OUTPUT_LIMIT, authToken) });
    });

    add('error', () => {
      if (settled) return;
      settle(sawAnyFrame
        ? { ok: true, output: tailJoin(chunks, OUTPUT_LIMIT, authToken) }
        : { ok: false, stage: 'connect', msg: '终端连接失败（WebSocket 错误），请确认实例在线后重试。' });
    });
  });
}

/** 获取终端连接信息并建立一次会话；返回模型可见文案。 */
export async function runTerminal(deps, args, mode, exec = {}) {
  const api = deps && deps.api;
  if (!api) return '插件内部错误：API 客户端未注入。';
  const instanceId = args && args.instanceId;
  if (typeof instanceId !== 'string' || instanceId.trim() === '') {
    return 'instanceId 不能为空：请提供目标实例 ID（serverid，字符串形式）。';
  }
  const path = '/api/ins/' + encodeURIComponent(instanceId) + '/ws';
  // 先过 normalizeResult 再解读 body；业务失败与 HTTP 失败走同一 __failure 透传
  // （tools 层统一渲染），避免落到「终端连接信息不完整」的误报。
  let rawInfo;
  try {
    rawInfo = await api.get(path, { signal: exec.signal });
  } catch (error) {
    return {
      __failure: {
        ok: false,
        kind: 'network',
        status: 0,
        code: 'TERMINAL_REQUEST_FAILED',
        msg: '终端连接信息请求失败：' + safeTerminalError(error),
      },
    };
  }
  const info = normalizeResult(rawInfo);
  if (!info.ok) return { __failure: info };
  const data = (info.data && info.data.data) || {};
  const socket = data.socket;
  const token = data.token;
  if (!isSocketUrl(socket) || typeof token !== 'string' || token === '') {
    return '终端连接信息不完整：服务端未返回有效的 socket 地址或鉴权 token。';
  }
  if (mode === 'info') {
    let host = socket;
    try { const u = new URL(socket); host = u.protocol + '//' + u.host + u.pathname; } catch { /* 保留原文 */ }
    return '终端 WebSocket 地址：' + host
      + '\n鉴权 token 已就绪（不展示）。连接协议：连接后发送 {"event":"auth","args":[<token>]}，命令帧 {"event":"send command","args":[<命令>]}。'
      + '\n执行命令请使用 simpfun_terminal 的 exec 操作，是否需要确认取决于当前 DSH 会话权限。';
  }
  const quietMs = Math.min(Math.max(Number(args.waitMs) || 0, 800), 8000);
  const session = await runTerminalSession({
    socketUrl: socket,
    authToken: token,
    commands: mode === 'exec' ? [String(args.command)] : [],
    pullLogs: mode === 'logs',
    quietMs,
    signal: exec.signal,
  });
  if (!session.ok) return '终端会话失败（' + safeTerminalText(session.stage, token) + '）：' + safeTerminalText(session.msg, token);
  const output = safeTerminalText(session.output.trim(), token);
  if (output === '') return '（会话已建立，静默窗口内没有新输出。）';
  const hint = mode === 'exec' ? unknownCommandHint(output) : '';
  return hint ? output + '\n' + hint : output;
}
