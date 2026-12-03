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
      '查看简幻欢账号信息（UID、用户名、积分、钻石、验证与 Pro 状态、QQ 绑定、平台公告）。只读操作，不修改任何数据。',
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
