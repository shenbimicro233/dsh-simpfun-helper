/**
 * simpfun_terminal 工具 —— 实例终端（WebSocket 控制台）。
 *
 * 操作：
 * - info：取终端连接信息（socket 地址；token 不展示）——只读免审批；
 * - logs：连接并拉取历史输出（send logs）——只读免审批；
 * - exec：连接并执行一条命令；按 DSH 当前会话权限决定是否需要本次确认。
 */
import { runTerminalOutcome } from '../src/terminal.js';
import { createFailure, runTool, toToolError } from '../src/errors.js';
import { maskSecrets } from '../src/safe-text.js';
import { authGuidance, authState } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { renderApiFailure } from '../src/read-format.js';
import { assertInstanceId, sanitizeApprovalText } from '../src/validate.js';
import { resolveSimpfunPermissions, permissionSourceText } from '../src/permissions.js';
import { readVolatile } from '../src/config.js';
import { persistOperationGrant } from '../src/permission-preferences.js';
import { fetchAllInstanceIds, pruneInstanceGrants } from '../src/grant-maintenance.js';
import { probeJobs, startTerminalBackgroundJob } from '../src/sftp-jobs.js';

/** 审批问题稳定 id。 */
const TERMINAL_APPROVAL_ID = 'simpfun-terminal-approval';
const APPROVE_LABEL = '允许';
const REJECT_LABEL = '拒绝';
const ALWAYS_LABEL = '总是允许';

/** 命令长度上限（控制台单行命令，防滥用）。 */
const COMMAND_MAX = 200;

/** 审批问题文案。 */
function terminalQuestion(instanceId, command) {
  return `将在实例 ${instanceId} 的终端执行命令：${sanitizeApprovalText(maskSecrets(command), COMMAND_MAX)}`;
}

/** 审批详情文案（三选项及实例级持久授权语义）。 */
function terminalDetail(instanceId, command) {
  const shownCommand = sanitizeApprovalText(maskSecrets(command), COMMAND_MAX);
  return '即将通过 WebSocket 终端通道向实例发送一条命令并收集其输出。命令对服务器的影响等同在控制台手敲，可能改变服务器状态。'
    + `实例 ${instanceId}，命令：${shownCommand}。允许：仅本次执行；总是允许：本次执行，并对实例 ${instanceId} 今后所有终端命令免审批。该授权会对共享此插件配置的会话生效，可在简幻欢设置的免审批操作列表中删除 terminal:exec:${instanceId} 撤销；命令文本不会写入授权名单。拒绝：取消，不建立任何连接。本确认属于插件的持久授权层；DSH 会话审批策略决定本次能否询问。`;
}

