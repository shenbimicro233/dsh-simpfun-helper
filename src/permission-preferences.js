const CONFIG_ENTRY_ID = 'simpfun-agent';

/** Append one operation grant to the shared plugin configuration. */
export async function persistOperationGrant(ctx, operationId) {
  try {
    const entries = typeof ctx?.configEditor?.entries === 'function' ? ctx.configEditor.entries() : [];
    const entry = entries.find((candidate) => candidate && candidate.options && candidate.options.id === CONFIG_ENTRY_ID);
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
