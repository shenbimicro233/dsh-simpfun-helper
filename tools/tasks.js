/**
 * simpfun_tasks 工具 —— 任务队列只读查询。
 */
import { authGuidance, authState } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { renderApiFailure, throwApiFailure } from '../src/read-format.js';
import { runTool } from '../src/errors.js';
import { renderScheduleList, renderTaskList, renderTotalQueue } from '../src/tasks.js';

/** 执行一次 simpfun_tasks 调用（只读；返回中文字符串）。 */
export async function runSimpfunTasks(ctx, deps, args, exec = {}, options = {}) {
  const state = await authState(ctx);
  if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);
  const api = deps && deps.api;
  if (!api) {
    if (options.throwFailures) throw new Error('插件内部错误：API 客户端未注入。');
    return '插件内部错误：API 客户端未注入。';
  }
  const mode = args && args.operation;
  if (mode !== 'list' && mode !== 'queue') {
    return `不支持的操作类型 ${JSON.stringify(args && args.operation) ?? 'undefined'}；可用操作：list / queue。`;
  }
  let result;
  if (mode === 'queue') {
    // 总体队列端点：路径字面含 1 是文档约定（非假实例 ID），该端点 security:[] 免鉴权，
    // 响应为扁平七字段 {code, running, waiting, num_first_waiting, running_pro, waiting_pro, num_first_waiting_pro}。
    // 文档依据：知识库 pages/api-500274350.md（api-500274350）。
    result = await api.get('/api/ins/1/tasks', { query: { auth: false }, signal: exec && exec.signal });
  } else {
    const instanceId = args && args.instanceId;
    if (typeof instanceId !== 'string' || instanceId.trim() === '') {
      return 'instanceId 不能为空：list 操作需要目标实例 ID（serverid，字符串形式）；平台总体队列请用 operation=queue。';
    }
    result = await api.get('/api/ins/' + encodeURIComponent(instanceId) + '/tasks', { signal: exec && exec.signal });
  }
  const normalized = normalizeResult(result);
  if (!normalized.ok) return options.throwFailures ? throwApiFailure(normalized, state, exec.signal) : renderApiFailure(normalized, state);
  return mode === 'queue' ? renderTotalQueue(normalized.data) : renderTaskList(normalized.data);
}

/** 注册 simpfun_tasks 工具。 */
export async function registerTasksTools(ctx, config, deps) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools');
  ctx.tools.register(defineTool({
    name: 'simpfun_tasks',
    description:
      'Read SimpFun queue counts and instance task IDs with status codes (-2 running, -1 waiting, 0 complete, 1 failed). Use simpfun_action cancel_task to cancel a task.',
    parameters: {
      operation: {
        type: 'string',
        required: true,
        enum: ['list', 'queue'],
        description: 'list returns instance tasks and counts. queue returns platform-wide counts only.',
      },
      instanceId: { type: 'string', description: 'Instance ID (serverid) required for list. Omit for queue.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      return runTool(() => runSimpfunTasks(ctx, deps, args, exec, { throwFailures: true }), { signal: exec?.signal });
    },
  }));
}
