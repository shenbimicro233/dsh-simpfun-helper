/**
 * 实例终端授权名单维护：按完整实例 id 集合自动移除已失效的 terminal:exec:* 免审批项。
 *
 * 安全约束：
 * - 只触碰 terminal:exec: 前缀项；power、sftp:* 与手动添加的未知项永不动。
 * - 仅在"成功解析出完整实例列表"时比对（合法空列表 = 清空全部 terminal:exec:*）；
 *   凭据无效/网络失败/信封失败/列表形状异常一律不清理（防误删）。
 * - 写回失败记诊断并返回 []（绝不抛出影响调用方主流程）；清理幂等（无失效项时零写）。
 */

import { readVolatile } from './config.js';
import { normalizeResult } from './normalize.js';
import { reportFailure } from './error-boundaries.js';
import { findConfigEntry } from './permission-preferences.js';

/** terminal:exec 免审批项前缀（与执行侧精确字符串匹配同源）。 */
const TERMINAL_EXEC_PREFIX = 'terminal:exec:';

/** 合法实例 id（1–16 位数字），与 src/validate.js assertInstanceId 同规则。 */
const INSTANCE_ID_PATTERN = /^\d{1,16}$/;

/** 全量实例列表端点（不截断；与 serveInstances 的投影端点同路径但独立请求）。 */
const INSTANCE_LIST_PATH = '/api/ins/list';

/** 模块级单飞：并发触发复用同一次全量列表请求；结果不跨触发缓存（完成即释放）。 */
let inFlight = null;

/**
 * 拉取全量实例 id（/api/ins/list，解析所有合法 id，不做 50 截断）。
 * 成功解析出列表（可为空数组）返回 { ok: true, ids }；网络/信封/形状异常返回 { ok: false }。
 */
export function fetchAllInstanceIds(deps) {
  if (inFlight) return inFlight;
  const request = (async () => {
    try {
      const api = deps && deps.api;
      if (!api || typeof api.get !== 'function') return { ok: false };
      // 结果必须先过 normalizeResult 再读 body（HTTP 200 内业务失败信封不算成功解析）。
      const result = normalizeResult(await api.get(INSTANCE_LIST_PATH));
      if (!result.ok) return { ok: false };
      const envelope = result.data;
      const raw = Array.isArray(envelope?.list) ? envelope.list : null;
      if (!raw) return { ok: false };
      const ids = [];
      for (const item of raw) {
        const id = item && item.id != null ? String(item.id) : '';
        if (!INSTANCE_ID_PATTERN.test(id)) continue;
        ids.push(id);
      }
      return { ok: true, ids };
    } catch {
      return { ok: false };
    }
  })();
  inFlight = request;
  // 完成即释放单飞锁：结果不跨触发缓存；并发触发共享同一 promise。
  void request.finally(() => {
    if (inFlight === request) inFlight = null;
  });
  return request;
}

/** 一轮比对：返回 { next, removed }；只把 id 不在 keep 集合中的 terminal:exec:* 项视为失效。 */
function splitExpired(operations, keep) {
  const next = [];
  const removed = [];
  for (const item of operations) {
    if (typeof item === 'string' && item.startsWith(TERMINAL_EXEC_PREFIX)) {
      const id = item.slice(TERMINAL_EXEC_PREFIX.length);
      if (!keep.has(id)) {
        removed.push(id);
        continue;
      }
    }
    next.push(item);
  }
  return { next, removed };
}

/**
 * 从完整实例 id 集合中清理已失效的 terminal:exec:* 免审批项；返回被移除的 id 字符串列表。
 * 空集合 = 清空全部 terminal:exec:*（合法输入）；写回失败/找不到配置条目返回 []。
 */
export async function pruneInstanceGrants(ctx, config, instanceIds) {
  try {
    const keep = new Set(Array.isArray(instanceIds) ? instanceIds : []);
    // volatile 合规：每次操作读一次快照做预判（快照可在本次操作内的多个 await 间共享）。
    const snapshot = readVolatile(config && config.autoApprovedOperations);
    if (!Array.isArray(snapshot) || !snapshot.length) return [];
    if (!splitExpired(snapshot, keep).removed.length) return [];
    const entry = findConfigEntry(ctx);
    if (!entry) return [];
    let removed = [];
    // 写回在 mutator 内基于 entry 实时值重算，避免覆盖读取快照之后的并发名单修改。
    await ctx.configEditor.edit(entry, (entryValue) => {
      const operations = Array.isArray(entryValue && entryValue.autoApprovedOperations)
        ? entryValue.autoApprovedOperations
        : [];
      const split = splitExpired(operations, keep);
      removed = split.removed;
      if (!split.removed.length) return entryValue;
      return { ...entryValue, autoApprovedOperations: split.next };
    });
    return removed;
  } catch (error) {
    reportFailure(error, { operation: 'grant-prune', domain: 'config' });
    return [];
  }
}

/** 登出语义的清空：空集合比对把全部 terminal:exec:* 项视为失效并移除。 */
export async function clearInstanceGrants(ctx, config) {
  return pruneInstanceGrants(ctx, config, []);
}
