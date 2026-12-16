/**
 * simpfun_onecmd_menu 工具—— 只读查看一键命令菜单。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/safe-text.js';
import { runTool } from '../src/errors.js';
import { renderOnecmdTree, throwApiFailure } from '../src/read-format.js';

/** 注册 simpfun_onecmd_menu 工具。 */
export function registerOnecmdMenuTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_onecmd_menu',
    description:
      'Browse the read-only instance command menu by group, with command names, parameters, full commands and descriptions. Use simpfun_terminal exec to send a console command.',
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
      const path = '/api/ins/' + encodeURIComponent(args.instanceId) + '/onekeycommand';
      const result = normalizeResult(await api.get(path, { signal: exec && exec.signal }));
      if (!result.ok) return throwApiFailure(result, state);
      const rendered = renderOnecmdTree(result.data && result.data.data);
      if (rendered === '' || (rendered && rendered.empty)) return '该实例暂无一键命令菜单。';
      if (rendered && rendered.parseError) {
        return '一键命令菜单解析失败：服务端返回的数据不是有效的 JSON 菜单。';
      }
      return maskSecrets(rendered);
      }, { signal: exec?.signal });
    },
  }));
}
