/**
 * 简幻欢账号登录授权流程：flow key 与凭据记录键一致；独立客户端登录（不带旧 token），
 * 成功后用新 token 探针一次，探针失败 token 照存（status 记 'unknown'）。
 * 失败 notify 人话后抛同文案错误；username/passwd/token 不进日志/notify/错误消息。
 */

import { AuthorizationDeclinedError } from '@deepseek-ai/dsh-authorization';
import { readVolatile } from './config.js';
import { createApiClient } from './api-client.js';
import { runDetached } from './error-boundaries.js';
import { throwIfAborted } from './errors.js';
import { normalizeResult } from './normalize.js';
import { API_TOKEN_KEY } from './credentials.js';

/** 登录 400（账号或密码错误）。 */
const MSG_BAD_CREDENTIALS = '账号或密码错误，请检查后重试';
/** 登录 401（运营商/IP 白名单拒绝，不是凭据失效）。 */
const MSG_WHITELIST_REJECTED = '当前运营商/IP 不在简幻欢允许范围，请更换网络或按平台提示用微信小程序认证';
/** 5xx/HTML/网络异常/响应形状异常的兜底文案。 */
const MSG_SERVICE_UNAVAILABLE = '简幻欢服务暂时不可用，请稍后再试';
/** 撤回（signal 已中止）时的内部错误消息；seam 按 signal.aborted 归结为 cancelled，不外显。 */
const MSG_ABORTED = '登录已中止';
/** 登录成功后的下一步指路（成功 notify 与部分成功 statusDetail 变体共用，常量单源）。 */
const MSG_LOGIN_NEXT_STEP = '新建对话并选择「简幻欢助手」预设即可开始使用';

/** 登录失败结果映射为固定中文文案（不拼接响应原文与凭据）。 */
function loginFailMessage(result) {
  if (result.status === 400) return MSG_BAD_CREDENTIALS;
  if (result.status === 401) return MSG_WHITELIST_REJECTED;
  return MSG_SERVICE_UNAVAILABLE;
}

/** 读取本次登录的超时快照：volatile 引用每次 run 开始读取一次；非正数回退 undefined（用默认 30s）。 */
function readRunTimeoutMs(config) {
  const raw = readVolatile(config && config.requestTimeoutMs);
  return typeof raw === 'number' && raw > 0 ? raw : undefined;
}

/** 注册「简幻欢账号登录」授权流程；不使用 deps.api（避免附带旧 token），仅识别可选 deps.fetchImpl（测试注入）。 */
export function registerLogin(ctx, config, deps) {
  const fetchImpl = deps && deps.fetchImpl;

  return ctx.authorization.registerFlow({
    key: API_TOKEN_KEY,
    label: '简幻欢账号登录',
    methods: [{ id: 'password', label: '账号密码' }],
    /** 账号密码登录运行体。 */
    async run(session) {
      let failureMessage = '登录未完成，请重试';
      try {
        // volatile 合规：每次 run 开始读取超时快照，不跨 run 复用旧值。
        const timeoutMs = readRunTimeoutMs(config);
        const username = await session.prompt({
          kind: 'text',
          message: '请输入简幻欢账号（用户名）',
          placeholder: '用户名',
        });
        throwIfAborted(session.signal);
        const passwd = await session.prompt({
          kind: 'secret',
          message: '请输入简幻欢密码',
          placeholder: '密码',
        });
        throwIfAborted(session.signal);

        // 独立客户端（无 getToken）：登录绝不携带已存 token。
        const loginClient = createApiClient({ timeoutMs, fetchImpl });
        const loginRes = await loginClient.postForm(
          '/api/auth/login',
          { username, passwd },
          { signal: session.signal },
        );

        const token = loginRes.ok && loginRes.data && typeof loginRes.data.token === 'string'
          ? loginRes.data.token
          : null;
        if (!token) {
          if (session.signal && session.signal.aborted) {
            // 撤回：直接抛错，seam 按 signal.aborted 归结为 cancelled，不发误导性文案。
            throw new Error(MSG_ABORTED);
          }
          const message = loginRes.ok ? MSG_SERVICE_UNAVAILABLE : loginFailMessage(loginRes);
          failureMessage = message;
          await runDetached(() => session.notify({ message }), { operation: 'login-notify', domain: 'auth', secrets: [username, passwd] });
          throw new Error(message);
        }

        // 探针：携带新 token 确认有效并补齐 uid/username。
        const probeClient = createApiClient({ timeoutMs, getToken: async () => token, fetchImpl });
        // 探针先过 normalizeResult 再读 info，与 account/validator 探针口径一致。
        const probeRes = normalizeResult(await probeClient.get('/api/auth/info', { signal: session.signal }));

        let uid = null;
        let accountName = username;
        let status = 'valid';
        let statusDetail = null;
        let lastCheckedAt = null;
        const info = probeRes.ok && probeRes.data && typeof probeRes.data.info === 'object' && probeRes.data.info !== null
          ? probeRes.data.info
          : null;
        if (info) {
          uid = info.id ?? null;
          if (typeof info.username === 'string' && info.username) {
            accountName = info.username;
          }
          lastCheckedAt = new Date().toISOString();
        } else {
          if (session.signal && session.signal.aborted) {
            throw new Error(MSG_ABORTED);
          }
          // 登录已成功：token 照常保存，探针失败只降级为 unknown。
          status = 'unknown';
          statusDetail = probeRes.ok
            ? '登录成功，但账号信息返回异常，已保存登录凭据。' + MSG_LOGIN_NEXT_STEP
            : '登录成功，但校验账号信息未通过（类型 ' + probeRes.kind
              + (probeRes.status ? '，HTTP ' + probeRes.status : '') + '），已保存登录凭据。' + MSG_LOGIN_NEXT_STEP;
        }

        throwIfAborted(session.signal);
        await session.commit({
          kind: 'grant',
          payload: {
            token,
            uid,
            username: accountName,
            storedAt: new Date().toISOString(),
            lastCheckedAt,
            status,
            statusDetail,
          },
        });
        if (!session.signal?.aborted) await runDetached(() => session.notify({ message: '登录成功：' + MSG_LOGIN_NEXT_STEP }), { operation: 'login-notify', domain: 'auth', secrets: [username, passwd, token] });
      } catch (error) {
        let declined = false;
        try { declined = error instanceof AuthorizationDeclinedError; } catch { /* 无法读取类型。 */ }
        if (declined) throw new AuthorizationDeclinedError('已取消登录');
        if (session.signal?.aborted) throw new Error(MSG_ABORTED);
        throw new Error(failureMessage);
      }
    },
  });
}
