/**
 * 桌面主页与配置卡的 Host 侧 JSON 端点（connection.fetch 精确路由；client.js 以
 * 同源相对路径 /api/simpfun.* 调用，浏览器会话自动携带认证）。
 * 异常兜底为固定 500 文案，不落请求体与错误细节，永不含 token/凭据。
 */

import { authState } from './auth-state.js';
import { API_TOKEN_KEY, deleteApiToken, deleteSftpRecords } from './credentials.js';
import { normalizeResult } from './normalize.js';
import { maskSecrets, safeGet, safeText } from './safe-text.js';
import { reportFailure, runDetached } from './error-boundaries.js';
import { createOverviewService, projectAccount, projectInstances, projectInsDetail } from './overview.js';
import { fetchAllInstanceIds, pruneInstanceGrants, clearInstanceGrants } from './grant-maintenance.js';

/** 端点路径（/api 前缀带前导斜杠）。 */
const ENDPOINT_STATUS = '/api/simpfun.status';
const ENDPOINT_LOGIN = '/api/simpfun.login';
const ENDPOINT_LOGOUT = '/api/simpfun.logout';
const ENDPOINT_AUTHSTATE = '/api/simpfun.authstate';
const ENDPOINT_AUTH = '/api/simpfun.auth';
const ENDPOINT_INSTANCES = '/api/simpfun.instances';

/** 实例列表缓存 TTL 与上限。 */
const INSTANCES_TTL_MS = 60000;
const INSTANCES_MAX = 50;

/** 统一 JSON Response（no-store）。 */
function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** 处理器兜底文案（固定，不含请求体与错误细节）。 */
const INTERNAL_ERROR_PAYLOAD = { ok: false, error: '服务内部错误' };

