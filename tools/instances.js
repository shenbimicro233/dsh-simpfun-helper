/**
 * simpfun_instances 工具—— 只读列出账号下全部实例。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/safe-text.js';
import { runTool } from '../src/errors.js';
import { renderInstances, throwApiFailure } from '../src/read-format.js';

/** 注册 simpfun_instances 工具。 */
export function registerInstancesTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_instances',
    description:
      'List all SimpFun instances on this account with ID, name, state code (0 usually means normal), CPU, RAM, disk, creation and last payment times. Use these IDs as instanceId in other tools. Read-only.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(_args, exec) {
      return runTool(async () => {
      const state = await authState(ctx);
      if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);
      const api = deps && deps.api;
      if (!api) throw new Error('插件内部错误：API 客户端未注入。');
      const result = normalizeResult(await api.get('/api/ins/list', { signal: exec && exec.signal }));
      if (!result.ok) return throwApiFailure(result, state);
      return maskSecrets(renderInstances(result.data && result.data.list));
      }, { signal: exec?.signal });
    },
  }));
}
