/**
 * simpfun_terminal 工具 —— 实例终端（WebSocket 控制台）。
 *
 * 操作：
 * - info：取终端连接信息（socket 地址；token 不展示）——只读免审批；
 * - logs：连接并拉取历史输出（send logs）——只读免审批；
 * - exec：连接并执行一条命令——**逐次审批，永不免审批**（任意服务器命令属最高风险，
 *   不提供"总是允许"，不进 autoApprovedOperations；拒绝则不建立任何连接）。
 */
import { authGuidance, authState } from '../src/auth-state.js';
import { normalizeResult } from '../src/normalize.js';
import { renderApiFailure } from '../src/read-format.js';
import { runTerminal } from '../src/terminal.js';

/** 审批问题稳定 id。 */
const TERMINAL_APPROVAL_ID = 'simpfun-terminal-approval';
const APPROVE_LABEL = '允许';
const REJECT_LABEL = '拒绝';

/** 命令长度上限（控制台单行命令，防滥用）。 */
const COMMAND_MAX = 200;

/** 审批问题文案。 */
function terminalQuestion(instanceId, command) {
  return `将在实例 ${instanceId} 的终端执行命令：${command}`;
}

/** 审批详情文案（逐次确认，无"总是允许"）。 */
function terminalDetail(instanceId, command) {
  return '即将通过 WebSocket 终端通道向实例发送一条命令并收集其输出。命令对服务器的影响等同在控制台手敲，可能改变服务器状态。'
    + `实例 ${instanceId}，命令：${command}。允许：本次执行；拒绝：取消，不建立任何连接。该操作没有免审批选项。`;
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
        { label: APPROVE_LABEL, description: '允许本次执行' },
      ],
      intent: {
        kind: 'approval',
        approve: APPROVE_LABEL,
        reject: REJECT_LABEL,
        subject: { name: '简幻欢助手' },
      },
    }],
    ...(signal ? { signal } : {}),
  });
  const item = Array.isArray(answer && answer.answers)
    ? answer.answers.find((entry) => entry && entry.id === TERMINAL_APPROVAL_ID)
    : undefined;
  const selected = Array.isArray(item && item.selected) ? item.selected : [];
  return selected.includes(APPROVE_LABEL);
}

/** exec 入参校验（返回中文错误或 null）。 */
function validateExec(args) {
  const command = args && args.command;
  if (typeof command !== 'string' || command.trim() === '') {
    return 'exec 操作缺少参数 command（要在终端执行的一条命令）。';
  }
  if (command.length > COMMAND_MAX) {
    return `command 长度不能超过 ${COMMAND_MAX} 个字符（当前 ${command.length} 个）。`;
  }
  return null;
}

/** 执行一次 simpfun_terminal 调用：登录态预检 → 操作分派 →（exec）逐次审批 → 会话/渲染。 */
export async function runSimpfunTerminal(ctx, deps, args, exec = {}) {
  const state = await authState(ctx);
  if (state.state === 'absent' || state.state === 'invalid') return authGuidance(state);
  const mode = args && args.operation;
  if (mode !== 'info' && mode !== 'logs' && mode !== 'exec') {
    return `不支持的操作类型 ${JSON.stringify(args && args.operation) ?? 'undefined'}；可用操作：info / logs / exec。`;
  }
  if (mode === 'exec') {
    const validateError = validateExec(args);
    if (validateError) return `参数校验未通过：${validateError}`;
    // instanceId 前置校验：缺实例 ID 时在审批之前拦截，不产生无意义审批。
    if (typeof args.instanceId !== 'string' || args.instanceId.trim() === '') {
      return 'instanceId 不能为空：请提供目标实例 ID（serverid，字符串形式）。';
    }
    let allowed;
    try {
      allowed = await askTerminalApproval(ctx, args.instanceId, args.command, exec && exec.agent, exec && exec.signal);
    } catch {
      // 通道异常 ≠ 用户拒绝：审批卡可能根本未送达界面（如无存活 agent 路由）。
      // 如实告知未执行原因，绝不建立连接、绝不发送命令。
      return '需要你在会话中确认该操作，当前没有活动的确认通道；操作未执行。';
    }
    if (!allowed) return '操作已取消：未建立终端连接，未发送任何命令。';
  }
  const outcome = await runTerminal(deps, args, mode, { signal: exec && exec.signal });
  if (outcome && typeof outcome === 'object' && outcome.__failure) {
    return renderApiFailure(normalizeResult(outcome.__failure), state);
  }
  return outcome;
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
      + 'exec 属任意命令执行，每次都会弹出确认框且没有免审批选项，用户拒绝则不建立任何连接。'
      + 'waitMs（exec/logs 可选，800–8000）为收输出的静默窗口毫秒数。instanceId 为实例 ID（serverid）字符串。',
    parameters: {
      operation: {
        type: 'string',
        required: true,
        enum: ['info', 'logs', 'exec'],
        description: 'info=查看连接信息；logs=拉取历史输出；exec=执行一条命令（逐次确认）',
      },
      instanceId: { type: 'string', required: true, description: '目标实例 ID（serverid，字符串形式）' },
      command: { type: 'string', description: 'exec 必填：要在终端执行的一条命令（≤200 字符）' },
      waitMs: { type: 'number', description: 'exec/logs 可选：收集输出的静默窗口毫秒数（默认 2500，上限 8000）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return runSimpfunTerminal(ctx, deps, args, exec);
    },
  }));
}
