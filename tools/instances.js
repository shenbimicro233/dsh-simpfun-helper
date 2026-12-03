/**
 * simpfun_instances 工具—— 只读列出账号下全部实例。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/api-client.js';
import { renderInstances, renderApiFailure } from '../src/read-format.js';

/** 注册 simpfun_instances 工具。 */
export function registerInstancesTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_instances',
    description:
      '列出简幻欢账号下的全部实例（id、名称、实例状态码（0 通常为正常）、CPU/内存/磁盘规格、创建与最近付费时间）。只读操作；其他实例类工具所需的实例 ID 均来自本列表。',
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
      const result = normalizeResult(await api.get('/api/ins/list', { signal: exec && exec.signal }));
      if (!result.ok) return renderApiFailure(result, state);
      return maskSecrets(renderInstances(result.data && result.data.list));
    },
  }));
}
