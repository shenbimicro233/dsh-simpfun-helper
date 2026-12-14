/**
 * simpfun_account 工具—— 只读查看账号信息。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/api-client.js';
import { renderAccount, renderApiFailure } from '../src/read-format.js';

/** 注册 simpfun_account 工具。 */
export function registerAccountTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_account',
    description:
      'Read SimpFun account details including UID, username, points, diamonds, verification and Pro status, linked QQ account and platform announcements.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(_args, exec) {
      const state = await authState(ctx);
      if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);
      const api = deps && deps.api;
      if (!api) return '插件内部错误：API 客户端未注入。';
      const result = normalizeResult(await api.get('/api/auth/info', { signal: exec && exec.signal }));
      if (!result.ok) return renderApiFailure(result, state);
      return maskSecrets(renderAccount(result.data && result.data.info));
    },
  }));
}
