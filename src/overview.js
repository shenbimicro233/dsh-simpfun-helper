/** Read-only overview scheduling, isolated from tools and mutations. */
import { normalizeResult } from './normalize.js';
import { maskSecrets } from './safe-text.js';

export function retryDeadline(value, now, fallback = 2000) {
  if (typeof value === 'string' && /^[0-9]+(?:[.][0-9]+)?$/.test(value.trim())) {
    const delay = Number(value) * 1000;
    if (Number.isFinite(delay) && delay > 0) return now + delay;
  }
  const date = typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
  return Number.isFinite(date) && date > now ? date : now + fallback;
}

export function createOverviewService({ api, now = Date.now, timeoutMs = 15000 }) {
  let generation = 0;
  let identity;
  let cooldownUntil = 0;
  let recovering = false;
  let recoveryProbe = false;
  let active = 0;
  const pending = new Map();
  const queue = [];
  const aborted = () => ({ ok: false, reason: 'cancelled' });
  const cooling = () => ({ ok: false, reason: 'cooldown', cooldownUntil });
  function pump() {
    while (queue.length && active < (recovering ? 1 : 2)) {
      const job = queue.shift();
      active++;
      job().finally(() => { active--; pump(); });
    }
  }
  function setIdentity(next) {
    if (identity === next) return false;
    identity = next;
    generation++;
    cooldownUntil = 0;
    recovering = false;
    recoveryProbe = false;
    for (const entry of pending.values()) entry.controller.abort();
    pending.clear();
    return true;
  }
  function query(key, path, project, signal) {
    if (signal?.aborted) return Promise.resolve(aborted());
    if (now() < cooldownUntil) return Promise.resolve(cooling());
    let entry = pending.get(key);
    if (!entry) {
      const controller = new AbortController();
      const epoch = generation;
      const deadline = now() + timeoutMs;
      entry = { controller, subscribers: 0 };
      entry.promise = new Promise(resolve => {
        queue.push(async () => {
          let ownsProbe = false;
          const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - now()));
          try {
            if (controller.signal.aborted || epoch !== generation) return resolve(aborted());
            if (now() < cooldownUntil) return resolve(cooling());
            for (let attempt = 0; attempt < 2; attempt++) {
              if (controller.signal.aborted || epoch !== generation || now() >= deadline) return resolve(aborted());
              while (recovering && recoveryProbe && !controller.signal.aborted && epoch === generation && now() < deadline) {
                await new Promise(done => setTimeout(done, 5));
              }
              if (controller.signal.aborted || epoch !== generation || now() >= deadline) return resolve(aborted());
              if (now() < cooldownUntil) return resolve(cooling());
              if (recovering) { recoveryProbe = true; ownsProbe = true; }
              const raw = await Promise.race([
                api.get(path, { signal: controller.signal }),
                new Promise(resolveAbort => {
                  if (controller.signal.aborted) resolveAbort({ aborted: true });
                  else controller.signal.addEventListener('abort', () => resolveAbort({ aborted: true }), { once: true });
                }),
              ]);
              if (ownsProbe) { recoveryProbe = false; ownsProbe = false; }
              if (controller.signal.aborted || epoch !== generation) return resolve(aborted());
              if (raw.status !== 429) {
                const result = normalizeResult(raw);
                if (result.ok) recovering = false;
                return resolve(result.ok
                  ? { ok: true, ...project(result.data), fetchedAt: new Date(now()).toISOString() }
                  : { ok: false, reason: 'api', status: result.status ?? null, msg: maskSecrets(result.msg || '').slice(0, 200) });
              }
              cooldownUntil = Math.max(cooldownUntil, retryDeadline(raw.retryAfter, now(), attempt ? 10000 : 2000));
              recovering = true;
              if (attempt || cooldownUntil - now() > 5000 || cooldownUntil >= deadline) return resolve(cooling());
              while (now() < cooldownUntil && !controller.signal.aborted && epoch === generation) {
                await new Promise(done => {
                  const wake = () => { clearTimeout(wait); controller.signal.removeEventListener('abort', wake); done(); };
                  const wait = setTimeout(wake, Math.min(cooldownUntil - now(), Math.max(0, deadline - now())));
                  controller.signal.addEventListener('abort', wake, { once: true });
                });
                if (now() >= deadline) return resolve(aborted());
              }
            }
          } catch {
            resolve(controller.signal.aborted ? aborted() : { ok: false, reason: 'network', msg: '请求失败，请稍后重试。' });
          } finally {
            if (ownsProbe && epoch === generation) recoveryProbe = false;
            clearTimeout(timer);
            if (pending.get(key) === entry) pending.delete(key);
          }
        });
      });
      pending.set(key, entry);
      pump();
    }
    entry.subscribers++;
    return new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', cancel);
        if (--entry.subscribers === 0) entry.controller.abort();
        resolve(value);
      };
      const cancel = () => finish(aborted());
      signal?.addEventListener('abort', cancel, { once: true });
      entry.promise.then(finish);
    });
  }
  return { query, setIdentity, dispose() { setIdentity(Symbol()); } };
}

