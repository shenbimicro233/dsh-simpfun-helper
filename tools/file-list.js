/**
 * simpfun_file_list 工具—— 只读列出实例目录内容（SFTP 内核）。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { maskSecrets } from '../src/safe-text.js';
import { runTool } from '../src/errors.js';
import { renderFileList } from '../src/read-format.js';
import { DEFAULT_LIST_LIMIT } from '../src/sftp-client.js';

/** 规范化目录路径：空 → '/'；不以 / 开头 → 补 '/'（".."/NUL/通配符由 SFTP 网关校验）。 */
function normalizePath(rawPath) {
  const p = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (p === '') return '/';
  return p.startsWith('/') ? p : '/' + p;
}

/** 注册 simpfun_file_list 工具。 */
export function registerFileListTool(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_file_list',
    description:
      'List directory entries on an instance over SFTP with names, types, sizes and modification times. Read-only. Supports paging (offset/limit). Glob characters (*, ?) are accepted for listing but not expanded as patterns; filter the returned names yourself. Use simpfun_file_read for text files.',
    parameters: {
      instanceId: {
        type: 'string',
        required: true,
        description: 'Instance ID (serverid) from simpfun_instances.',
      },
      path: {
        type: 'string',
        description: 'Directory path starting with / (default /). Glob characters (*, ?) are accepted but not expanded as patterns; list the directory and filter names yourself.',
      },
      offset: {
        type: 'integer',
        description: 'Zero-based index of the first entry to return (default 0). Use with limit to page through long listings.',
      },
      limit: {
        type: 'integer',
        description: `Maximum entries to return (1-${DEFAULT_LIST_LIMIT}, default ${DEFAULT_LIST_LIMIT}).`,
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
      const entries = await runReadonly(ctx, config, deps, {
        operation: 'list',
        instanceId: args.instanceId,
        remotePath: normalizePath(args.path),
        signal: exec && exec.signal,
      });
      const offset = Number.isFinite(args.offset) && args.offset >= 0 ? Math.floor(args.offset) : 0;
      const limit = Number.isFinite(args.limit) && args.limit >= 1
        ? Math.min(DEFAULT_LIST_LIMIT, Math.floor(args.limit))
        : DEFAULT_LIST_LIMIT;
      return maskSecrets(renderFileList(entries, { offset, limit }));
      }, { signal: exec?.signal });
    },
  }));
}
