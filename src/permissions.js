import { realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const APPROVAL_POLICIES = new Set(['ask', 'never']);
const AUTO_PRESET = 'auto';

function isPermissionSpec(value) {
  return value && typeof value === 'object'
    && SANDBOX_MODES.has(value.sandbox)
    && APPROVAL_POLICIES.has(value.approval);
}

function optionalService(ctx, name) {
  if (typeof ctx?.get === 'function') {
    try {
      return ctx.get(name) ?? undefined;
    } catch {
      return undefined;
    }
  }
  try {
    return ctx?.[name];
  } catch {
    return undefined;
  }
}

function resolveApprovalPolicy(ctx, session) {
  const service = optionalService(ctx, 'approval');
  if (!service || typeof service.overrideOf !== 'function') return undefined;
  try {
    const override = service.overrideOf(session);
    if (override !== undefined) return APPROVAL_POLICIES.has(override) ? override : undefined;
    const configured = service.config?.policy;
    return configured !== undefined && APPROVAL_POLICIES.has(configured) ? configured : undefined;
  } catch {
    return undefined;
  }
}

function resolveSandboxPolicy(ctx, session) {
  const service = optionalService(ctx, 'sandboxPolicy');
  if (!service || typeof service.resolve !== 'function') return undefined;
  try {
    const policy = service.resolve({ session });
    if (!policy || typeof policy !== 'object' || !SANDBOX_MODES.has(policy.mode)
      || typeof policy.workspaceRoot !== 'string' || policy.workspaceRoot.length === 0
      || (policy.additionalWritableRoots !== undefined && !Array.isArray(policy.additionalWritableRoots))) {
      return undefined;
    }
    return {
      mode: policy.mode,
      workspaceRoot: policy.workspaceRoot,
      ...(policy.additionalWritableRoots === undefined
        ? {}
        : { additionalWritableRoots: [...policy.additionalWritableRoots] }),
    };
  } catch {
    return undefined;
  }
}

/** Resolve one tool call's effective DSH permission and optional local-file policy. */
export function resolveSimpfunPermissions(ctx, exec = {}, options = {}) {
  const session = exec?.agent?.session;
  let currentPreset;
  let presetSpec;
  if (session) {
    const presets = optionalService(ctx, 'permissionPresets');
    if (presets && typeof presets.current === 'function') {
      try {
        currentPreset = presets.current(session);
        if (typeof currentPreset === 'string' && currentPreset !== '' && currentPreset !== AUTO_PRESET
          && typeof presets.resolve === 'function') {
          const candidate = presets.resolve(currentPreset);
          if (isPermissionSpec(candidate)) presetSpec = candidate;
        }
      } catch {
        currentPreset = undefined;
        presetSpec = undefined;
      }
    }
  }

  const approvalPolicy = session
    ? resolveApprovalPolicy(ctx, session)
    : undefined;
  const fullAccess = Boolean(session && currentPreset !== AUTO_PRESET
    && presetSpec?.sandbox === 'danger-full-access'
    && presetSpec?.approval === 'never'
    && approvalPolicy === 'never');

  return {
    session,
    currentPreset,
    fullAccess,
    approvalPolicy,
    sandboxPolicy: options.includeSandbox && !fullAccess && session
      ? resolveSandboxPolicy(ctx, session)
      : undefined,
  };
}

/** Explain a permission source without conflating authorization with execution success. */
export function permissionSourceText(permissions) {
  if (permissions?.fullAccess) return 'DSH Full access（danger-full-access + never）';
  if (permissions?.approvalPolicy === 'ask') return 'DSH 会话审批策略（ask）';
  if (permissions?.approvalPolicy === 'never') return 'DSH 会话审批策略（never）';
  return 'DSH 会话权限未能完全解析（按受限策略处理）';
}

function pathKey(path) {
  const clean = process.platform === 'win32' && path.startsWith('\\\\?\\') ? path.slice(4) : path;
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

async function canonicalRoot(path) {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** Derive the host's workspace-write roots and reject invalid extra grants. */
export async function resolveSandboxWritableRoots(policy) {
  if (!policy || policy.mode !== 'workspace-write'
    || typeof policy.workspaceRoot !== 'string' || !isAbsolute(policy.workspaceRoot)
    || policy.workspaceRoot.includes('\u0000')) {
    return { ok: false, message: '无法解析 DSH workspace-write 的本地可写范围；下载未执行。' };
  }
  let workspace;
  try {
    workspace = await realpath(resolve(policy.workspaceRoot));
    const info = await stat(workspace);
    if (!info.isDirectory()) {
      return { ok: false, message: 'DSH workspace-write 工作区不是可用目录；下载未执行。' };
    }
  } catch {
    return { ok: false, message: 'DSH workspace-write 工作区不可用；下载未执行。' };
  }
  const roots = [workspace];
  const additional = policy.additionalWritableRoots ?? [];
  if (!Array.isArray(additional)) {
    return { ok: false, message: 'DSH 附加可写目录策略无效；下载未执行。' };
  }
  for (const root of additional) {
    if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\u0000')) {
      return { ok: false, message: 'DSH 附加可写目录策略无效；下载未执行。' };
    }
    let physical;
    try {
      physical = await realpath(root);
      const info = await stat(physical);
      if (!info.isDirectory() || pathKey(resolve(root)) !== pathKey(physical)) {
        return { ok: false, message: 'DSH 附加可写目录不可用或不是物理目录；下载未执行。' };
      }
    } catch {
      return { ok: false, message: 'DSH 附加可写目录不可用；下载未执行。' };
    }
    roots.push(physical);
  }
  roots.push(await canonicalRoot('/tmp'));
  roots.push(await canonicalRoot(tmpdir()));
  return { ok: true, roots: [...new Set(roots)] };
}