/** 注册手动登录 UI 端点（传入账号卡共享的登录桥）；connection.fetch 注册自带生命周期，无需再包 ctx.effect。 */
export function registerUiRoutes(ctx, config, deps, bridge) {
  /** 是否有一次 UI 发起的登录进行中（begin 启动到落定之间）。 */
  const overview = createOverviewService({ api: deps.api });
  ctx.effect?.(() => () => overview.dispose());
  ctx.on?.('credentials/record-updated', key => {
    if (key === API_TOKEN_KEY || key?.key === API_TOKEN_KEY) overview.setIdentity(Symbol());
  });
  let attemptInFlight = false;
  /** 当前 attempt 的启动时刻（双击防抖与残留判定用）。 */
  let attemptStartedAt = 0;
  let generation = 0;
  let retryTimer = null;
  let disposed = false;
  const current = epoch => !disposed && epoch === generation;
  ctx.effect?.(() => () => {
    disposed = true;
    return cancelActiveAttempt();
  });

  /** 诊断日志（前缀约定；只含状态与原因，不含凭据）。 */
  function log(text) {
    reportFailure(text, { operation: 'ui-login', domain: 'auth' });
  }

  function notify(message) {
    return runDetached(() => bridge.interaction.notify({ message }), { operation: 'login-notify', domain: 'auth' });
  }

  function invalidateAttempt() {
    generation++;
    clearTimeout(retryTimer);
    retryTimer = null;
    attemptInFlight = false;
  }

  function cancelServices() {
    return Promise.all([
      runDetached(() => bridge.cancel(), { operation: 'login-cancel', domain: 'auth' }),
      runDetached(() => ctx.authorization?.cancel?.(API_TOKEN_KEY), { operation: 'authorization-cancel', domain: 'auth' }),
    ]);
  }

  /** 撤回残留登录尝试（reject 桥内挂起 prompt + 授权服务 cancel 兜底）；失败忽略，不阻塞新登录。 */
  function cancelActiveAttempt() {
    invalidateAttempt();
    return cancelServices();
  }

  /** GET status：登录态摘要（永不含 token）。 */
  async function serveStatus() {
    const state = await authState(ctx);
    return {
      ok: true,
      state: state.state,
      username: state.username || null,
      uid: state.uid || null,
      statusDetail: state.statusDetail || null,
      lastCheckedAt: state.lastCheckedAt || null,
    };
  }

  /**
   * POST login：驱动与工具同一授权流（不等待完成）。
   * 幂等防抖与残留自愈：已登录 → already；2 秒内已启动 → 防抖提示；
   * 残留尝试先撤回再启动——"点登录"是明确的重启意图，登录入口永不卡死。
   */
  async function handleLogin() {
    const requestEpoch = generation;
    const state = await authState(ctx);
    if (!current(requestEpoch)) return { ok: false, code: 'LOGIN_CANCELLED', error: '登录请求已取消。' };
    if (state.state === 'valid') {
      return { ok: true, already: true };
    }
    if (attemptInFlight && Date.now() - attemptStartedAt < 2000) {
      return {
        ok: false,
        code: 'ATTEMPT_IN_PROGRESS',
        error: '已有登录请求进行中：请在下方表单完成输入，或稍候重试。',
      };
    }
    const hadResidue = attemptInFlight
      || (typeof bridge.isActive === 'function' && bridge.isActive());
    if (hadResidue) {
      const cancellation = cancelActiveAttempt();
      const cancellationEpoch = generation;
      await cancellation;
      // 留出旧尝试落定（prompt reject → attempt settled → 槽位释放）的微任务时间。
      await new Promise((resolve) => { setTimeout(resolve, 120); });
      if (!current(cancellationEpoch)) return { ok: false, code: 'LOGIN_CANCELLED', error: '登录请求已取消。' };
    }
    const epoch = ++generation;
    attemptInFlight = true;
    attemptStartedAt = Date.now();
    try {
      bridge.ensureRegistered();
      // begin 的成败经表单轮询与 status 轮询可见；此处不等待、不回传细节。
      startBeginAttempt(0, epoch);
      return { ok: true };
    } catch (err) {
      attemptInFlight = false;
      await notify('登录服务暂不可用，请稍后重试');
      log('登录入口异常：' + safeText(err));
      return { ok: false, error: '登录服务暂不可用，请稍后重试。' };
    }
  }

  /** 启动一次 begin（fire-and-forget）：ALREADY_IN_FLIGHT 撤回后自动重试一次；其他失败写进桥通知。 */
  function startBeginAttempt(retry, epoch) {
    return runDetached(async () => {
      if (!current(epoch)) return;
      await ctx.authorization.begin({
        key: API_TOKEN_KEY,
        method: 'password',
        interaction: bridge.interaction,
      });
    }, {
      operation: 'login-begin', domain: 'auth',
      async onError(err) {
        if (!current(epoch)) return;
        const msg = safeText(err);
        if (retry < 1 && (safeGet(err, 'code') === 'ALREADY_IN_FLIGHT' || /ALREADY_IN_FLIGHT/i.test(msg))) {
          await cancelServices();
          if (!current(epoch)) return;
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (current(epoch)) void startBeginAttempt(retry + 1, epoch);
          }, 250);
          retryTimer.unref?.();
          return;
        }
        await notify('登录流程启动失败，请重试；若持续出现请重启 DSH');
        log('登录尝试启动失败：' + msg);
      },
      onFinally() {
        if (current(epoch) && !retryTimer) attemptInFlight = false;
      },
    });
  }

  /** POST logout：撤回在途登录尝试后删除凭据记录、SFTP 缓存记录与免审批授权名单。 */
  async function handleLogout() {
    await cancelActiveAttempt();
    await deleteApiToken(ctx);
    await deleteSftpRecords(ctx);
    // 登出即清除本插件全部本机敏感数据：免审批授权名单一并清空（volatile 原地写）。
    // 授权清空失败不阻塞登出响应（凭据删除已完成——主安全语义达成），仅记诊断；
    // grantsNote 为内部诊断标记，UI 不展示技术细节。
    let grantsNote;
    try {
      await clearInstanceGrants(ctx, config);
    } catch (error) {
      grantsNote = 'prune-failed';
      reportFailure(error, { operation: 'logout-grant-clear', domain: 'config' });
    }
    return { ok: true, ...(grantsNote ? { grantsNote } : {}) };
  }

  /** POST auth：登录表单提交/取消（JSON 体 → 桥内核）。 */
  async function handleAuth(body) {
    if (body && body.action === 'cancel') {
      await cancelActiveAttempt();
      return { ok: true, cancelled: true };
    }
    return bridge.submit({ username: body && body.username, passwd: body && body.passwd });
  }

  /** 读取 JSON 请求体（buffered 通道上限之外再设自身防御）；空体按 null 处理。 */
  async function readJsonBody(request) {
    const raw = await request.text();
    if (!raw) return null;
    return JSON.parse(raw);
  }

  /** 授权表单只复用当前账号的实例列表，避免切换账号后短暂显示旧实例。 */
  let instancesCache = { identity: null, at: 0, payload: null };

  /** GET instances：登录态守卫 + /api/ins/list 最小投影（id/name/state；无凭据、无原始报文）。 */
  async function serveInstances() {
    const state = await authState(ctx);
    if (state.state === 'absent' || state.state === 'invalid' || state.state === 'blocked') {
      return { ok: false, reason: 'auth' };
    }
    const now = Date.now();
    const identity = JSON.stringify([state.uid, state.username]);
    if (instancesCache.identity === identity && instancesCache.payload && now - instancesCache.at < INSTANCES_TTL_MS) {
      return instancesCache.payload;
    }
    const api = deps && deps.api;
    if (!api || typeof api.get !== 'function') {
      return { ok: false, reason: 'internal', msg: '插件内部错误：API 客户端未注入。' };
    }
    const result = normalizeResult(await api.get('/api/ins/list'));
    if (!result.ok) {
      const bounded = maskSecrets(typeof result.msg === 'string' ? result.msg : String(result.msg ?? '')).slice(0, 200);
      return { ok: false, reason: 'api', status: result.status ?? null, msg: bounded };
    }
    // 文档形态（api-ins-list.md，api-203443272）：信封 body 为 {code, list} 平级、无 data 层；
    // 单一形态取值，不做 {data.list} 旧形态兜底（旧形态仅留测试夹具反向断言）。
    const envelope = result.data;
    const raw = Array.isArray(envelope?.list) ? envelope.list : [];
    const instances = [];
    for (const ins of raw.slice(0, INSTANCES_MAX)) {
      const id = ins && ins.id != null ? String(ins.id) : '';
      if (!/^\d{1,16}$/.test(id)) continue;
      instances.push({
        id,
        name: ins && typeof ins.name === 'string' ? ins.name : '',
        state: ins && ins.state != null ? ins.state : null,
      });
    }
    const payload = { ok: true, instances, fetchedAt: new Date().toISOString() };
    instancesCache = { identity, at: now, payload };
    // 清理触发：独立拉取不截断的全量实例列表后清理失效授权（await 完成再把
    // pruned 计数并入本次响应；全量拉取失败不清理、不写字段）。缓存对象不携带
    // pruned，避免跨请求污染；清理写回幂等，两次触发零写。
    const all = await fetchAllInstanceIds(deps);
    if (!all.ok) return payload;
    const pruned = await pruneInstanceGrants(ctx, config, all.ids);
    return { ...payload, pruned: pruned.length };
  }

  /** 基础与总览端点注册（每条独立兜底 500）。 */
  const disposers = [
    ...['account', 'instances'].map(kind => ctx.connection.fetch.register({
      path: '/api/simpfun.overview.' + kind, methods: ['GET'], requestBody: 'buffered',
      async fetch(request) {
        try {
          const state = await authState(ctx);
          const identity = state.uid + '/' + state.username;
          const identityChanged = overview.setIdentity(identity);
          if (state.state === 'absent' || state.state === 'invalid' || state.state === 'blocked') {
            return jsonResponse({ ok: false, reason: 'auth', identity, identityChanged });
          }
          if (kind === 'account') {
            const result = await overview.query(kind, '/api/auth/info',
              projectAccount, request?.signal);
            return jsonResponse({ ...result, identity, identityChanged });
          }
          const result = await overview.query(kind, '/api/ins/list', projectInstances, request?.signal);
          if (!result.ok) return jsonResponse({ ...result, identity, identityChanged });
          const instances = await Promise.all(result.instances.map(async item => {
            const detail = await overview.query(
              'detail:' + item.id,
              '/api/ins/' + encodeURIComponent(item.id) + '/detail',
              projectInsDetail,
              request?.signal,
            );
            const { ok: detailOk, fetchedAt: detailFetchedAt, ...detailProjection } = detail;
            return {
              ...item,
              status: detailOk ? detail.status ?? null : null,
              state: detailOk && detail.state != null ? detail.state : item.state,
              ...(detailOk ? { detail: detailProjection } : {}),
            };
          }));
          // 清理触发：与 serveInstances 同源语义（完整列表 + 幂等清理），pruned 并入本次响应。
          const all = await fetchAllInstanceIds(deps);
          if (all.ok) {
            const pruned = await pruneInstanceGrants(ctx, config, all.ids);
            return jsonResponse({ ...result, instances, pruned: pruned.length, identity, identityChanged });
          }
          return jsonResponse({ ...result, instances, identity, identityChanged });
        } catch {
          return jsonResponse(INTERNAL_ERROR_PAYLOAD, 500);
        }
      },
    })),
    /** GET overview ins-detail：登录守卫 + 实例 ID 前置校验 + detail 白名单投影（非法 id 不触上游）。 */
    ctx.connection.fetch.register({
      path: '/api/simpfun.overview.ins-detail',
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request) {
        try {
          const state = await authState(ctx);
          const identity = state.uid + '/' + state.username;
          const identityChanged = overview.setIdentity(identity);
          if (state.state === 'absent' || state.state === 'invalid' || state.state === 'blocked') {
            return jsonResponse({ ok: false, reason: 'auth', identity, identityChanged });
          }
          const id = new URL(request.url, 'http://localhost').searchParams.get('id') ?? '';
          if (!/^\d{1,16}$/.test(id)) {
            return jsonResponse({ ok: false, reason: 'invalid-id', msg: '实例 ID 无效。', identity, identityChanged });
          }
          const result = await overview.query(
            'detail:' + id,
            '/api/ins/' + encodeURIComponent(id) + '/detail',
            projectInsDetail,
            request?.signal,
          );
          return jsonResponse({ ...result, identity, identityChanged });
        } catch {
          return jsonResponse(INTERNAL_ERROR_PAYLOAD, 500);
        }
      },
    }),
    ctx.connection.fetch.register({
      path: ENDPOINT_INSTANCES,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch() {
        try {
          return jsonResponse(await serveInstances());
        } catch {
          return jsonResponse(INTERNAL_ERROR_PAYLOAD, 500);
        }
      },
    }),
    ctx.connection.fetch.register({
      path: ENDPOINT_STATUS,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch() {
        try {
          return jsonResponse(await serveStatus());
        } catch {
          return jsonResponse(INTERNAL_ERROR_PAYLOAD, 500);
        }
      },
    }),
    ctx.connection.fetch.register({
      path: ENDPOINT_LOGIN,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch() {
        try {
          return jsonResponse(await handleLogin());
        } catch {
          return jsonResponse(INTERNAL_ERROR_PAYLOAD, 500);
        }
      },
    }),
    ctx.connection.fetch.register({
      path: ENDPOINT_LOGOUT,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch() {
        try {
          return jsonResponse(await handleLogout());
        } catch {
          return jsonResponse(INTERNAL_ERROR_PAYLOAD, 500);
        }
      },
    }),
    ctx.connection.fetch.register({
      path: ENDPOINT_AUTHSTATE,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch() {
        try {
          return jsonResponse(bridge.getState());
        } catch {
          return jsonResponse(INTERNAL_ERROR_PAYLOAD, 500);
        }
      },
    }),
    ctx.connection.fetch.register({
      path: ENDPOINT_AUTH,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        try {
          return jsonResponse(await handleAuth(await readJsonBody(request)));
        } catch {
          return jsonResponse({ ok: false, error: '请求体解析失败' }, 500);
        }
      },
    }),
  ];

  return disposers;
}
