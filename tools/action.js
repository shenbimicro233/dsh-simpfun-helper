/**
 * simpfun_action 工具——本插件唯一变更通道，带审批门。
 */
import { ACTION_OPERATION_IDS, ACTION_REGISTRY } from '../src/actions.js';
import { readVolatile } from '../src/config.js';
import { resolveSimpfunPermissions, permissionSourceText } from '../src/permissions.js';
import { persistOperationGrant } from '../src/permission-preferences.js';
import { maskSecrets } from '../src/api-client.js';
import { authGuidance, authState } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { assertInstanceId, sanitizeApprovalText } from '../src/validate.js';

/** 审批问题稳定 id（答案回执按它定位）。 */
const APPROVAL_QUESTION_ID = 'simpfun-action-approval';

/** approval 三选项标签（须与 options 一一对应，见 dsh-user-questions 校验）。 */
const APPROVE_LABEL = '允许';
const REJECT_LABEL = '拒绝';
const ALWAYS_LABEL = '总是允许';

/** 服务端成功但无 msg 时的兜底文案（有 msg 一律透传，绝不本地拼接断言）。 */
const FALLBACK_SUCCESS = {
  power: '电源操作已完成',
  traffic_mode: '流量模式设置已完成',
  set_main_port: '主端口设置已完成',
  rename_instance: '改名成功',
  backup_create: '备份创建请求已提交',
  schedule_create: '计划任务创建请求已提交',
  schedule_delete: '计划任务删除请求已提交',
  cancel_task: '任务取消请求已提交',
  reset_sftp_password: 'SFTP 密码已重置（新密码已生效）',
};

/** 审批正文附加的关键参数串，形如 `action=stop`；键与值均经 sanitizeApprovalText 清洗。 */
function formatKeyParams(params) {
  const entries = Object.entries(params ?? {});
  if (entries.length === 0) return '无额外参数';
  return entries
    .map(([key, value]) => `${sanitizeApprovalText(key, 60)}=${sanitizeApprovalText(typeof value === 'string' ? value : String(value), 100)}`)
    .join('，');
}

/** 发起审批提问并归一化用户决定（拒绝/空选/自定义输入一律视为 deny）。 */
async function askApproval(ctx, spec, operation, instanceId, params, agent, signal) {
  // 展示用实例 id 限长（审批正文不接纳无限长注入面）。
  const shownId = sanitizeApprovalText(String(instanceId ?? ''), 32);
  const question = sanitizeApprovalText(
    `${spec.summarize(instanceId, params)}（${formatKeyParams(params)}）`,
    600,
  );
  const detail = `即将调用简幻欢 API 执行变更操作 ${operation}（${spec.label}），实例 ${shownId}。允许：仅本次执行；总是允许：本次执行且该操作今后免审批；拒绝：取消，不发送任何请求。本确认属于插件的持久授权层；DSH 会话审批策略决定本次能否询问。`;
  const answer = await ctx.userQuestions.ask({
    agent,
    questions: [{
      id: APPROVAL_QUESTION_ID,
      question,
      detail,
      options: [
        { label: REJECT_LABEL, description: '取消本次操作，不发送任何请求' },
        { label: APPROVE_LABEL, description: '允许本次执行' },
        { label: ALWAYS_LABEL, description: '允许本次及今后同操作免审批' },
      ],
      intent: {
        kind: 'approval',
        approve: APPROVE_LABEL,
        reject: REJECT_LABEL,
        always: ALWAYS_LABEL,
        subject: { name: '简幻欢助手' },
      },
    }],
    ...(signal ? { signal } : {}),
  });
  const item = Array.isArray(answer?.answers)
    ? answer.answers.find((entry) => entry && entry.id === APPROVAL_QUESTION_ID)
    : undefined;
  const selected = Array.isArray(item?.selected) ? item.selected : [];
  if (selected.length !== 1) return 'deny';
  if (selected[0] === ALWAYS_LABEL) return 'always';
  if (selected[0] === APPROVE_LABEL) return 'allow';
  return 'deny';
}

/** 「总是允许」→ 把 operation 追加进 autoApprovedOperations（幂等去重）。 */
async function persistAutoApproval(ctx, operation) {
  return persistOperationGrant(ctx, operation);
}

