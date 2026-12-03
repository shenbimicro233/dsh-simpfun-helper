/**
 * simpfun_logout 工具。
 *
 * 退出登录：删除本机保存的简幻欢 API token 记录，并清除全部 SFTP 连接缓存
 * （SFTP 记录可能绑定旧 token 的会话，一并失效更安全）。
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import { deleteApiToken, deleteSftpRecords } from '../src/credentials.js';

/** 注册 simpfun_logout 工具。 */
export function registerLogoutTools(ctx, config, deps) {
  ctx.tools.register(defineTool({
    name: 'simpfun_logout',
    description: '退出简幻欢账号登录：删除本机保存的登录凭据，并清除本机 SFTP 连接缓存。之后如需使用简幻欢功能须重新调用 simpfun_login。',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      await deleteApiToken(ctx);
      await deleteSftpRecords(ctx);
      return '已退出登录并清除本机 SFTP 连接缓存';
    },
  }));
}