/** 发起终端 exec 审批；不在此吞异常——通道异常由调用方与「用户拒绝」分开呈现。 */
async function askTerminalApproval(ctx, instanceId, command, agent, signal) {
  const answer = await ctx.userQuestions.ask({
    agent,
    questions: [{
      id: TERMINAL_APPROVAL_ID,
      question: terminalQuestion(instanceId, command),
      detail: terminalDetail(instanceId, command),
      options: [
        { label: REJECT_LABEL, description: '取消本次操作，不建立任何连接' },
        { label: APPROVE_LABEL, description: '仅允许本次执行' },
        { label: ALWAYS_LABEL, description: `允许本次及今后对实例 ${instanceId} 的所有终端命令免审批` },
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
  const item = Array.isArray(answer && answer.answers)
    ? answer.answers.find((entry) => entry && entry.id === TERMINAL_APPROVAL_ID)
    : undefined;
  const selected = Array.isArray(item && item.selected) ? item.selected : [];
  if (selected.length === 0) return 'empty';
  if (selected.length !== 1) return 'invalid';
  if (selected[0] === REJECT_LABEL) return 'deny';
  if (selected[0] === ALWAYS_LABEL) return 'always';
  if (selected[0] === APPROVE_LABEL) return 'allow';
  return 'invalid';
}

/** exec 入参校验（返回中文错误或 null）。 */
function validateExec(args) {
  const command = args && args.command;
  if (typeof command !== 'string' || command.trim() === '') {
    return 'exec 操作缺少参数 command（要在终端执行的一条命令）。';
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(command)) {
    return 'command 不能包含换行或控制字符。';
  }
  if (command.length > COMMAND_MAX) {
    return `command 长度不能超过 ${COMMAND_MAX} 个字符（当前 ${command.length} 个）。`;
  }
  return null;
}

/** 后台任务 label：单行描述操作（命令脱敏截断，不含 token）。 */
function buildTerminalLabel(callArgs, mode) {
  if (mode === 'exec') return `exec ${sanitizeApprovalText(maskSecrets(String(callArgs.command ?? '')), 60)}（实例 ${callArgs.instanceId}）`;
  if (mode === 'logs') return `logs（实例 ${callArgs.instanceId}）`;
  return `info（实例 ${callArgs.instanceId}）`;
}

/** 执行终端工作并保留结果事实，最后生成展示文本。 */
async function executeTerminalWork(deps, callArgs, mode, state, { signal, persistNote, permissionNote }) {
  let outcome;
  try {
    outcome = await runTerminalOutcome(deps, callArgs, mode, { signal });
  } catch {
    const text = '终端操作异常：调用未完成，敏感错误详情已隐藏。';
    outcome = { ok: false, text, aborted: signal?.aborted === true, failure: createFailure({
      code: 'SIMPFUN_TERMINAL_FAILED', domain: 'terminal', message: text, aborted: signal?.aborted === true,
    }) };
  }
  const text = outcome.apiFailure ? renderApiFailure(normalizeResult(outcome.apiFailure), state) : outcome.text;
  return { ...outcome, text: [text, persistNote, permissionNote].filter(Boolean).join('\n') };
}

/**
 * 失败路径兜底：仅在终端执行失败后，成功拉到完整实例列表且目标实例不在其中时，
 * 清理其免审批授权并在结果文本附注；成功/列表失败/实例仍存在一律原样返回。
 * 全程 try-catch：绝不改变主结果的成败语义与文本主体（除附注行）。
 */
async function applyPruneFallback(ctx, config, deps, instanceId, outcome) {
  if (outcome.ok) return outcome;
  try {
    const all = await fetchAllInstanceIds(deps);
    if (!all.ok || all.ids.includes(instanceId)) return outcome;
    const pruned = await pruneInstanceGrants(ctx, config, all.ids);
    if (!pruned.includes(instanceId)) return outcome;
    return { ...outcome, text: outcome.text + `\n已自动移除实例 ${instanceId} 的免审批授权（实例不存在）。` };
  } catch {
    return outcome;
  }
}

/** 执行一次 simpfun_terminal 调用：校验 → 登录态预检 → 按当前会话策略分支（审批先行）→ 后台或同步执行。 */
export async function runSimpfunTerminal(ctx, deps, args, exec = {}, config = {}, options = {}) {
  const mode = args && args.operation;
  if (mode !== 'info' && mode !== 'logs' && mode !== 'exec') {
    return `不支持的操作类型 ${JSON.stringify(args && args.operation) ?? 'undefined'}；可用操作：info / logs / exec。`;
  }
  let callArgs = args;
  const instanceId = assertInstanceId(args && args.instanceId);
  if (!instanceId) {
    return 'instanceId 非法：实例 ID（serverid）只能是 1–16 位数字，可先用 simpfun_instances 查看。';
  }
  callArgs = { ...args, instanceId };
  if (mode === 'exec') {
    const validateError = validateExec(args);
    if (validateError) return `参数校验未通过：${validateError}`;
  }

  const state = await authState(ctx);
  if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);

  if (mode === 'exec' && exec?.signal?.aborted) {
    return '操作已取消：未建立终端连接，未发送任何命令。';
  }

  let permissionNote = '';
  let persistNote = '';
  if (mode === 'exec') {
    const permissions = resolveSimpfunPermissions(ctx, exec);
    let autoAllowed = false;
    if (!permissions.fullAccess) {
      let configured;
      try {
        configured = readVolatile((config && config.autoApprovedOperations)
          ?? (exec && exec.config && exec.config.autoApprovedOperations));
      } catch {
        return '终端免审批配置当前不可读；终端 exec 未执行。';
      }
      if (configured !== undefined && !Array.isArray(configured)) {
        return '终端免审批配置格式无效；终端 exec 未执行。';
      }
      const grant = `terminal:exec:${callArgs.instanceId}`;
      autoAllowed = Array.isArray(configured) && configured.includes(grant);
      if (!autoAllowed) {
        if (permissions.approvalPolicy === 'never') {
          return '当前 DSH 会话审批策略为 never，且没有适用的终端授权；终端 exec 未执行。';
        }
        if (permissions.approvalPolicy !== 'ask') {
          return '无法确认当前 DSH 会话审批策略；终端 exec 未执行。';
        }
        let decision;
        try {
          decision = await askTerminalApproval(ctx, callArgs.instanceId, callArgs.command, exec && exec.agent, exec && exec.signal);
        } catch {
          return '需要你在会话中确认该操作，当前没有活动的确认通道；操作未执行。';
        }
        if (decision === 'deny') return '操作已取消：用户拒绝，未建立终端连接，未发送任何命令。';
        if (decision === 'empty') return '操作已取消：确认未选择任何选项，未建立终端连接，未发送任何命令。';
        if (decision === 'invalid') return '操作已取消：确认回执无效，未建立终端连接，未发送任何命令。';
        if (exec?.signal?.aborted) return '操作已取消：未建立终端连接，未发送任何命令。';
        if (decision === 'always') {
          persistNote = await persistOperationGrant(ctx, grant);
        }
        permissionNote = `权限来源：本次用户确认（${permissionSourceText(permissions)}）`;
      } else {
        permissionNote = `权限来源：插件终端实例授权（${grant}）`;
      }
    } else {
      permissionNote = `权限来源：${permissionSourceText(permissions)}`;
    }
  }

  const work = async (signal) => {
    const outcome = await executeTerminalWork(deps, callArgs, mode, state, { signal, persistNote, permissionNote });
    return applyPruneFallback(ctx, config, deps, callArgs.instanceId, outcome);
  };

  const wantBackground = !args || args.background !== false;
  let degradeNote = '';
  if (wantBackground) {
    const jobs = probeJobs(ctx);
    if (!jobs) {
      degradeNote = '后台任务服务不可用，已同步执行。\n';
    } else if (!(exec && exec.agent)) {
      degradeNote = '后台任务不可用：当前调用没有归属会话，已同步执行。\n';
    } else {
      const started = startTerminalBackgroundJob(jobs, {
        label: buildTerminalLabel(callArgs, mode),
        execute: ({ signal }) => work(signal),
      }, exec);
      if (started.ok) {
        return `终端操作已转入后台：任务 ${started.jobId}（可用 job_output 读取、job_list 查看、job_kill 取消；完成时自动通知）。`;
      }
      degradeNote = '后台任务服务不可用，已同步执行。\n';
    }
  }
  const outcome = await work(exec && exec.signal);
  const text = degradeNote + outcome.text;
  if (!outcome.ok && options.throwFailures) {
    const error = toToolError(text, { limit: 8192 });
    if (outcome.aborted && !outcome.unknown) error.name = 'AbortError';
    throw error;
  }
  return text;
}

/** 注册 simpfun_terminal 工具。 */
export async function registerTerminalTools(ctx, config, deps) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools');
  ctx.tools.register(defineTool({
    name: 'simpfun_terminal',
    description: [
      'Access the running server console over WebSocket. Check game_info with simpfun_instance. Use game commands such as Minecraft say. The console does not run shell commands like echo.',
      'exec can change server state. Ordinary Full access runs directly. Otherwise DSH ask permits denial, one-time approval or a persistent grant. The never policy cannot prompt. Required approval precedes jobs and connections. Denial or unavailable approval prevents connection.',
      'A persistent terminal:exec:<instanceId> grant covers ALL commands on that instance across sessions sharing settings. It stores no command text. Remove it in Settings to revoke.',
      'Background jobs return an ID and notify on completion. Use job_output, job_list or job_kill to inspect output, list jobs or cancel.',
    ].join('\n'),
    parameters: {
      operation: {
        type: 'string',
        required: true,
        enum: ['info', 'logs', 'exec'],
        description: 'info shows the address without the token, logs fetches history, exec sends one console command.',
      },
      instanceId: { type: 'string', required: true, description: 'Instance ID (serverid) from simpfun_instances, 1-16 digits.' },
      command: { type: 'string', description: `Required for exec. One nonblank command, up to ${COMMAND_MAX} characters without control characters.` },
      waitMs: { type: 'number', description: 'Output quiet window for exec and logs in milliseconds (800-8000, default 800).' },
      background: { type: 'boolean', description: 'Run as a DSH job by default. Set false to wait for text output. Falls back to synchronous execution if jobs are unavailable.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return runTool(() => runSimpfunTerminal(ctx, deps, args, exec, config, { throwFailures: true }), { limit: 8192 });
    },
  }));
}
