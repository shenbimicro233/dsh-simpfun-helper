/**
 * simpfun_file_read 工具—— 只读窗口化读取实例文本文件（SFTP 流式行窗口）。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { maskSecrets } from '../src/safe-text.js';
import { runTool } from '../src/errors.js';
import { renderFileWindow, isProbablyBinary, WINDOW_DEFAULT_LIMIT, WINDOW_MAX_CHARS } from '../src/read-format.js';

/** 注册 simpfun_file_read 工具。 */
export function registerFileReadTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_file_read',
    description:
      'Read a numbered window of an instance text file over SFTP, streaming only the requested lines (up to 32,768 characters). Page with offset and limit. Suspected binary files are skipped. Use simpfun_sftp download to retrieve them.',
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
      const runReadonly = deps && deps.sftpReadonlyRunner;
      if (!runReadonly) throw new Error('插件内部错误：SFTP 只读执行器未注入。');
      const offset = Number.isFinite(args.offset) ? Math.max(1, Math.floor(args.offset)) : 1;
      const limit = Number.isFinite(args.limit)
        ? Math.min(WINDOW_DEFAULT_LIMIT, Math.max(1, Math.floor(args.limit)))
        : WINDOW_DEFAULT_LIMIT;
      const result = await runReadonly(ctx, config, deps, {
        operation: 'read',
        instanceId: args.instanceId,
        remotePath: args.path,
        offset,
        limit,
        signal: exec && exec.signal,
      });
      const header = `文件 ${args.path}（请求第 ${offset} 行起，最多 ${limit} 行）：`;
      if (result && result.oversize) return maskSecrets(result.message);
      let lines = result && Array.isArray(result.lines) ? result.lines : [];
      let totalLines = result && result.totalLines != null ? result.totalLines : null;
      let reachedEnd = !!(result && result.reachedEnd);
      let hitLineLimit = !!(result && result.hitLineLimit);
      // 防御性兜底：执行器返回超窗内容时按 limit 截断，并按断流语义提示。
      if (lines.length > limit) {
        lines = lines.slice(0, limit);
        hitLineLimit = true;
        reachedEnd = false;
        totalLines = null;
      }
      if (lines.length === 0) {
        const hint = renderFileWindow([], {
          startLine: offset,
          limit,
          totalLines,
          reachedEnd,
          hitLineLimit,
        });
        return maskSecrets(`${header}\n${hint}`);
      }
      const joined = lines.join('\n');
      if (isProbablyBinary(joined)) {
        return '文件疑似二进制，不便直接在对话中查看：请改用 simpfun_sftp 的 download 操作把文件取回本地后再查看。';
      }
      const body = renderFileWindow(lines, {
        startLine: offset,
        limit,
        maxChars: WINDOW_MAX_CHARS,
        totalLines,
        reachedEnd,
        hitLineLimit,
      });
      return maskSecrets(`${header}\n${body}`);
      }, { signal: exec?.signal });
    },
  }));
}
