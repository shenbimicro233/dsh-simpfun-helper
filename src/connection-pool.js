/**
 * SFTP 空闲连接池：按 instanceId + 凭据指纹缓存已认证连接，消除每次调用的 SSH 握手开销。
 * 1 连接同一时刻只绑定 1 个在途操作；池容量运行中可调，收紧不中断在途连接。
 * 取出不验活（keepalive 兜底，断连由调用方丢弃并重建）。
 */

import { buildConnectOptions, closeClient, defaultClientFactory } from './sftp-client.js';

/** 等待连接时被中止的标准化错误（aborted 标记供上层映射为 killed）。 */
function poolAbortError() {
  const err = new Error('等待 SFTP 连接时收到中止信号');
  err.aborted = true;
  return err;
}

/** 归一化上限：非有限数或 <1 一律按 1。 */
function normalizeMax(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 1 ? Math.floor(num) : 1;
}

/** 凭据指纹：不含密码本身；ip/port/user 任一变化即视为新指纹。 */
function fingerprintOf(connectOptionsOf, credential) {
  const options = connectOptionsOf(credential);
  return `${options.host}:${options.port}:${options.username}`;
}

/**
 * 创建 SFTP 空闲连接池。
 * 返回 { acquire, invalidate, setMax, getMax, size, dispose }。
 */
