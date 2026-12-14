/**
 * simpfun_login 工具。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState } from '../src/auth-state.js';
import { API_TOKEN_KEY } from '../src/credentials.js';
import { createLoginWebBridge } from '../src/login-web.js';

/** 登录页路由（与 src/login-web.js 保持一致）。 */
const LOGIN_PAGE_PATH = '/simpfun/auth';

/** 取登录页对外 URL；监听未就绪时返回 null（仅省略 URL 提示，不影响登录）。 */
function loginPageUrl(ctx) {
  try {
    if (ctx.webServer && typeof ctx.webServer.getOrigin === 'function') {
      return ctx.webServer.getOrigin() + LOGIN_PAGE_PATH;
    }
  } catch {
    // 监听未就绪：省略 URL 提示
  }
  return null;
}

/** 注册 simpfun_login 工具；bridge 缺省时自建（传入共享实例可避免重复注册登录页路由）。 */
export function registerLoginTools(ctx, config, deps, bridge) {
  const shared = bridge || createLoginWebBridge(ctx);

  ctx.tools.register(defineTool({
    name: 'simpfun_login',
    description:
      'Start SimpFun sign-in on first use, after logout or when credentials expire. The user enters credentials in the SimpFun tab of DSH Settings, without a popup or external page. Valid sessions return immediately.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(_args, exec) {
      const state = await authState(ctx);
      if (state.state === 'valid') {
        return '已登录（' + (state.username || '未知账号') + '），无需重复登录';
      }
      shared.ensureRegistered();
      const url = loginPageUrl(ctx);
      const urlHint = url ? '。也可打开本地登录页：' + url : '';
      const result = await ctx.authorization.begin({
        key: API_TOKEN_KEY,
        method: 'password',
        interaction: shared.interaction,
        signal: exec && exec.signal,
      });
      if (result.status === 'authorized') {
        const after = await authState(ctx);
        return '登录成功（' + (after.username || state.username || '未知账号') + '）';
      }
      return '登录未完成或已取消。请在 DSH 设置面板「简幻欢」标签页的表单中完成输入后重试' + urlHint;
    },
  }));
}
