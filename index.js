/**
 * dsh-simpfun-helper — Host 内核入口。
 * 组装依赖（API client + 凭据校验器）、声明配置 schema，发布 simpfunCore 服务桥，
 * 并承载设置页端点与登录流。simpfun_* 工具不在内核注册：预设入口 preset-tools.js
 * 在「简幻欢助手」Agent 预设作用域内注册全部工具（见 cordis.patch.yml 的 preset-tools 行），
 * 因此其它预设的会话看不到也无法调用这些工具。
 */
import { TRANSFER_DEFAULTS } from './src/transfer-settings.js';
import Schema from '@deepseek-ai/schemastery';
import { readVolatile } from './src/config.js';
import { DEFAULT_DOCS_ONLINE_INDEX_URL } from './src/docs-online.js';
import { createApiClient } from './src/api-client.js';
import { readApiTokenRecord } from './src/credentials.js';
import { createLoginWebBridge } from './src/login-web.js';
import { reportFailure } from './src/error-boundaries.js';
import { registerUiRoutes } from './src/ui-routes.js';
import { registerValidator } from './src/validator.js';
import { registerLogin } from './src/login-flow.js';
import { disposeSftpPools } from './src/sftp-gateway.js';

/**
 * 注入的 DSH 能力服务（内核职责所需；工具侧服务由预设入口声明）。
 * credentials/authorization：凭据读写与登录流；connection：设置页免 LLM 端点
 * （api/simpfun.* 精确路由，共享 /api 通道）；webServer：登录页路由与对外 URL；
 * configEditor：设置页清理与登出清空 autoApprovedOperations 的写回通道
 * （与预设入口同一宿主服务；缺失时 findConfigEntry 返回 undefined，清理静默降级）。
 */
export const inject = ['credentials', 'authorization', 'connection', 'webServer', 'configEditor'];

/** 配置 schema（默认值钉死）；字段均 .volatile()，设置页表单按此提供免 LLM 配置编辑。 */
export const Config = Schema.object({
  requestTimeoutMs: Schema.number().default(30000).volatile().description('API 请求超时（毫秒）'),
  checkIntervalMs: Schema.number().default(43200000).volatile().description('凭据周期校验间隔（毫秒，默认 12 小时）'),
  autoApprovedOperations: Schema.array(Schema.string()).default([]).volatile().description('受限模式下持久授权的变更/SFTP/终端操作 id（跨会话共享、可撤销；如 power、sftp:write、terminal:exec:12345；路径、命令和单次选择不入名单；DSH 会话审批策略决定能否询问，Full access 由 DSH 权限直通）'),
  sftpBatchMaxFiles: Schema.number().default(TRANSFER_DEFAULTS.sftpBatchMaxFiles).volatile().description('受限模式下 SFTP 单批文件数上限；Full access 不受插件额度限制'),
  sftpBatchMaxMB: Schema.number().default(TRANSFER_DEFAULTS.sftpBatchMaxMB).volatile().description('受限模式下 SFTP 单批总大小上限（MB）；Full access 不受插件额度限制'),
  sftpMaxConcurrentTransfers: Schema.number().default(TRANSFER_DEFAULTS.sftpMaxConcurrentTransfers).volatile().description('SFTP 并发连接上限（≥1，批量上传、下载和删除共享连接名额）'),
  sftpUploadWriteConcurrency: Schema.number().default(TRANSFER_DEFAULTS.sftpUploadWriteConcurrency).volatile().description('单个 SFTP 上传保持的并行 WRITE 请求数（默认 64；范围 1–256，影响单文件吞吐）'),
  sftpUploadChunkSizeBytes: Schema.number().default(TRANSFER_DEFAULTS.sftpUploadChunkSizeBytes).volatile().description('单个 SFTP 上传 WRITE 块大小（字节，默认 32768；范围 1024–1048576）'),
  sftpDownloadReadConcurrency: Schema.number().default(TRANSFER_DEFAULTS.sftpDownloadReadConcurrency).volatile().description('单个 SFTP 下载保持的并行 READ 请求数（默认 8；范围 1–32，影响单文件下载吞吐）'),
  sftpReadMaxKB: Schema.number().default(TRANSFER_DEFAULTS.sftpReadMaxKB).volatile().description('SFTP read 单次读回上限（KB，默认 128；范围 1–1024，超出提示改用 download；行数上限固定 1000）'),
  sftpWalkCap: Schema.number().default(TRANSFER_DEFAULTS.sftpWalkCap).volatile().description('SFTP 目录上传/下载展开的目录树条目上限（默认 100000；范围 1–1000000，超限在审批前拒绝并提示缩小目录范围）'),
  localFileRoots: Schema.array(Schema.string()).default([]).volatile().description('受限模式下 SFTP 上传/下载允许的本地根目录（空=内置工作区/桌面/下载；Full access 不受插件目录限制；路径经 realpath 解析）'),
  docsOnlineBase: Schema.string().default(DEFAULT_DOCS_ONLINE_INDEX_URL).volatile().description('在线维基索引文档的完整 HTTPS URL（配置是什么就取什么，不自动改写；单页取其所在目录 llms.mdx；须 HTTPS、不含凭据）'),
});

/** 激活内核：组装依赖、挂载 Host 职责并发布 simpfunCore 服务桥。 */
export function apply(ctx, config) {
  const deps = { api: null, validator: null };

  deps.api = createApiClient({
    baseUrl: 'https://api.simpfun.cn',
    // volatile 合规：传 getter，客户端每次请求开始读取 requestTimeoutMs 快照。
    timeoutMs: () => readVolatile(config.requestTimeoutMs),
    getToken: async () => (await readApiTokenRecord(ctx))?.payload?.token,
    onAuthFailure: (result) => deps.validator?.handleAuthFailure(result),
  });

  // 凭据自动校验器（四触发点+定时；dispose 由模块内 ctx.effect 兜底清理）。
  registerValidator(ctx, config, deps);

  // 授权流 + 登录页桥（单实例：侧栏账号卡的登录/登出与登录页共用同一 flow，避免重复注册 /simpfun/auth）。
  registerLogin(ctx, config, deps);
  const loginBridge = createLoginWebBridge(ctx);

  // 设置页 tab 的 Host 侧端点（connection.fetch 精确路由 /api/simpfun.*；登录/登出与工具走同一 flow）。
  // 防御：端点注册失败（如宿主 connection 通道形态变化）不拖垮内核——预设工具照常在线。
  try {
    registerUiRoutes(ctx, config, deps, loginBridge);
  } catch (error) {
    reportFailure(error, { operation: 'ui-routes-register', domain: 'ui' });
  }

  /**
   * 服务桥 simpfunCore：预设入口（preset-tools.js）经它读取 volatile 配置与共享依赖，
   * 在预设作用域内注册全部 simpfun_* 工具。只读借用（冻结），随内核 fiber 卸载自动撤销。
   */
  ctx.provide('simpfunCore', Object.freeze({ config, deps, loginBridge }));

  // SFTP 传输/连接池随内核 fiber 生命周期释放（幂等；预设工具执行时按需重建）。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => disposeSftpPools(), 'simpfunAgent.sftp-pools');
  }
}
