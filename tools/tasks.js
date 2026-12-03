/**
 * simpfun_tasks 工具 —— 任务队列只读查询。
 */
import { authGuidance, authState } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { renderApiFailure } from '../src/read-format.js';
import { renderScheduleList, renderTaskList, renderTotalQueue } from '../src/tasks.js';

/** 执行一次 simpfun_tasks 调用（只读；返回中文字符串）。 */
export async function runSimpfunTasks(ctx, deps, args, exec = {}) {
  const state = await authState(ctx);
  if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);
  const api = deps && deps.api;
  if (!api) return '插件内部错误：API 客户端未注入。';
  const mode = args && args.operation;
  if (mode !== 'list' && mode !== 'queue') {
    return `不支持的操作类型 ${JSON.stringify(args && args.operation) ?? 'undefined'}；可用操作：list / queue。`;
  }
  let result;
  if (mode === 'queue') {
    result = await api.get('/api/ins/1/tasks', { query: { auth: false }, signal: exec && exec.signal });
  } else {
    const instanceId = args && args.instanceId;
    if (typeof instanceId !== 'string' || instanceId.trim() === '') {
      return 'instanceId 不能为空：list 操作需要目标实例 ID（serverid，字符串形式）；平台总体队列请用 operation=queue。';
    }
    result = await api.get('/api/ins/' + encodeURIComponent(instanceId) + '/tasks', { signal: exec && exec.signal });
  }
  const normalized = normalizeResult(result);
  if (!normalized.ok) return renderApiFailure(normalized, state);
  return mode === 'queue' ? renderTotalQueue(normalized.data) : renderTaskList(normalized.data);
}

/** 注册 simpfun_tasks 工具。 */
export async function registerTasksTools(ctx, config, deps) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools');
  ctx.tools.register(defineTool({
    name: 'simpfun_tasks',
    description:
      '查看任务队列（只读）：operation=list 为实例任务列表（任务编号、状态：-2 正在执行/-1 等待执行/0 已完成/1 出错、'
      + '实例队列计数）；operation=queue 为平台总体队列计数（契约不区分实例）。取消任务请用 simpfun_action 的 cancel_task。',
    parameters: {
      operation: {
        type: 'string',
        required: true,
        enum: ['list', 'queue'],
        description: 'list=实例任务列表；queue=平台总体队列',
      },
      instanceId: { type: 'string', description: 'list 必填：实例 ID（serverid，字符串形式）；queue 可不填' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      return runSimpfunTasks(ctx, deps, args, exec);
    },
  }));
}
