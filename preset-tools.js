/**
 * dsh-simpfun-helper — 预设工具入口：挂载于「简幻欢助手」Agent 预设（preset-simpfun）。
 * 本入口 ctx 为预设 scope 上下文，ctx.tools.register() 落在预设 scope 层——
 * simpfun_* 工具只对选择该预设的会话（含经 composeFrom 继承的子代理）可见可调，
 * 其它预设调用解析为 UNKNOWN_TOOL。
 * 共享依赖经内核发布的 simpfunCore 服务桥读取；本入口不发布任何服务。
 */
import { readVolatile } from './src/config.js';
import { createTransferPool } from './src/transfer-pool.js';
import { registerLoginTools } from './tools/login.js';
import { registerLogoutTools } from './tools/logout.js';
import { registerStatusTools } from './tools/status.js';
import { registerActionTools } from './tools/action.js';
import { registerAccountTool } from './tools/account.js';
import { registerInstancesTool } from './tools/instances.js';
import { registerInstanceTool } from './tools/instance.js';
import { registerFileListTool } from './tools/file-list.js';
import { registerFileReadTool } from './tools/file-read.js';
import { registerPropertiesTool } from './tools/properties.js';
import { registerOnecmdMenuTool } from './tools/onecmd-menu.js';
import { docsSearchTool } from './tools/docs-search.js';
import { docsReadTool } from './tools/docs-read.js';
import { registerSftpTools } from './tools/sftp.js';
import { registerTerminalTools } from './tools/terminal.js';
import { registerTasksTools } from './tools/tasks.js';
import { registerScheduleTools } from './tools/schedule.js';

/**
 * 注入的服务：simpfunCore 由内核发布，其余为工具执行所需（登录流/设置/凭据）；approval
 * 由权限 resolver 经 ctx.get() 按调用探测，缺失时受限处理；web 缝保持使用点探测不进 inject——任一成员缺失会让整行不激活。
 */
export const inject = [
  'simpfunCore',
  'tools',
  'userQuestions',
  'configEditor',
  'credentials',
  'authorization',
  'webServer',
];

/** 激活预设入口：在预设作用域内注册全部 17 个 simpfun_* 工具（config/deps 来自 simpfunCore 服务桥）。 */
export async function apply(ctx) {
  const core = ctx.simpfunCore;
  if (!core || !core.config || !core.deps) {
    throw new Error('[simpfun-agent/preset-tools] simpfunCore 服务桥缺失（内核未激活或被改动）');
  }
  const { config, deps, loginBridge } = core;

  // 登录/登出/状态（simpfun_login 复用内核登录页桥，与设置页共享同一 /simpfun/auth 路由）。
  registerLoginTools(ctx, config, deps, loginBridge);
  registerLogoutTools(ctx, config, deps);
  registerStatusTools(ctx, config, deps);

  // 变更操作注册表 + simpfun_action 审批门（async 注册：动态引入 dsh-tools）。
  await registerActionTools(ctx, config, deps);

  // 只读 API 工具 ×7（account/instances/instance/file_list/file_read/properties/onecmd_menu）。
  registerAccountTool(ctx, config, deps);
  registerInstancesTool(ctx, config, deps);
  registerInstanceTool(ctx, config, deps);
  registerFileListTool(ctx, config, deps);
  registerFileReadTool(ctx, config, deps);
  registerPropertiesTool(ctx, config, deps);
  registerOnecmdMenuTool(ctx, config, deps);

  // 文档检索工具（在线-only）：base/ttl 传 getter，每次 execute 读取 volatile 快照；
  // web 经 ctx.get('web') 使用点探测（web 缝缺失只降级 docs 工具）；空串回退 schema 默认，
  // 设置页保存空文本字段不得让检索失效。
  const readDocsOnlineBase = () => readVolatile(config.docsOnlineBase);
  const readDocsOnlineTtlMs = () => readVolatile(config.docsOnlineTtlMs);
  const readWeb = () => ctx.get('web');
  ctx.tools.register(docsSearchTool({
    docsOnlineBase: readDocsOnlineBase,
    docsOnlineTtlMs: readDocsOnlineTtlMs,
    readWeb,
  }));
  ctx.tools.register(docsReadTool({
    docsOnlineBase: readDocsOnlineBase,
    docsOnlineTtlMs: readDocsOnlineTtlMs,
    readWeb,
  }));

  // SFTP 网关（simpfun_sftp 三层门禁；in-process ssh2-sftp-client，无子进程）。
  // 传输并发池在预设作用域创建一次（默认上限 2），每次后台任务启动时由网关按
  // sftpMaxConcurrentTransfers volatile 快照调整上限；池不作为服务发布。
  const sftpTransferPool = createTransferPool(2);
  await registerSftpTools(ctx, config, { ...deps, sftpTransferPool });

  // 终端/任务队列/计划任务（simpfun_terminal exec 按 DSH 权限与实例授权处理；simpfun_tasks/simpfun_schedule 只读；
  // 变更走 simpfun_action 的 schedule_create/schedule_delete/cancel_task/reset_sftp_password）。
  await registerTerminalTools(ctx, config, deps);
  await registerTasksTools(ctx, config, deps);
  await registerScheduleTools(ctx, config, deps);
}
