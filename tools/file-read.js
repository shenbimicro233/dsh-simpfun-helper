/**
 * simpfun_file_read 工具—— 只读窗口化读取实例文本文件。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/api-client.js';
import { windowLines, isProbablyBinary, renderApiFailure, WINDOW_DEFAULT_LIMIT } from '../src/read-format.js';

/** 注册 simpfun_file_read 工具。 */
export function registerFileReadTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_file_read',
    description:
      '读取实例上的文本文件内容（带行号按行窗口显示：默认前 200 行、窗口字符上限 32KB，可用 offset/limit 翻页）。疑似二进制的文件会被拒绝渲染并提示改用 simpfun_sftp 的 download 取回本地。只读操作。',
    parameters: {
      instanceId: {
        type: 'string',
        required: true,
        description: '实例 ID（simpfun_instances 列表中的 id）',
      },
      path: {
        type: 'string',
        required: true,
        description: '文件路径（以 / 开头的绝对路径，可在 simpfun_file_list 结果中查到）',
      },
      offset: {
        type: 'integer',
        description: '起始行号（1 起，默认 1）',
      },
      limit: {
        type: 'integer',
        description: '本次读取的行数上限（1–200，默认 200）',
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
      const path = '/api/ins/' + encodeURIComponent(args.instanceId) + '/file/fetch';
      const result = normalizeResult(await api.get(path, { query: { path: args.path }, signal: exec && exec.signal }));
      if (!result.ok) return renderApiFailure(result, state);
      const content = result.data && result.data.content;
      if (typeof content !== 'string') return '（服务端未返回文件内容）';
      if (isProbablyBinary(content)) {
        return '文件疑似二进制，不便直接在对话中查看：请改用 simpfun_sftp 的 download 操作把文件取回本地后再查看。';
      }
      const offset = Number.isFinite(args.offset) ? Math.max(1, Math.floor(args.offset)) : 1;
      const limit = Number.isFinite(args.limit)
        ? Math.min(WINDOW_DEFAULT_LIMIT, Math.max(1, Math.floor(args.limit)))
        : WINDOW_DEFAULT_LIMIT;
      const header = `文件 ${args.path}（请求第 ${offset} 行起，最多 ${limit} 行）：`;
      // 先对原始内容脱敏再做行窗口：行号前缀会让"行首 password"类正则失配，故不可只依赖最终整体脱敏。
      const safe = maskSecrets(content);
      return maskSecrets(header + '\n' + windowLines(safe, { offset, limit }));
    },
  }));
}
