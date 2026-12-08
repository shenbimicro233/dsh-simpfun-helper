/**
 * simpfun_sftp 工具定义与网关调用入口。
 * Full access 与受限会话由网关按当前权限策略分流。
 */

import { executeSftp, isConcurrencySafeSftp } from '../src/sftp-gateway.js';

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
      'upload 本地上传（localPath 可为文件或目录：目录按递归清单整批确认/执行，成功后自动按权威 start.sh 同步属主与权限：/start.sh → /home/container/start.sh 候选顺序，缺失则注明未同步、不猜默认值）/',
      'download 下载到本地（archive/unarchive 本版本暂不支持，调用会得到明确提示）。',
      '所有操作默认转入 DSH 后台任务执行：工具调用立即返回任务 id，进度与结果经任务输出环送达，完成时自动通知；可用 job_output 读取、job_list 查看、job_kill 取消。传 background:false 改为同步执行并直接返回结果文本。',
      'upload/download 支持 resume:true 断点续传：下载续写同目录 .simpsftp.part 临时文件（等长直接收尾、不足续写尾部、超长截断重下、失败保留临时文件）；上传对远端较小文件续写尾部（等长跳过并同步权限、远端更大拒绝）。resume 只按字节偏移续传，不校验远端半截内容与本地前缀一致；同一目标路径的并发传输冲突不保证。',
      'upload/download 可与其它工具调用并行执行；同时进行的传输数受 sftpMaxConcurrentTransfers 限制（默认 2），超限任务在后台排队等待（进度行可见）。',
      'list/read/stat 为只读操作，免插件确认。普通 Full access 会话（danger-full-access + never）下，全部已支持操作直接执行，绕过 localFileRoots、免审批名单、选文件、覆盖确认及传输配额；仍校验参数、登录、凭据和文件/服务器实际错误。',
      '其他会话按 DSH 当前审批与文件策略处理：受限传输（单文件或整批）受 localFileRoots、sftpBatchMaxFiles/sftpBatchMaxMB 约束并逐次整批确认。configured 目录外的文件/目录也可上传，但需要用户按一次性授权卡确认（绑定本次的来源、大小、目标实例与远程路径，不写入免审批名单；换文件/目标/会话需重新确认，执行前会复核文件未变化）。执行时按批准清单重扫源目录：新增或已变化的文件不传输并如实报告；目录清单外的符号链接不传输。',
      '受限下载在确认卡披露覆盖情况（将覆盖已有文件/新建），远端大小先按配额预检、传输中逐字节计数；写入走同目录临时文件，失败或取消时本地目标保持不变。',
      '下载还必须在 DSH 原生可写范围与插件目录的交集中，read-only 会话拒绝下载；never 不弹出插件确认框。',
      'SFTP upload/download 始终只按本次操作授权，不使用持久免审批条目；其他变更可按 sftp:<operation> 授权，路径不会写入名单。',
      '连接被拒/认证失败会自动刷新凭据重试一次。受限会话的审批卡仍在工具调用内先行完成，确认后才创建后台任务。',
    ].join('\n'),
    parameters: {
      operation: {
        type: 'string',
        description: '操作类型',
        enum: ['list', 'read', 'stat', 'write', 'edit', 'mkdir', 'delete', 'rename', 'chmod', 'upload', 'download', 'archive', 'unarchive'],
      },
      instanceId: { type: 'string', description: '目标实例 ID（serverid，1–16 位数字字符串）' },
      remotePath: { type: 'string', description: '远程路径（posix 风格；拒绝 ".." 段）' },
      localPath: { type: 'string', description: '本地文件路径（upload/download 用）' },
      content: { type: 'string', description: '写入的文件内容（仅 write 用，≤1MB）' },
      toPath: { type: 'string', description: '新路径（rename/归档目标用）' },
      mode: { type: 'string', description: '目标权限（3–4 位八进制字符串，如 0755；仅 chmod 用）' },
      oldString: { type: 'string', description: '待替换的原文（非空；默认必须唯一出现；仅 edit 用）' },
      newString: { type: 'string', description: '替换后的新文（可为空串即删除；仅 edit 用）' },
      replaceAll: { type: 'boolean', description: 'true 时替换全部出现（默认 false；仅 edit 用）' },
      background: { type: 'boolean', description: '默认 true：转入 DSH 后台任务执行（立即返回任务 id，完成自动通知）；false：同步执行并直接返回结果文本' },
      resume: { type: 'boolean', description: '默认 false；true 时启用断点续传（仅 upload/download 生效，其它操作传了照旧忽略）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: (args) => isConcurrencySafeSftp(args),
    async execute(args, exec) {
      return runSimpfunSftp(ctx, config, deps, args, exec);
    },
  }));
}

/** simpfun_sftp 的纯执行入口（测试直接调用，不经 ctx.tools 注册）。 */
export async function runSimpfunSftp(ctx, config, deps, args, exec) {
  return executeSftp(ctx, config, deps, args, exec);
}
