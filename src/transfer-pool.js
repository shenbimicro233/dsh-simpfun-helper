/**
 * 传输并发信号量：计数器 + FIFO 等待队列，并发上限可运行中调整。
 * 纯内存状态；等待中的 acquire 可用 AbortSignal 撤销，撤销者不占用槽位。
 */

/** 等待槽位时被中止的标准化错误（aborted 标记供上层映射为 killed）。 */
function poolAbortError() {
  const err = new Error('等待传输槽位时收到中止信号');
  err.aborted = true;
  return err;
}

/** 归一化并发上限：非有限数或 <1 一律按 1 处理。 */
function normalizeMax(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 1 ? Math.floor(num) : 1;
}

/** 创建传输并发池；返回 { acquire, release, setMax, getMax, activeCount, pendingCount }。 */
export function createTransferPool(max) {
  let current = 0;
  let limit = normalizeMax(max);
  const waiters = [];

  function pump() {
    while (waiters.length > 0 && current < limit) {
      const entry = waiters.shift();
      if (entry.settled) continue;
      if (entry.signal && entry.signal.aborted) {
        entry.settled = true;
        if (entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
        entry.reject(poolAbortError());
        continue;
      }
      if (entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
      entry.settled = true;
      current += 1;
      entry.resolve();
    }
  }

  return {
    /** 只占用当前空闲名额，不插队。 */
    tryAcquire() {
      if (waiters.length || current >= limit) return false;
      current += 1;
      return true;
    },
    /** 申请一个槽位：无空闲时按 FIFO 排队；signal 中止时移出队列并以 aborted 错误拒绝。 */
    acquire(signal) {
      if (signal && signal.aborted) return Promise.reject(poolAbortError());
      if (current < limit) {
        current += 1;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, signal: signal || null, onAbort: null, settled: false };
        if (entry.signal) {
          entry.onAbort = () => {
            if (entry.settled) return;
            entry.settled = true;
            const index = waiters.indexOf(entry);
            if (index >= 0) waiters.splice(index, 1);
            reject(poolAbortError());
          };
          entry.signal.addEventListener('abort', entry.onAbort, { once: true });
        }
        if (entry.settled) return;
        waiters.push(entry);
      });
    },

    /** 释放一个已持有的槽位并唤醒队首等待者。 */
    release() {
      if (current > 0) current -= 1;
      pump();
    },

    /** 调整并发上限（不回收已持有的槽位）；放宽后立即唤醒等待者。 */
    setMax(value) {
      limit = normalizeMax(value);
      pump();
    },

    /** 当前并发上限。 */
    getMax() {
      return limit;
    },

    /** 当前持有槽位数。 */
    activeCount() {
      return current;
    },

    /** 当前排队等待数。 */
    pendingCount() {
      return waiters.length;
    },
  };
}

const instances = new Map();

/** 同实例按申请顺序放行，连续的共享操作可同时持锁。 */
export function acquireInstanceLock(id, exclusive, signal) {
  if (signal?.aborted) return Promise.reject(poolAbortError());
  const state = instances.get(id) ?? { readers: 0, writer: false, queue: [] };
  instances.set(id, state);
  function pump() {
    while (!state.writer && state.queue.length) {
      const next = state.queue[0];
      if (next.exclusive && state.readers) return;
      state.queue.shift();
      next.grant();
    }
    if (!state.writer && !state.readers && !state.queue.length) instances.delete(id);
  }
  return new Promise((resolve, reject) => {
    const cancel = () => {
      state.queue.splice(state.queue.indexOf(entry), 1);
      reject(poolAbortError());
      pump();
    };
    const entry = {
      exclusive,
      grant() {
        signal?.removeEventListener('abort', cancel);
        if (exclusive) state.writer = true;
        else state.readers++;
        resolve(() => {
          if (exclusive) state.writer = false;
          else state.readers--;
          pump();
        });
      },
    };
    state.queue.push(entry);
    signal?.addEventListener('abort', cancel, { once: true });
    pump();
  });
}