/** 渲染失败结果：head + 按失败类型的补充行 + 免审批写入提示（如有）+ 审计行。 */
function renderFailure(operation, instanceId, result, persistNote, permissionNote) {
  const audit = `已执行操作：${operation}（实例 ${instanceId}）`;
  const head = `操作未成功：${result.msg || '服务端未给出说明'}`;
  const lines = [head];
  if (result.kind === 'auth-invalid') {
    lines.push('简幻欢凭据已失效，请重新执行 simpfun_login。');
  } else if (result.kind === 'auth-blocked') {
    lines.push('当前网络/运营商被简幻欢访问策略限制：请更换网络环境或按平台提示完成认证后重试。');
  } else if (result.kind === 'http' && result.status === 403 && typeof result.msg === 'string' && result.msg.includes('任务队列')) {
    lines.push('实例任务队列占用中：请稍后重试。');
  } else if (result.kind === 'network' || result.kind === 'timeout') {
    lines.push('未自动重试；是否重发由你决定。');
  }
  if (persistNote) lines.push(persistNote);
  if (permissionNote) lines.push(permissionNote);
  lines.push(audit);
  return lines.join('\n');
}

/** 执行一次 simpfun_action 调用：注册表定位+校验 → 登录态预检 → 审批门 → 请求 → 渲染。 */
export async function runSimpfunAction(ctx, config, deps, args, exec = {}) {
  const operation = args?.operation;
  const params = args?.params;
  const spec = Object.prototype.hasOwnProperty.call(ACTION_REGISTRY, operation) ? ACTION_REGISTRY[operation] : undefined;
  if (!spec) {
    return `不支持的操作类型 ${JSON.stringify(operation) ?? 'undefined'}；可用操作：${ACTION_OPERATION_IDS.join(' / ')}。`;
  }
  // 实例 id 白名单（纯数字 1–16 位，杜绝 ../ 进入 URL 拼接）。
  const instanceId = assertInstanceId(args?.instanceId);
  if (!instanceId) {
    return 'instanceId 非法：实例 ID（serverid）只能是 1–16 位数字，可先用 simpfun_instances 查看。';
  }
  const validateError = spec.validate(params);
  if (validateError) return `参数校验未通过：${validateError}`;

  // 登录态预检：仅 absent/invalid 短路（unknown/blocked 放行，由服务端裁决）。
  const state = await authState(ctx);
  if (state.state === 'absent' || state.state === 'invalid') {
    return authGuidance(state);
  }

  const permissions = resolveSimpfunPermissions(ctx, exec);
  let autoList = [];
  if (!permissions.fullAccess) {
    try {
      const configured = readVolatile(config?.autoApprovedOperations);
      autoList = Array.isArray(configured) ? configured : [];
    } catch {
      return '免审批配置当前不可读；操作未执行。';
    }
  }
  const autoAllowed = autoList.includes(operation);
  let persistNote = '';
  if (!permissions.fullAccess && !autoAllowed) {
    if (permissions.approvalPolicy === 'never') {
      return '当前 DSH 会话审批策略为 never，且没有适用的免审批授权；未发送任何请求。';
    }
    if (permissions.approvalPolicy !== 'ask') {
      return '无法确认当前 DSH 会话审批策略；操作未执行。';
    }
    let decision;
    try {
      decision = await askApproval(ctx, spec, operation, instanceId, params, exec?.agent, exec?.signal);
    } catch {
      return '需要你在会话中确认该操作，当前没有活动的确认通道；操作未执行。';
    }
    if (decision === 'deny') {
      return '操作已取消：未向简幻欢发送任何请求。';
    }
    if (exec?.signal?.aborted) {
      return '操作已取消：未向简幻欢发送任何请求。';
    }
    if (decision === 'always') {
      persistNote = await persistAutoApproval(ctx, operation);
    }
  }
  const permissionNote = `权限来源：${permissions.fullAccess
    ? permissionSourceText(permissions)
    : autoAllowed ? '插件免审批名单' : `本次用户确认（${permissionSourceText(permissions)}）`}`;

  // 执行（唯一变更通道；不自动重试）。仅真实发过请求的路径携带审计行。
  const audit = `已执行操作：${operation}（实例 ${instanceId}）`;
  if (exec?.signal?.aborted) {
    return '操作已取消：未向简幻欢发送任何请求。';
  }
  let raw;
  try {
    raw = await spec.request(deps, instanceId, params, exec?.signal);
  } catch (err) {
    let detail;
    try {
      detail = err && typeof err.message === 'string' ? err.message : String(err);
    } catch {
      detail = '未知请求异常';
    }
    detail = maskSecrets(detail).slice(0, 500);
    return `请求执行异常：${detail}\n${permissionNote}\n${audit}`;
  }
  const result = normalizeResult(raw);
  if (result.ok) {
    // 成功 msg 同样过脱敏（服务端文本一律不裸进模型上下文）。
    const rawServerMsg = result.data && typeof result.data.msg === 'string' ? maskSecrets(result.data.msg.trim()) : '';
    // 英文成功回显 'success' 映射为中文。
    const serverMsg = rawServerMsg === 'success' ? '创建成功' : rawServerMsg;
    const lines = [serverMsg || FALLBACK_SUCCESS[operation] || '操作已完成'];
    if (typeof spec.afterSuccess === 'function') {
      try {
        const note = await spec.afterSuccess(ctx, instanceId, params);
        if (note) lines.push(note);
      } catch {
        lines.push('（提示：操作后的本地清理步骤失败，不影响服务端操作结果。）');
      }
    }
    if (persistNote) lines.push(persistNote);
    lines.push(permissionNote);
    lines.push(audit);
    return lines.join('\n');
  }
  return renderFailure(operation, instanceId, result, persistNote, permissionNote);
}

