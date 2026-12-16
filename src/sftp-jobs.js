/**
 * SFTP/终端后台任务适配器：探测 ctx.jobs，组装 JobSpec，把执行体挂到 JobHooks
 * （cancel → AbortController），终态映射为 JobOutcome；服务缺失或 start 被拒返回降级标记。
 */

import { safeGet, safeText } from './safe-text.js';
import { TRANSFER_RESULT_LINE_LIMIT } from './sftp-transfer.js';
import { SFTP_OUTPUT_LIMIT } from './sftp-client.js';

/** JobSpec.outputLimitBytes（模型侧单次读取/通知上限）。 */
export const BACKGROUND_OUTPUT_LIMIT_BYTES = 8192;

/** job.append 的逐项行数上限。 */
export const BACKGROUND_APPEND_LINE_LIMIT = TRANSFER_RESULT_LINE_LIMIT;

/** job.append 单行文本上限。 */
export const BACKGROUND_APPEND_LINE_BYTES = SFTP_OUTPUT_LIMIT;

/** 探测 ctx.jobs 服务（使用点探测，不进 inject）；缺失/无 start/异常一律 null。 */
export function probeJobs(ctx) {
  try {
    const jobs = ctx && typeof ctx.get === 'function' ? ctx.get('jobs') : null;
    return jobs && typeof jobs.start === 'function' ? jobs : null;
  } catch {
    return null;
  }
}