export function createSftpConnectionPool({
  clientFactory = defaultClientFactory, // 注入点，测试用 fake
  connectOptionsOf = buildConnectOptions, // 注入点
  idleMs = 600000, // 空闲回收 10 分钟（unref 计时，不阻塞进程退出）
} = {}) {
  const poolClientFactory = clientFactory;
  let limit = 1;
  /** Map<instanceId, { fingerprint, idle: [{ client, timer }], created }> */
  const instances = new Map();
  /** FIFO 等待队列 { instanceId, credential, resolve, reject, signal, onAbort, settled } */
  const waiters = [];
  let pumping = false;

  function totalCreated() {
    let n = 0;
    for (const entry of instances.values()) n += entry.created;
    return n;
  }

  function totalIdle() {
    let n = 0;
    for (const entry of instances.values()) n += entry.idle.length;
    return n;
  }

  /** 关闭并清空一个条目的全部空闲连接（created 相应扣减）。 */
  function dropIdle(entry) {
    for (const slot of entry.idle) {
      if (slot.timer) clearTimeout(slot.timer);
      entry.created--;
      void closeClient(slot.client);
    }
    entry.idle = [];
  }

  /** 取实例条目；指纹变化时先作废旧指纹的全部空闲连接。 */
  function syncEntry(instanceId, credential) {
    const fingerprint = fingerprintOf(connectOptionsOf, credential);
    let entry = instances.get(instanceId);
    if (!entry) {
      entry = { fingerprint, idle: [], created: 0 };
      instances.set(instanceId, entry);
      return entry;
    }
    if (entry.fingerprint !== fingerprint) {
      dropIdle(entry);
      entry.fingerprint = fingerprint;
    }
    return entry;
  }

  /** 弹出同实例同指纹最早归还的空闲连接；不匹配返回 null。 */
  function takeIdle(instanceId, credential) {
    const entry = instances.get(instanceId);
    if (!entry || entry.fingerprint !== fingerprintOf(connectOptionsOf, credential) || !entry.idle.length) return null;
    const slot = entry.idle.shift();
    if (slot.timer) clearTimeout(slot.timer);
    return slot.client;
  }

  /** 借出句柄：release(ok) 归还挂空闲回收计时，discard() 直接关闭。 */
  function makeHandle(entry, instanceId, client) {
    const handleFingerprint = entry.fingerprint;
    let used = false;
    return {
      client,
      release(ok = true) {
        if (used) return;
        used = true;
        const current = instances.get(instanceId);
        // 条目已被 invalidate/dispose 移除、指纹已变或归还后总数超上限：直接关闭。
        if (current !== entry || current.fingerprint !== handleFingerprint || totalCreated() > limit) {
          if (current === entry) entry.created--;
          void closeClient(client);
          void pump();
          return;
        }
        const slot = { client, timer: null };
        slot.timer = setTimeout(() => {
          const index = entry.idle.indexOf(slot);
          if (index < 0) return; // 已被取走或条目已清理
          entry.idle.splice(index, 1);
          entry.created--;
          void closeClient(client);
          void pump();
        }, ok === false ? 0 : idleMs);
        if (slot.timer.unref) slot.timer.unref();
        entry.idle.push(slot);
        void pump(); // 唤醒排队等待者复用刚归还的连接
      },
      discard() {
        if (used) return;
        used = true;
        if (instances.get(instanceId) === entry) entry.created--;
        void closeClient(client);
        void pump();
      },
    };
  }

  /** 新建并连接；连接失败关闭后向上抛（refused 分类由调用方消费）。 */
  async function createHandle(instanceId, credential, clientFactory) {
    const entry = syncEntry(instanceId, credential);
    entry.created++;
    let client;
    try {
      client = (clientFactory ?? poolClientFactory)();
      await client.connect(connectOptionsOf(credential));
    } catch (err) {
      entry.created--;
      await closeClient(client);
      throw err;
    }
    return makeHandle(entry, instanceId, client);
  }

  /** 为队首等待者分配空闲连接或新建连接；池满且无空闲时等待归还。 */
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (waiters.length) {
        const waiter = waiters[0];
        if (waiter.settled) { waiters.shift(); continue; }
        if (waiter.signal && waiter.signal.aborted) {
          waiters.shift();
          waiter.settled = true;
          if (waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
          waiter.reject(poolAbortError());
          continue;
        }
        const client = takeIdle(waiter.instanceId, waiter.credential);
        if (client) {
          waiters.shift();
          waiter.settled = true;
          if (waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
          waiter.resolve(makeHandle(instances.get(waiter.instanceId), waiter.instanceId, client));
          continue;
        }
        if (totalCreated() < limit) {
          waiters.shift();
          waiter.settled = true;
          if (waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
          try {
            waiter.resolve(await createHandle(waiter.instanceId, waiter.credential, waiter.clientFactory));
          } catch (err) {
            waiter.reject(err);
          }
          if (waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
          continue;
        }
        break; // 池满且无空闲：等待归还/丢弃/上限放宽
      }
    } finally {
      pumping = false;
    }
  }

  /** 收紧上限时回收空闲连接（在途连接不受影响），直到总数不超限。 */
  function trimIdle() {
    while (totalCreated() > limit) {
      let target = null;
      for (const entry of instances.values()) {
        if (entry.idle.length) { target = entry; break; }
      }
      if (!target) break;
      const slot = target.idle.shift();
      if (slot.timer) clearTimeout(slot.timer);
      target.created--;
      void closeClient(slot.client);
    }
  }

  return {
    /** 取得同实例同指纹空闲连接，缺额且未超上限则新建，否则 FIFO 排队；clientFactory 可覆盖池工厂。 */
    async acquire(instanceId, credential, signal, clientFactory) {
      if (signal && signal.aborted) return Promise.reject(poolAbortError());
      syncEntry(instanceId, credential);
      const client = takeIdle(instanceId, credential);
      if (client) return makeHandle(instances.get(instanceId), instanceId, client);
      if (totalCreated() < limit) {
        return await createHandle(instanceId, credential, clientFactory);
      }
      return new Promise((resolve, reject) => {
        const waiter = { instanceId, credential, clientFactory, resolve, reject, signal: signal || null, onAbort: null, settled: false };
        if (waiter.signal) {
          waiter.onAbort = () => {
            if (waiter.settled) return;
            waiter.settled = true;
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(poolAbortError());
          };
          waiter.signal.addEventListener('abort', waiter.onAbort, { once: true });
        }
        if (waiter.settled) return;
        waiters.push(waiter);
        void pump();
      });
    },

    /** 关闭并清空同实例全部池内空闲连接（在途连接归还时直接关闭）。 */
    invalidate(instanceId) {
      const entry = instances.get(instanceId);
      if (!entry) return;
      dropIdle(entry);
      instances.delete(instanceId);
      void pump();
    },

    /** 调整池容量；收紧时立即回收空闲超额连接。 */
    setMax(value) {
      limit = normalizeMax(value);
      trimIdle();
      void pump();
    },

    /** 当前池容量。 */
    getMax() {
      return limit;
    },

    /** 诊断用：池内空闲连接数。 */
    size() {
      return totalIdle();
    },

    /** 全量关闭（模块卸载/测试收尾）；之后再 acquire 会重新建连（幂等）。 */
    dispose() {
      for (const instanceId of [...instances.keys()]) {
        dropIdle(instances.get(instanceId));
        instances.delete(instanceId);
      }
    },
  };
}
