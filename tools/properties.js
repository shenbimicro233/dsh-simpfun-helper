/**
 * simpfun_properties 工具—— 只读查看实例可视化配置。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/safe-text.js';
import { runTool } from '../src/errors.js';
import { windowLines, throwApiFailure } from '../src/read-format.js';

/** 注册 simpfun_properties 工具。 */
export function registerPropertiesTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_properties',
    description:
      'Read a numbered window of the raw instance settings from the properties API. This tool does not parse or modify the configuration.',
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
      const path = '/api/ins/' + encodeURIComponent(args.instanceId) + '/properties';
      const result = normalizeResult(await api.get(path, { signal: exec && exec.signal }));
      if (!result.ok) return throwApiFailure(result, state);
      const data = result.data && result.data.data;
      if (data === null || data === undefined) return '该实例暂无可视化配置。';
      if (typeof data === 'string') {
        // 先脱敏再做行窗口：行号前缀会让"行首 password"类正则失配（同 file-read）。
        return maskSecrets('可视化配置：\n' + windowLines(maskSecrets(data)));
      }
      let text;
      try {
        text = JSON.stringify(data, null, 2);
      } catch {
        text = String(data);
      }
      return maskSecrets('可视化配置（返回为非字符串形态，已按 JSON 序列化）：\n' + windowLines(maskSecrets(text)));
      }, { signal: exec?.signal });
    },
  }));
}
