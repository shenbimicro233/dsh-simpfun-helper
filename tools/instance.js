/**
 * simpfun_instance 工具—— 只读查看单个实例详情。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/safe-text.js';
import { runTool } from '../src/errors.js';
import { renderDetail, throwApiFailure } from '../src/read-format.js';

/** 注册 simpfun_instance 工具。 */
export function registerInstanceTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_instance',
    description:
      'Read instance runtime status, resource usage, game info, default address, port allocations, diamonds and traffic. For simpfun_action set_main_port, pass the allocation ID as params.portId.',
    parameters: {
      instanceId: {
        type: 'string',
        required: true,
        description: 'Instance ID (serverid) from simpfun_instances.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      return runTool(async () => {
      const state = await authState(ctx);
      if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);
      const api = deps && deps.api;
      if (!api) throw new Error('插件内部错误：API 客户端未注入。');
      const path = '/api/ins/' + encodeURIComponent(args.instanceId) + '/detail';
      const result = normalizeResult(await api.get(path, { signal: exec && exec.signal }));
      if (!result.ok) return throwApiFailure(result, state);
      return maskSecrets(renderDetail(result.data && result.data.data));
      }, { signal: exec?.signal });
    },
  }));
}