const scalar = value => typeof value === 'string' ? maskSecrets(value).slice(0, 300)
  : typeof value === 'number' && Number.isFinite(value) || typeof value === 'boolean' ? value : null;
export function pickFields(raw, fields) {
  return Object.fromEntries(fields.map(key => [key, scalar(raw?.[key])]));
}
/** 账号总览投影：基础身份字段 + 受限公告（仅 show === true 时输出标题与正文）。 */
export function projectAccount(data) {
  const account = pickFields(data?.info, ['id', 'username', 'point', 'diamond', 'verified', 'is_pro']);
  const announcement = data?.info?.announcement;
  if (announcement && announcement.show === true) {
    account.announcement = { title: scalar(announcement.title), text: scalar(announcement.text) };
  }
  return { account };
}
export function projectInstances(data) {
  // 文档形态（api-ins-list.md，api-203443272）：信封 body 为 {code, list} 平级、无 data 层；
  // 单一形态取值，不做 {data.list} 旧形态兜底（旧形态仅留测试夹具反向断言）。
  const raw = Array.isArray(data?.list) ? data.list : [];
  return { instances: raw.filter(item => /^[0-9]{1,16}$/.test(String(item?.id ?? ''))).map(item => ({
    // 列表项文档字段只有 id/name/cpu/ram/disk/create_time/last_paid_time/area/version_id/state/ptero_id；
    // status/endtime/ip/port 不在列表项字段中（修正 7），UI 的 status/state 由
    // /api/ins/{id}/detail 投影补齐（ui-routes.js overview instances 端点），白名单只保留有据字段。
    ...pickFields(item, ['name', 'state', 'cpu', 'ram', 'disk']), id: String(item.id),
  })) };
}

/** 实例详情投影：detail 信封的白名单字段（身份/磁盘/流量/镜像/实例规格/端口/访问地址），缺失值为 null，不透传原始对象。 */
export function projectInsDetail(data) {
  const raw = data?.data;
  const id = raw?.id;
  const allocation = raw?.default_allocation;
  return {
    id: typeof id === 'number' && Number.isFinite(id) || typeof id === 'string' && id !== '' ? String(id) : null,
    uuid: scalar(raw?.uuid),
    status: scalar(raw?.status),
    state: scalar(raw?.state),
    diskBytes: scalar(raw?.utilization?.disk_bytes),
    diskTotal: scalar(raw?.disk),
    game: {
      name: scalar(raw?.game_info?.game_name),
      kind: scalar(raw?.game_info?.kind_name),
      version: scalar(raw?.game_info?.version_name),
    },
    traffic: {
      planGb: scalar(raw?.traffic?.plan),
      remainBytes: scalar(raw?.traffic?.remain_bytes),
    },
    ports: Array.isArray(raw?.allocations)
      ? raw.allocations
        .filter(item => item != null && Number.isFinite(item.port))
        .map(item => ({ port: scalar(item.port), isDefault: scalar(item.is_default) }))
      : [],
    access: allocation && typeof allocation === 'object' && !Array.isArray(allocation)
      ? { ip: scalar(allocation.ip), port: scalar(allocation.port) }
      : null,
    spec: {
      grade: scalar(raw?.area_grade),
      point: scalar(raw?.point),
      cpu: scalar(raw?.cpu),
      ram: scalar(raw?.ram),
      diskGb: scalar(raw?.disk),
      trafficGb: scalar(raw?.traffic?.plan),
    },
  };
}
