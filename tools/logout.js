/**
 * simpfun_logout 工具。
 *
 * 退出登录时删除本机保存的简幻欢 API token 和全部 SFTP 凭据记录。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { deleteApiToken, deleteSftpRecords } from '../src/credentials.js';

/** 注册 simpfun_logout 工具。 */
export function registerLogoutTools(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_logout',
    description: 'Sign out of SimpFun by deleting the local API token and all cached SFTP credentials. Call simpfun_login to sign in again.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      await deleteApiToken(ctx);
      await deleteSftpRecords(ctx);
      return '已退出登录并清除本机缓存的 SFTP 凭据';
    },
  }));
}
