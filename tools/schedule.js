/**
 * simpfun_schedule 工具 —— 计划任务（delaysend）只读列表。
 */
import { authGuidance, authState } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { renderApiFailure, throwApiFailure } from '../src/read-format.js';
import { runTool } from '../src/errors.js';
import { renderScheduleList } from '../src/tasks.js';

/** 执行一次 simpfun_schedule 调用（只读 list；返回中文字符串）。 */
export async function runSimpfunSchedule(ctx, deps, args, exec = {}, options = {}) {
  const state = await authState(ctx);
  if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);
  const api = deps && deps.api;
  if (!api) {
    if (options.throwFailures) throw new Error('插件内部错误：API 客户端未注入。');
    return '插件内部错误：API 客户端未注入。';
  }
  const instanceId = args && args.instanceId;
  if (typeof instanceId !== 'string' || instanceId.trim() === '') {
    return 'instanceId 不能为空：请提供目标实例 ID（serverid，字符串形式）。';
  }
  const result = await api.get('/api/ins/' + encodeURIComponent(instanceId) + '/delaysend', { signal: exec && exec.signal });
  const normalized = normalizeResult(result);
  if (!normalized.ok) return options.throwFailures ? throwApiFailure(normalized, state, exec.signal) : renderApiFailure(normalized, state);
  return renderScheduleList(normalized.data);
}

/** 注册 simpfun_schedule 工具。 */
export async function registerScheduleTools(ctx, config, deps) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools');
  ctx.tools.register(defineTool({
    name: 'simpfun_schedule',
    description:
      'List instance schedules (read-only) with plan IDs, commands or power actions (<POWER_ON>, <POWER_OFF>, <RESTART>), UTC times and repeat intervals in seconds. Changes use simpfun_action schedule_create (UTC+8) or schedule_delete under its approval policy.',
    parameters: {
      instanceId: { type: 'string', required: true, description: 'Instance ID (serverid) from simpfun_instances.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      return runTool(() => runSimpfunSchedule(ctx, deps, args, exec, { throwFailures: true }), { signal: exec?.signal });
    },
  }));
}
