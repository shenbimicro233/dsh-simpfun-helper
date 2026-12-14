/**
 * 登录态预检（auth gate）：只读工具与 simpfun_action 共用的凭据状态门。
 * 只做"读记录 → 判状态 → 给引导文案"，不发网络请求；主动探测由 src/validator.js 负责。
 */

import { readApiTokenRecord } from './credentials.js';

/** 凭据失效的结构化错误码（工具结果中出现） */
export const SIMPFUN_TOKEN_INVALID = 'SIMPFUN_TOKEN_INVALID';

const LOGIN_RECOVERY_GUIDANCE = '无法执行该操作';

/** 读取当前登录态：无凭据记录为 'absent'，其余取记录 payload.status（缺省 'unknown'）。 */
export async function authState(ctx) {
  let record;
  try {
    record = await readApiTokenRecord(ctx);
  } catch {
    return {
      state: 'invalid',
      username: null,
      uid: null,
      statusDetail: 'unavailable',
      lastCheckedAt: null,
    };
  }
  const payload = record && record.payload;
  if (!payload || !payload.token) {
    return { state: 'absent', username: null, uid: null, statusDetail: null, lastCheckedAt: null };
  }
  const state = typeof payload.status === 'string' ? payload.status : 'unknown';
  return {
    state,
    username: typeof payload.username === 'string' ? payload.username : null,
    uid: payload.uid ?? null,
    statusDetail: typeof payload.statusDetail === 'string' ? payload.statusDetail : null,
    lastCheckedAt: typeof payload.lastCheckedAt === 'string' ? payload.lastCheckedAt : null,
  };
}

/**
 * 按状态生成中文引导文案（返回 null 表示无需引导，直接执行）。
 * 文案永不包含 token 任何形式。
 */
export function authGuidance(state) {
  switch (state.state) {
    case 'valid':
      return null;
    case 'absent':
      return `尚未登录简幻欢账号，本次操作未执行。${LOGIN_RECOVERY_GUIDANCE}`;
    case 'invalid':
      if (state.statusDetail === 'unavailable') {
        return `无法读取简幻欢凭据状态，本次操作未执行。${LOGIN_RECOVERY_GUIDANCE}`;
      }
      return `${SIMPFUN_TOKEN_INVALID}：简幻欢凭据已失效${state.username ? `（账号 ${state.username}）` : ''}，本次操作未执行。${LOGIN_RECOVERY_GUIDANCE}`;
    case 'blocked':
      return '当前网络/运营商被简幻欢访问策略限制（白名单）：请更换网络环境，或按平台提示在微信小程序完成认证后重试。';
    default:
      return '凭据状态未知（可能已过期）：将尝试本次调用；若返回未登录，请提示用户在「简幻欢」侧栏重新登录后重试。';
  }
}