/** 脱敏并截断到指定字符数（超出附省略号）。 */
function bounded(text, limit) {
  const value = safeText(text, { limit: limit + 1 });
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

/** job 句柄包装：观察接口失败会在执行体结束后进入任务失败终态。 */
function createJobBridge(job) {
  let lineCount = 0;
  let firstError;
  let failed = false;
  const pending = new Set();
  const observe = (callback, value) => {
    if (typeof callback !== 'function') return;
    try {
      let tracked;
      tracked = Promise.resolve(callback(value)).then(undefined, error => {
        if (!failed) firstError = error;
        failed = true;
      }).finally(() => pending.delete(tracked));
      pending.add(tracked);
    } catch (error) {
      if (!failed) firstError = error;
      failed = true;
    }
  };
  const updateProgress = (line) => {
    const callback = safeGet(job, 'updateProgress');
    if (typeof callback !== 'function') return;
    observe(callback.bind(job), bounded(line, BACKGROUND_OUTPUT_LIMIT_BYTES));
  };
  const append = (text) => {
    const callback = safeGet(job, 'append');
    if (typeof callback !== 'function') return;
    if (lineCount >= BACKGROUND_APPEND_LINE_LIMIT) return;
    lineCount += 1;
    observe(callback.bind(job), bounded(text, BACKGROUND_APPEND_LINE_BYTES));
  };
  async function settle() {
    while (pending.size) await Promise.all([...pending]);
    if (failed) throw firstError;
  }
  return { updateProgress, append, observe, settle, lineCount: () => lineCount };
}

/** killed 终态的 detail 文案（取消原因脱敏有界）。 */
function killedDetail(reason) {
  const clean = safeText(reason, { limit: 200 });
  return clean ? `已取消：${clean}` : '已取消';
}

/** unknown 独立于取消，逐项结果也可提供这一事实。 */
function hasUnknown(result) {
  if (safeGet(result, 'unknown') === true) return true;
  const items = safeGet(result, 'items');
  try {
    return Array.isArray(items) && items.some(item => safeGet(item, 'status') === 'unknown');
  } catch { return false; }
}

/** 将未知提醒放在摘要前端，避免长 partial 截断后丢失核对要求。 */
function partialResult(result, error, unknown) {
  const text = bounded(safeGet(result, 'text') ?? safeGet(result, 'message') ?? error ?? '', BACKGROUND_OUTPUT_LIMIT_BYTES);
  return bounded(`${unknown ? '部分变更结果未知，请核对远端。\n' : ''}${text}`, BACKGROUND_OUTPUT_LIMIT_BYTES);
}

/**
 * 启动后台任务：组装 JobSpec 注册到 jobs；run() 返回 { cancel, done }，
 * done 在执行体（含连接关闭/临时文件/槽位释放）settle 后映射为 JobOutcome。
 */
function startBackgroundJob(jobs, prepared, exec, kind, onProgress) {
  if (!jobs || typeof jobs.start !== 'function') {
    return { ok: false, degraded: true, reason: 'jobs-unavailable' };
  }
  const agentId = exec && exec.agent && typeof exec.agent.id === 'string' && exec.agent.id !== ''
    ? exec.agent.id
    : '';
  if (!agentId) {
    return { ok: false, degraded: true, reason: 'no-agent' };
  }
  const execute = prepared && typeof prepared.execute === 'function' ? prepared.execute : null;
  if (!execute) {
    return { ok: false, degraded: true, reason: 'no-work' };
  }
  const labelText = typeof prepared.label === 'string' && prepared.label !== '' ? prepared.label : `${kind} 操作`;
  const label = bounded(labelText.replace(/\r?\n/g, ' '), 200);
  const controller = new AbortController();
  let cancelReason = '';

  const run = (job) => {
    const bridge = createJobBridge(job);
    const routeProgress = (line) => {
      bridge.updateProgress(line);
      bridge.observe(onProgress, bounded(line, BACKGROUND_OUTPUT_LIMIT_BYTES));
    };
    const done = (async () => {
      let result;
      try {
        result = await execute({
          signal: controller.signal,
          job: bridge,
          updateProgress: routeProgress,
          append: bridge.append,
        });
        await bridge.settle();
        const resultAborted = safeGet(result, 'aborted') === true;
        const resultUnknown = hasUnknown(result);
        if (controller.signal.aborted || resultAborted) {
          const detail = killedDetail(cancelReason);
          return {
            status: 'killed',
            detail: resultUnknown ? `${detail}；部分变更结果未知，请核对远端。` : detail,
            result: partialResult(result, undefined, resultUnknown),
          };
        }
        if (safeGet(result, 'ok') === false) {
          const message = bounded(safeGet(result, 'text') ?? safeGet(result, 'message'), BACKGROUND_OUTPUT_LIMIT_BYTES);
          return { status: 'failed', detail: message, result: message };
        }
        const text = safeGet(result, 'text') ?? safeGet(result, 'message') ?? result;
        return { status: 'completed', detail: '完成', result: bounded(text, BACKGROUND_OUTPUT_LIMIT_BYTES) };
      } catch (err) {
        try { await bridge.settle(); } catch { /* 观察接口失败已经由当前终态处理。 */ }
        const unknown = hasUnknown(result) || hasUnknown(err);
        if (controller.signal.aborted || safeGet(result, 'aborted') === true || safeGet(err, 'aborted') === true) {
          const detail = killedDetail(cancelReason);
          return {
            status: 'killed',
            detail: unknown ? `${detail}；部分变更结果未知，请核对远端。` : detail,
            result: partialResult(result, err, unknown),
          };
        }
        const message = bounded(err, BACKGROUND_OUTPUT_LIMIT_BYTES);
        return {
          status: 'failed',
          detail: bounded(`${unknown ? '部分变更结果未知，请核对远端。' : ''}${message}`, BACKGROUND_OUTPUT_LIMIT_BYTES),
          result: partialResult(result, err, unknown),
        };
      }
    })();
    return {
      /** job_kill → 中止内部控制器；连接关闭与临时文件处理由执行体自行完成。 */
      cancel(reason) {
        cancelReason = typeof reason === 'string' ? reason : '';
        controller.abort(reason);
      },
      done,
    };
  };

  try {
    const jobId = jobs.start({
      kind,
      label,
      owner: agentId,
      toolCall: {
        callId: exec && exec.callId ? exec.callId : null,
        rootCallId: exec && exec.rootCallId ? exec.rootCallId : null,
      },
      outputLimitBytes: BACKGROUND_OUTPUT_LIMIT_BYTES,
      run,
    });
    return { ok: true, jobId };
  } catch {
    return { ok: false, degraded: true, reason: 'start-rejected' };
  }
}

/** 启动 SFTP 后台任务，连接名额由执行器管理。 */
export function startSftpBackgroundJob(jobs, prepared, exec, onProgress) {
  return startBackgroundJob(jobs, prepared, exec, 'sftp', onProgress);
}

/** 启动终端后台任务（kind terminal）；无传输信号量。 */
export function startTerminalBackgroundJob(jobs, prepared, exec, onProgress) {
  return startBackgroundJob(jobs, prepared, exec, 'terminal', onProgress);
}
