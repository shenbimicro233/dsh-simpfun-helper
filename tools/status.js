/**
 * simpfun_status 工具。
 *
 * 渲染当前简幻欢登录状态：登录状态/账号/uid/凭据状态/上次校验时间/statusDetail
 * + 指导文案（authGuidance）。纯本地读取，不发任何网络请求；
 * token 不以任何形式出现在输出。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { authState, authGuidance } from '../src/auth-state.js';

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
    description: 'Check local SimpFun sign-in status, account, UID, credential validity, last check and next steps. Makes no network requests.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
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
    },
  }));
}
