/**
 * simpfun_terminal 工具 —— 实例终端（WebSocket 控制台）。
 *
 * 操作：
 * - info：取终端连接信息（socket 地址；token 不展示）——只读免审批；
 * - logs：连接并拉取历史输出（send logs）——只读免审批；
 * - exec：连接并执行一条命令；按 DSH 当前会话权限决定是否需要本次确认。
 */
import { runTerminal } from '../src/terminal.js';
import { authGuidance, authState } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { renderApiFailure } from '../src/read-format.js';
import { assertInstanceId, sanitizeApprovalText } from '../src/validate.js';
import { resolveSimpfunPermissions, permissionSourceText } from '../src/permissions.js';
import { readVolatile } from '../src/config.js';
import { persistOperationGrant } from '../src/permission-preferences.js';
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
  return `将在实例 ${instanceId} 的终端执行命令：${sanitizeApprovalText(command, COMMAND_MAX)}`;
}

/** 审批详情文案（三选项及实例级持久授权语义）。 */
function terminalDetail(instanceId, command) {
  const shownCommand = sanitizeApprovalText(command, COMMAND_MAX);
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
  if (mode === 'exec') return `exec ${sanitizeApprovalText(String(callArgs.command ?? ''), 60)}（实例 ${callArgs.instanceId}）`;
  if (mode === 'logs') return `logs（实例 ${callArgs.instanceId}）`;
  return `info（实例 ${callArgs.instanceId}）`;
}

/** 终端执行段（同步与后台共用）：连接并收集输出；__failure 经 renderApiFailure 渲染。 */
async function executeTerminalWork(deps, callArgs, mode, state, { signal, persistNote, permissionNote }) {
  let outcome;
  try {
    outcome = await runTerminal(deps, callArgs, mode, { signal });
  } catch {
    return ['终端操作异常：调用未完成，敏感错误详情已隐藏。', persistNote, permissionNote].filter(Boolean).join('\n');
  }
  const text = outcome && typeof outcome === 'object' && outcome.__failure
    ? renderApiFailure(normalizeResult(outcome.__failure), state)
    : outcome;
  return [text, persistNote, permissionNote].filter(Boolean).join('\n');
}

/** 执行一次 simpfun_terminal 调用：校验 → 登录态预检 → 按当前会话策略分支（审批先行）→ 后台或同步执行。 */
export async function runSimpfunTerminal(ctx, deps, args, exec = {}, config = {}) {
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

  const work = (signal) => executeTerminalWork(deps, callArgs, mode, state, { signal, persistNote, permissionNote });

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
        execute: async ({ signal }) => {
          const text = await work(signal);
          return { ok: true, text };
        },
      }, exec);
      if (started.ok) {
        return `终端操作已转入后台：任务 ${started.jobId}（可用 job_output 读取、job_list 查看、job_kill 取消；完成时自动通知）。`;
      }
      degradeNote = '后台任务服务不可用，已同步执行。\n';
    }
  }
  return degradeNote + await work(exec && exec.signal);
}

/** 注册 simpfun_terminal 工具。 */
export async function registerTerminalTools(ctx, config, deps) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools');
  ctx.tools.register(defineTool({
    name: 'simpfun_terminal',
    description:
      '实例终端（WebSocket 控制台）通道：operation=info 查看终端连接地址（token 不展示）；'
      + 'operation=logs 拉取终端历史输出；operation=exec 向实例正在运行的服务器程序控制台发送一条命令'
      + '（该控制台不是 shell：游戏内动作用游戏命令，如 Minecraft 广播用 say；shell 命令如 echo 对游戏无效）。'
      + '发命令前宜先经 simpfun_instance 确认实例运行的游戏（game_info），并用 simpfun_onecmd_menu 查看该实例可用的一键命令。'
      + '所有操作默认转入 DSH 后台任务执行：工具调用立即返回任务 id，完成时自动通知；可用 job_output 读取、job_list 查看、job_kill 取消。传 background:false 改为同步执行并直接返回结果文本。'
      + 'exec 属任意命令执行：普通 Full access 会话直接执行；其他模式按 DSH 当前审批策略处理，never 不会弹出确认框。受限 ask 提供拒绝/允许/总是允许，其中总是允许只对当前实例的全部终端命令生效，授权键为 terminal:exec:<instanceId>，共享配置的会话均可见，可在设置页删除撤销；命令文本不写入名单。用户拒绝或确认通道不可用时不建立连接。'
      + '受限会话的审批卡仍在工具调用内先行完成，确认后才创建后台任务。'
      + 'waitMs（exec/logs 可选，800–8000）为收输出的静默窗口毫秒数。instanceId 为 1–16 位数字形式的实例 ID（serverid）。',
    parameters: {
      operation: {
        type: 'string',
        required: true,
        enum: ['info', 'logs', 'exec'],
        description: 'info=查看连接信息；logs=拉取历史输出；exec=按当前 DSH 会话权限执行一条命令',
      },
      instanceId: { type: 'string', required: true, description: '目标实例 ID（serverid，1–16 位数字字符串）' },
      command: { type: 'string', description: 'exec 必填：要在终端执行的一条命令（≤200 字符）' },
      waitMs: { type: 'number', description: 'exec/logs 可选：收集输出的静默窗口毫秒数（默认 2500，上限 8000）' },
      background: { type: 'boolean', description: '默认 true：转入 DSH 后台任务执行（立即返回任务 id，完成自动通知）；false：同步执行并直接返回结果文本' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return runSimpfunTerminal(ctx, deps, args, exec, config);
    },
  }));
}
