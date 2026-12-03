/**
 * 凭据有效期自动校验器：transition 纯函数状态转换 + registerValidator 接线
 * 四触发点（启动/记录更新/懒检查/周期）。瞬时失败落 unknown 绝不误杀；
 * 诊断日志只含状态与原因，不含任何凭据。
 */

import { API_TOKEN_KEY, readApiTokenRecord, mutateApiToken } from './credentials.js';
import { maskSecrets } from './api-client.js';
import { normalizeResult } from './normalize.js';
import { isVolatileRef, readVolatile } from './config.js';

/** 凭据失效事件名（状态变为 invalid 时发出；事件 payload 只含非机密字段）。 */
export const TOKEN_INVALID_EVENT = 'simpfun-agent/token-invalid';

/** 探针结果复用窗口（毫秒）：窗口内同 token 的重复触发直接复用最近一次结果（防风暴，兼防探针写回触发的 record-updated 事件回环）。 */
const PROBE_CACHE_MS = 60000;

/** 瞬时失败类型：不代表凭据结论，状态落 unknown 且不刷新 lastCheckedAt。 */
const TRANSIENT_KINDS = new Set(['network', 'timeout', 'server', 'http']);

/** 瞬时失败的中文标签。 */
const TRANSIENT_LABELS = {
  network: '网络错误',
  timeout: '请求超时',
  server: '服务端错误',
  http: 'HTTP 请求失败',
};

/** 当前时间的 ISO 串。 */
function isoNow() {
  return new Date().toISOString();
}

/** 取错误消息并脱敏（防御性：任何进入日志的动态文本都不含凭据）。 */
function errText(err) {
  const raw = err && err.message !== undefined ? err.message : err;
  return maskSecrets(typeof raw === 'string' ? raw : String(raw));
}

/** 探针结果 → 待写回的状态补丁（纯函数）：服务端结论落 valid/invalid/blocked，瞬时失败落 unknown 并保留原记录。 */
export function transition(prev, probeResult) {
  const kind = probeResult && typeof probeResult === 'object' && typeof probeResult.kind === 'string' ? probeResult.kind : 'unknown';
  const rawMsg = probeResult && typeof probeResult.msg === 'string' && probeResult.msg ? probeResult.msg : '';
  const msgText = rawMsg ? maskSecrets(rawMsg) : '';

  if (kind === 'ok') {
    const info = probeResult.info && typeof probeResult.info === 'object' && !Array.isArray(probeResult.info) ? probeResult.info : {};
    const patch = { status: 'valid', statusDetail: null, lastCheckedAt: isoNow() };
    if (info.id !== undefined && info.id !== null) patch.uid = info.id;
    if (typeof info.username === 'string' && info.username) patch.username = info.username;
    return patch;
  }
  if (kind === 'auth-invalid') {
    return { status: 'invalid', statusDetail: '凭据已失效（探针判定）' + (msgText ? '：' + msgText : ''), lastCheckedAt: isoNow() };
  }
  if (kind === 'auth-blocked') {
    return { status: 'blocked', statusDetail: '当前网络被访问策略拒绝（凭据保留）' + (msgText ? '：' + msgText : ''), lastCheckedAt: isoNow() };
  }
  if (TRANSIENT_KINDS.has(kind)) {
    return { status: 'unknown', statusDetail: '检查未完成（凭据保留）：' + TRANSIENT_LABELS[kind] + (msgText ? '（' + msgText + '）' : '') };
  }
  return { status: 'unknown', statusDetail: '检查未完成（凭据保留）：未知的探针结果类型' + (kind ? ' ' + kind : '') };
}

/** 把规范化结果转成 transition 的 probeResult。 */
function normalizeProbeResult(result) {
  if (result && result.ok) {
    const data = result.data;
    const info = data && typeof data === 'object' && data.info && typeof data.info === 'object' && !Array.isArray(data.info) ? data.info : {};
    return { kind: 'ok', info };
  }
  const kind = result && typeof result.kind === 'string' ? result.kind : 'unknown';
  const msg = result && typeof result.msg === 'string' ? result.msg : undefined;
  return { kind, msg };
}