/** simpfun_action 工具描述（模型可见，中文）。 */
const TOOL_DESCRIPTION = '对简幻欢实例执行变更类操作（先校验实例和参数，并检查登录状态；普通 Full access 会话按 DSH 权限直接执行，其余会话按有效审批策略和 autoApprovedOperations 处理，never 策略不会弹出插件确认框）。operation 与 params：'
  + 'power→{action:start|stop|restart|kill}；'
  + 'traffic_mode→{action:set_reset_cd|auto_reset|manual_reset|disable_more_traffic|enable_more_traffic, cd?:整数分钟（set_reset_cd 必填；注意单位是分钟——simpfun_instance 显示的 traffic.cd 是秒，勿混用）}；'
  + 'set_main_port→{portId:端口内部 ID 整数，可先用 simpfun_instance 查看 allocations 列表}；'
  + 'rename_instance→{name:1-64 字符}；backup_create→{tag:1-64 字符}；'
  + 'schedule_create→{command:命令原文或 <POWER_ON>/<POWER_OFF>/<RESTART>, time:北京时间 YYYY-MM-DD HH:mm, interval?:重复间隔秒数}；'
  + 'schedule_delete→{planId:计划 id 整数，可先用 simpfun_schedule 查看}；'
  + 'cancel_task→{taskId:任务编号整数，可先用 simpfun_tasks 查看}；'
  + 'reset_sftp_password→{}（无需参数；重置后插件的 SFTP 工具自动使用新密码，新密码不回显）。'
  + 'instanceId 为实例 ID（serverid）字符串。返回服务端 msg 原文与执行审计行；变更请求不自动重试。';

/** 注册 simpfun_action 工具。 */
export async function registerActionTools(ctx, config, deps) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools');
  ctx.tools.register(defineTool({
    name: 'simpfun_action',
    description: TOOL_DESCRIPTION,
    parameters: {
      operation: {
        type: 'string',
        required: true,
        enum: [...ACTION_OPERATION_IDS],
        description: '变更操作类型：power（开机/关机/重启/强制结束）、traffic_mode（流量模式切换）、set_main_port（设置主端口）、rename_instance（实例改名）、backup_create（创建备份）、schedule_create（创建计划任务）、schedule_delete（删除计划任务）、cancel_task（取消任务）、reset_sftp_password（重置 SFTP 密码）',
      },
      instanceId: { type: 'string', required: true, description: '目标实例 ID（serverid，1–16 位数字字符串）' },
      params: { type: 'object', additionalProperties: true, description: '按操作而定的参数对象，见工具描述；非法参数会得到中文校验错误' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return runSimpfunAction(ctx, config, deps, args, exec);
    },
  }));
}
