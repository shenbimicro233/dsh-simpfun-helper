/**
 * simpfun_sftp 工具。
 *
 * 三层门禁：
 * 1) 工具层：参数 schema 仅为 operation/instanceId/remotePath/localPath/content/toPath——
 *    枚举白名单 + 不含 host/port/user/password（连接目标只能取自凭据记录）；
 * 2) 审批层：写/删/传逐次 approval，正文=操作中文+实例+路径；
 *    「总是允许」按 sftp:<operation> 粒度写入 autoApprovedOperations，路径永不入名单；
 * 3) 执行层：in-process ssh2-sftp-client（无子进程）、normalizeRemotePath 防穿越、
 *    输出有界脱敏；archive/unarchive 本版本返回明确的暂不支持文案。
 */

import { executeSftp } from '../src/sftp-gateway.js';

/** 工具名（cordis/dsh 展示用）。 */
const TOOL_NAME = 'simpfun_sftp';

/** 注册 simpfun_sftp 工具。 */
export async function registerSftpTools(ctx, config, deps) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools');
  ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description: [
      '通过 SFTP 文件通道网关管理简幻欢实例文件（in-process ssh2-sftp-client 库执行，无本地可执行文件/子进程；连接目标取自实例凭据记录，不可指定主机）。',
      '操作：list 列目录 / read 读文件（≤32KB/≤200 行）/ stat 查询单路径元数据（免审批）/ write 写文件（content ≤1MB）/',
      'edit 编辑远程文件（oldString 字面替换，默认须唯一匹配，replaceAll: true 全部替换）/ mkdir / delete / rename / chmod 修改权限（3–4 位八进制 mode）/',
      'upload 本地上传（成功后自动按权威 start.sh 同步属主与权限：/start.sh → /home/container/start.sh 候选顺序，缺失则注明未同步、不猜默认值）/',
      'download 下载到本地（archive/unarchive 本版本暂不支持，调用会得到明确提示）。',
      'list/read/stat 免审批；其余操作需用户逐次确认（「总是允许」按操作类型生效，具体路径永不写入免审批名单）。',
      '连接被拒/认证失败会自动刷新凭据重试一次。',
    ].join('\n'),
    parameters: {
      operation: {
        type: 'string',
        description: '操作类型',
        enum: ['list', 'read', 'stat', 'write', 'edit', 'mkdir', 'delete', 'rename', 'chmod', 'upload', 'download', 'archive', 'unarchive'],
      },
      instanceId: { type: 'string', description: '目标实例 ID（serverid，字符串形式）' },
      remotePath: { type: 'string', description: '远程路径（posix 风格；拒绝 ".." 段）' },
      localPath: { type: 'string', description: '本地文件路径（upload/download 用）' },
      content: { type: 'string', description: '写入的文件内容（仅 write 用，≤1MB）' },
      toPath: { type: 'string', description: '新路径（rename/归档目标用）' },
      mode: { type: 'string', description: '目标权限（3–4 位八进制字符串，如 0755；仅 chmod 用）' },
      oldString: { type: 'string', description: '待替换的原文（非空；默认必须唯一出现；仅 edit 用）' },
      newString: { type: 'string', description: '替换后的新文（可为空串即删除；仅 edit 用）' },
      replaceAll: { type: 'boolean', description: 'true 时替换全部出现（默认 false；仅 edit 用）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return runSimpfunSftp(ctx, config, deps, args, exec);
    },
  }));
}

/** simpfun_sftp 的纯执行入口（测试直接调用，不经 ctx.tools 注册）。 */
export async function runSimpfunSftp(ctx, config, deps, args, exec) {
  return executeSftp(ctx, config, deps, args, exec);
}