/** 创建凭据校验器并接线四触发点（启动探针/记录更新监听/懒检查回调/周期定时）；返回幂等 dispose。 */
export function registerValidator(ctx, config, deps) {
  if (deps && deps.validator) {
    // 不重复注册保护
    return typeof deps.validator.dispose === 'function' ? deps.validator.dispose : () => {};
  }

  let inFlight = null; // { token, promise }：单飞锁
  let lastProbe = null; // { at, token, result }：60 秒复用窗口
  let offRecordUpdated = null;
  let offVolatileUpdated = null;
  let timer = null;
  let disposed = false;

  /** 读取当前 checkIntervalMs 快照；非正数返回 0（不启用周期定时）。 */
  function readCheckIntervalMs() {
    const raw = Number(readVolatile(config && config.checkIntervalMs));
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }

  /** 按当前 volatile 快照（重）建周期定时器；非正数不启用并清掉旧 timer。 */
  function rebuildTimer() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    const interval = readCheckIntervalMs();
    if (interval > 0) {
      timer = setInterval(() => {
        safeProbe('interval');
      }, interval);
    }
  }

  function log(text) {
    console.error('[simpfun-agent] ' + text);
  }

  /** 触发点包装：探针失败静默（只记前缀日志，不抛出）。 */
  function safeProbe(reason) {
    Promise.resolve(probeImpl({ reason })).catch((err) => {
      log('探针失败：reason=' + reason + ' error=' + errText(err));
    });
  }

  /** 主动探针：读记录→60 秒复用→单飞锁→探针→写回；无记录返回 'absent'。 */
  async function probe(opts) {
    return probeImpl({ reason: (opts && opts.reason) || 'manual', useCache: true });
  }

  /** 探针核心：useCache=false 时绕过 60 秒复用窗口（懒检查确认），仍共享在途探测。 */
  async function probeImpl({ reason = 'manual', useCache = true } = {}) {
    const record = await readApiTokenRecord(ctx);
    if (!record || !record.payload || !record.payload.token) return 'absent';
    const token = record.payload.token;
    if (useCache && lastProbe && Date.now() - lastProbe.at < PROBE_CACHE_MS && lastProbe.token === token) {
      return lastProbe.result; // 防风暴：窗口内同 token 复用最近一次结果
    }
    if (inFlight && inFlight.token === token) return inFlight.promise; // 单飞锁：并发共享
    const flight = runProbe(record, token, reason);
    inFlight = { token, promise: flight };
    void flight
      .finally(() => {
        if (inFlight && inFlight.promise === flight) inFlight = null;
      })
      .catch(() => {});
    return flight;
  }

  async function runProbe(record, token, reason) {
    let status;
    try {
      // 先过 normalizeResult 再解读 body：business 失败落入 transition 的 unknown 兜底，不误判 valid。
      const result = normalizeResult(await deps.api.get('/api/auth/info'));
      const patch = transition(record, normalizeProbeResult(result));
      await mutateApiToken(ctx, (cur) => {
        if (cur === undefined || !cur.payload || !cur.payload.token) return undefined; // 记录已不存在：不改动
        if (cur.payload.token !== token) return undefined; // 探针期间凭据已更换：不覆盖新登录
        return { ...cur, payload: { ...cur.payload, ...patch } };
      });
      status = patch.status;
      maybeEmitTokenInvalid(record, patch);
      log('凭据探针完成：status=' + status + ' reason=' + reason);
    } catch (err) {
      log('凭据探针失败：reason=' + reason + ' error=' + errText(err));
      throw err;
    }
    lastProbe = { at: Date.now(), token, result: status };
    return status;
  }

  /** 状态“变为 invalid”时发 simpfun-agent/token-invalid 事件；监听器失败被隔离。 */
  function maybeEmitTokenInvalid(record, patch) {
    if (patch.status !== 'invalid') return;
    const prevStatus = record && record.payload ? record.payload.status : undefined;
    if (prevStatus === 'invalid') return;
    if (typeof ctx.emit !== 'function') return;
    const payload = (record && record.payload) || {};
    try {
      ctx.emit(TOKEN_INVALID_EVENT, {
        username: typeof payload.username === 'string' ? payload.username : null,
        uid: payload.uid ?? null,
        statusDetail: patch.statusDetail,
        lastCheckedAt: patch.lastCheckedAt,
      });
    } catch {
      // 监听器失败被隔离，不影响探针写回
    }
  }

  /**
   * 业务接口鉴权失败回调（触发点③）：blocked 直接置 blocked（不清凭据）；
   * invalid 走完整探针确认；其他 kind 忽略。
   */
  async function handleAuthFailure(result) {
    const kind = result && typeof result.kind === 'string' ? result.kind : undefined;
    if (kind === 'auth-blocked') {
      const record = await readApiTokenRecord(ctx);
      if (!record || !record.payload || !record.payload.token) return 'absent';
      const token = record.payload.token;
      const msgText = typeof result.msg === 'string' && result.msg ? '：' + maskSecrets(result.msg) : '';
      const patch = { status: 'blocked', statusDetail: '接口返回 401（访问受限，凭据保留）' + msgText, lastCheckedAt: isoNow() };
      await mutateApiToken(ctx, (cur) => {
        if (cur === undefined || !cur.payload || !cur.payload.token) return undefined;
        if (cur.payload.token !== token) return undefined;
        return { ...cur, payload: { ...cur.payload, ...patch } };
      });
      log('凭据状态置为 blocked（接口返回 401，未发探针）');
      return 'blocked';
    }
    if (kind === 'auth-invalid') {
      // 懒检查：完整探针确认一次，区分“单次抖动”与“真失效”（绕过 60 秒复用窗口）
      const status = await probeImpl({ reason: 'auth-failure', useCache: false });
      if (status === 'valid') {
        // 探针通过：保留 valid（探针已写回），记录接口级差异说明
        await mutateApiToken(ctx, (cur) => {
          if (cur === undefined || !cur.payload || !cur.payload.token) return undefined;
          return { ...cur, payload: { ...cur.payload, statusDetail: '接口返回 401 但探针通过' } };
        });
        log('接口返回 401 但探针通过：保留 valid（可能是接口级问题）');
      }
      return status;
    }
    log('忽略非鉴权类失败回调：kind=' + String(kind));
    return undefined;
  }

  /** 清理周期定时器与事件监听（幂等；框架销毁时由 ctx.effect 兜底再调用一次也安全）。 */
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (offRecordUpdated) {
      try {
        offRecordUpdated();
      } catch {
        // 清理失败忽略
      }
      offRecordUpdated = null;
    }
    if (offVolatileUpdated) {
      try {
        offVolatileUpdated();
      } catch {
        // 清理失败忽略
      }
      offVolatileUpdated = null;
    }
    inFlight = null;
    lastProbe = null;
    log('校验器已清理：周期定时器与 credentials/record-updated 监听');
  }

  const validator = { probe, handleAuthFailure, dispose };
  deps.validator = validator;

  // 触发点②：凭据记录更新事件（key 为 API_TOKEN_KEY 时探针）。
  if (typeof ctx.on === 'function') {
    offRecordUpdated = ctx.on('credentials/record-updated', (key) => {
      if (key !== API_TOKEN_KEY) return;
      safeProbe('record-updated');
    });
    // volatile 合规：volatile 引用时监听 loader/volatile-update 即重建定时器；
    // 普通配置对象（测试注入）不注册，保持既有测试的监听计数语义。
    if (isVolatileRef(config && config.checkIntervalMs)) {
      offVolatileUpdated = ctx.on('loader/volatile-update', () => rebuildTimer());
    }
  }

  // 触发点④：周期定时（按当前快照重建；checkIntervalMs 非正数则不启用）。
  rebuildTimer();

  // 框架销毁兜底：ctx.effect 挂载 dispose。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => dispose, 'simpfunAgent.validator');
  }

  // 触发点①：注册即后台探针一次（不阻塞、失败静默+前缀日志）。
  safeProbe('startup');

  return dispose;
}
