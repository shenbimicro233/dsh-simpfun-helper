/**
 * simpfun_onecmd_menu 工具—— 只读查看一键命令菜单。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/api-client.js';
import { renderOnecmdTree, renderApiFailure } from '../src/read-format.js';

/** 注册 simpfun_onecmd_menu 工具。 */
export function registerOnecmdMenuTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_onecmd_menu',
    description:
      '查看实例可用的一键命令菜单（按菜单树渲染：分组名称、每条命令的名称、参数概要与完整命令及说明）。只读操作，仅用于查阅选择；执行命令请使用相应的执行类工具。',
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
      const path = '/api/ins/' + encodeURIComponent(args.instanceId) + '/onekeycommand';
      const result = normalizeResult(await api.get(path, { signal: exec && exec.signal }));
      if (!result.ok) return renderApiFailure(result, state);
      const rendered = renderOnecmdTree(result.data && result.data.data);
      if (rendered === '' || (rendered && rendered.empty)) return '该实例暂无一键命令菜单。';
      if (rendered && rendered.parseError) {
        return '一键命令菜单解析失败：服务端返回的数据不是有效的 JSON 菜单。';
      }
      return maskSecrets(rendered);
    },
  }));
}
