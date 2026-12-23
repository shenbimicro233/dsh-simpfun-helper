const CONFIG_ENTRY_ID = 'simpfun-agent';

/** 按 CONFIG_ENTRY_ID 在 configEditor 中查找本插件配置条目；服务缺失或找不到时返回 undefined。 */
export function findConfigEntry(ctx) {
  const entries = typeof ctx?.configEditor?.entries === 'function' ? ctx.configEditor.entries() : [];
  return entries.find((candidate) => candidate && candidate.options && candidate.options.id === CONFIG_ENTRY_ID);
}

/** Append one operation grant to the shared plugin configuration. */
export async function persistOperationGrant(ctx, operationId) {
  try {
    const entry = findConfigEntry(ctx);
    if (!entry) throw new Error('config entry not found');
    await ctx.configEditor.edit(entry, (current) => ({
      ...current,
      autoApprovedOperations: [...new Set([
        ...(Array.isArray(current?.autoApprovedOperations) ? current.autoApprovedOperations : []),
        operationId,
      ])],
    }));
    return '';
  } catch {
    return '（提示：免审批偏好写入失败，下次同操作仍会再次询问。）';
  }
}
