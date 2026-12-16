/** 查询本地登录状态，或导出版本与 SFTP 诊断；不发网络请求。 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';
import { renderDiagnostics } from '../src/diagnostics-render.js';
import { runTool } from '../src/errors.js';

/** payload.status → 中文标签。 */
const STATUS_LABELS = {
  valid: '有效',
  invalid: '已失效',
  blocked: '受限（白名单）',
  unknown: '未知（可能已过期）',
  absent: '未登录',
};

/** 注册 simpfun_status 工具。 */
export function registerStatusTools(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_status',
    description: 'Check local SimpFun sign-in status, account, UID, credential validity, last check and next steps by default (auth), or export runtime versions and recent SFTP diagnostics (diagnostics). Makes no network requests; diagnostics reads no credentials or session logs.',
    parameters: {
      mode: {
        type: 'string',
        enum: ['auth', 'diagnostics'],
        description: 'auth (default) shows sign-in status and next steps; diagnostics exports local versions, recent SFTP operations and known-issue hints without reading credentials or session logs.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args = {}) {
      return runTool(async () => {
        const { mode = 'auth' } = args;
        if (mode === 'diagnostics') return renderDiagnostics();
        if (mode !== 'auth') throw new Error('mode 必须为 auth 或 diagnostics。');
        const state = await authState(ctx);
        const lines = [
          '登录状态：' + (state.state === 'absent' ? '未登录' : '已登录'),
          '账号：' + (state.username || '（未记录）'),
          'uid：' + (state.uid === null || state.uid === undefined ? '（未记录）' : String(state.uid)),
          '凭据状态：' + (STATUS_LABELS[state.state] || state.state),
          '上次校验时间：' + (state.lastCheckedAt || '（从未校验）'),
        ];
        if (state.statusDetail) {
          lines.push('状态详情：' + state.statusDetail);
        }
        const guidance = authGuidance(state);
        if (guidance) {
          lines.push(guidance);
        }
        return lines.join('\n');
      });
    },
  }));
}
