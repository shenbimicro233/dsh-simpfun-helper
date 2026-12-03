/**
 * simpfun_instance 工具—— 只读查看单个实例详情。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/api-client.js';
import { renderDetail, renderApiFailure } from '../src/read-format.js';

/** 注册 simpfun_instance 工具。 */
export function registerInstanceTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_instance',
    description:
      '查看单个实例详情（运行状态、资源占用、游戏信息、默认地址、端口分配、钻石与流量等）。渲染包含端口分配列表——设置主端口（simpfun_set_main_port）需使用其中对应条目的 id 作为 port_id。只读操作。',
    parameters: {
      instanceId: {
        type: 'string',
        required: true,
        description: '实例 ID（simpfun_instances 列表中的 id）',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const state = await authState(ctx);
      if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);
      const api = deps && deps.api;
      if (!api) return '插件内部错误：API 客户端未注入。';
      const path = '/api/ins/' + encodeURIComponent(args.instanceId) + '/detail';
      const result = normalizeResult(await api.get(path, { signal: exec && exec.signal }));
      if (!result.ok) return renderApiFailure(result, state);
      return maskSecrets(renderDetail(result.data && result.data.data));
    },
  }));
}
