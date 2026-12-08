/**
 * SFTP/终端后台任务适配器：探测 ctx.jobs，组装 JobSpec，把执行体挂到 JobHooks
 * （cancel → AbortController），终态映射为 JobOutcome；服务缺失或 start 被拒返回降级标记。
 */

import { maskSecrets } from './api-client.js';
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
  const value = maskSecrets(String(text ?? ''));
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

/** job 句柄包装：updateProgress/append 吞掉 registry 侧异常（任务可能已被移除）。 */
function createJobBridge(job) {
  let lineCount = 0;
  const updateProgress = (line) => {
    if (!job || typeof job.updateProgress !== 'function') return;
    try {
      job.updateProgress(String(line ?? ''));
    } catch {
      // 任务已从 registry 移除：丢弃本次写入
    }
  };
  const append = (text) => {
    if (!job || typeof job.append !== 'function') return;
    if (lineCount >= BACKGROUND_APPEND_LINE_LIMIT) return;
    lineCount += 1;
    try {
      job.append(bounded(text, BACKGROUND_APPEND_LINE_BYTES));
    } catch {
      // 任务已从 registry 移除：丢弃本次写入
    }
  };
  return { updateProgress, append, lineCount: () => lineCount };
}

/** 校验可选传输池形态：缺少 acquire/release 时按无池处理。 */
function resolvePool(pool) {
  return pool && typeof pool.acquire === 'function' && typeof pool.release === 'function' ? pool : null;
}

/** 排队等待时的进度行（池暴露计数时附带使用量）。 */
function waitingLine(pool) {
  const used = typeof pool.activeCount === 'function' ? pool.activeCount() : '';
  const max = typeof pool.getMax === 'function' ? pool.getMax() : '';
  return used === '' || max === '' ? '等待并发槽位…' : `等待并发槽位（${used}/${max} 使用中）…`;
}

/** killed 终态的 detail 文案（取消原因脱敏有界）。 */
function killedDetail(reason) {
  const clean = maskSecrets(String(reason ?? '')).slice(0, 200);
  return clean ? `已取消：${clean}` : '已取消';
}

/**
 * 启动后台任务：组装 JobSpec 注册到 jobs；run() 返回 { cancel, done }，
 * done 在执行体（含连接关闭/临时文件/槽位释放）settle 后映射为 JobOutcome。
 */
function startBackgroundJob(jobs, prepared, exec, kind, onProgress, pool) {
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
      if (typeof onProgress === 'function') {
        try {
          onProgress(line);
        } catch {
          // 外部观察者失败不影响任务本身
        }
      }
    };
    let slotHeld = false;
    const done = (async () => {
      try {
        if (pool) {
          // 只有真正排队等待时才写进度行：槽位立即可得时避免无意义的「等待并发槽位」噪音。
          const acquirePromise = pool.acquire(controller.signal);
          let acquiredImmediately = false;
          acquirePromise.then(
            () => { acquiredImmediately = true; },
            () => { acquiredImmediately = true; },
          );
          await Promise.resolve();
          if (!acquiredImmediately) routeProgress(waitingLine(pool));
          await acquirePromise;
          slotHeld = true;
        }
        const result = await execute({
          signal: controller.signal,
          job: bridge,
          updateProgress: routeProgress,
          append: bridge.append,
        });
        if (controller.signal.aborted) {
          const partial = result && typeof result === 'object' ? (result.text ?? result.message ?? '') : '';
          return { status: 'killed', detail: killedDetail(cancelReason), result: bounded(partial, BACKGROUND_OUTPUT_LIMIT_BYTES) };
        }
        if (result && typeof result === 'object' && result.ok === false) {
          const message = bounded(result.message ?? result.text, BACKGROUND_OUTPUT_LIMIT_BYTES);
          return { status: 'failed', detail: message, result: message };
        }
        const text = result && typeof result === 'object' ? (result.text ?? result.message ?? '') : String(result ?? '');
        return { status: 'completed', detail: '完成', result: bounded(text, BACKGROUND_OUTPUT_LIMIT_BYTES) };
      } catch (err) {
        if (controller.signal.aborted) {
          return { status: 'killed', detail: killedDetail(cancelReason), result: '' };
        }
        const message = bounded((err && err.message) || err, BACKGROUND_OUTPUT_LIMIT_BYTES);
        return { status: 'failed', detail: message, result: message };
      } finally {
        if (slotHeld && pool) {
          try {
            pool.release();
          } catch {
            // 池已销毁：槽位随之作废
          }
        }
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

/** 启动 SFTP 后台任务（kind sftp）；prepared.pool 为可选传输信号量。 */
export function startSftpBackgroundJob(jobs, prepared, exec, onProgress) {
  return startBackgroundJob(jobs, prepared, exec, 'sftp', onProgress, resolvePool(prepared && prepared.pool));
}

/** 启动终端后台任务（kind terminal）；无传输信号量。 */
export function startTerminalBackgroundJob(jobs, prepared, exec, onProgress) {
  return startBackgroundJob(jobs, prepared, exec, 'terminal', onProgress, null);
}
