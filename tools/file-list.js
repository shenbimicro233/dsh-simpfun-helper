/**
 * simpfun_file_list 工具—— 只读列出实例目录内容。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { maskSecrets } from '../src/safe-text.js';
import { runTool } from '../src/errors.js';
import { renderFileList, throwApiFailure } from '../src/read-format.js';

/** 规范化目录路径：空 → '/'；不以 / 开头 → 补 '/'。 */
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
      'List up to 100 files and subdirectories on an instance with names, types, sizes and modification times. Read-only. Use simpfun_file_read for text files.',
    parameters: {
      instanceId: {
        type: 'string',
        required: true,
        description: 'Instance ID (serverid) from simpfun_instances.',
      },
      path: {
        type: 'string',
        description: 'Directory path starting with / (default /).',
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
      const path = '/api/ins/' + encodeURIComponent(args.instanceId) + '/file/list';
      const result = normalizeResult(await api.get(path, { query: { path: normalizePath(args.path) }, signal: exec && exec.signal }));
      if (!result.ok) return throwApiFailure(result, state);
      return maskSecrets(renderFileList(result.data && result.data.list));
      }, { signal: exec?.signal });
    },
  }));
}
