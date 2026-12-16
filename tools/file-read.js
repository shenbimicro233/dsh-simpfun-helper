/**
 * simpfun_file_read 工具—— 只读窗口化读取实例文本文件。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/safe-text.js';
import { runTool } from '../src/errors.js';
import { windowLines, isProbablyBinary, throwApiFailure, WINDOW_DEFAULT_LIMIT } from '../src/read-format.js';

/** 注册 simpfun_file_read 工具。 */
export function registerFileReadTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_file_read',
    description:
      'Read a numbered window of an instance text file (up to 32,768 characters). Page with offset and limit. Suspected binary files are skipped. Use simpfun_sftp download to retrieve them.',
    parameters: {
      instanceId: {
        type: 'string',
        required: true,
        description: 'Instance ID (serverid) from simpfun_instances.',
      },
      path: {
        type: 'string',
        required: true,
        description: 'Absolute file path starting with / from simpfun_file_list.',
      },
      offset: {
        type: 'integer',
        description: 'First line to read (1-based, default 1).',
      },
      limit: {
        type: 'integer',
        description: `Line limit (1-${WINDOW_DEFAULT_LIMIT}, default ${WINDOW_DEFAULT_LIMIT}).`,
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
      const path = '/api/ins/' + encodeURIComponent(args.instanceId) + '/file/fetch';
      const result = normalizeResult(await api.get(path, { query: { path: args.path }, signal: exec && exec.signal }));
      if (!result.ok) return throwApiFailure(result, state);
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
      }, { signal: exec?.signal });
    },
  }));
}
