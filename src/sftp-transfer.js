/**
 * 受限 SFTP 传输规划（纯函数，无网络、无凭据）：
 * 上传目录预览（递归清单/字节统计/远程映射）、传输额度校验、执行前源文件核对与结果渲染。
 * Full access 直通路径只消费预览与批量执行器，不消费任何授权门。
 */

import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { checkLocalPath, pathKey, resolveLocalPath, sanitizeApprovalText } from './validate.js';
import { maskSecrets } from './safe-text.js';
import { formatBytes } from './read-format.js';

/** 目录遍历安全上限：超过即拒绝预览（防止超大树拖垮确认卡）。 */
export const TRANSFER_WALK_CAP = 20000;
export const SFTP_MAX_ITEMS = 1000;

/** 审批卡/结果文本中逐项显示的条数上限（超出以计数行说明）。 */
export const TRANSFER_ITEM_PREVIEW_LIMIT = 20;

/** 结果渲染的逐项行数上限。 */
export const TRANSFER_RESULT_LINE_LIMIT = 50;

/** 远程目标拼接：把清单相对路径挂到远程目标目录下（'~' 前缀整体保留）。 */
export function joinRemotePath(remoteTarget, rel) {
  const base = typeof remoteTarget === 'string' ? remoteTarget : '';
  const trimmed = base.endsWith('/') ? base : base === '~' ? '~/' : `${base}/`;
  return `${trimmed}${rel}`;
}

/**
 * 递归收集普通文件（不跟随符号链接；符号链接与其他非常规文件记为跳过项）。
 * 返回 { ok, files, skipped, totalBytes } 或 { ok:false, message }。
 */
export async function buildUploadPreview({ rootAbs, remoteTarget, normalizeRemote, remaining = TRANSFER_WALK_CAP, signal }) {
  if (typeof rootAbs !== 'string' || rootAbs === '' || typeof normalizeRemote !== 'function') {
    return { ok: false, message: '上传目录预览参数无效；操作未执行。' };
  }
  const baseRemote = normalizeRemote(remoteTarget);
  if (baseRemote === null || baseRemote === undefined) {
    return { ok: false, message: '批量上传的远程目标路径非法；操作未执行。' };
  }
  const files = [];
  const skipped = [];
  const seenRels = new Map();
  let totalBytes = 0;
  let visited = 0;

  async function walk(dirAbs, relPrefix) {
    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch (err) {
      return `无法读取本地目录 ${dirAbs}：${String((err && err.message) || err).slice(0, 120)}`;
    }
    for (const entry of entries) {
      if (signal?.aborted) return '上传预览已取消。';
      visited += 1;
      if (visited > remaining) {
        return `本地目录内容超过预览上限（>${remaining} 项）：请缩小目录范围后再批量上传。`;
      }
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        skipped.push({ rel, note: '符号链接不传输' });
        continue;
      }
      if (entry.isDirectory()) {
        const failure = await walk(join(dirAbs, entry.name), rel);
        if (failure) return failure;
        continue;
      }
      if (!entry.isFile()) {
        skipped.push({ rel, note: '非常规文件不传输' });
        continue;
      }
      const abs = join(dirAbs, entry.name);
      let info;
      try {
        info = await lstat(abs);
        if (!info.isFile()) {
          skipped.push({ rel, note: '非常规文件不传输' });
          continue;
        }
      } catch (err) {
        skipped.push({ rel, note: `无法读取文件大小（${String((err && err.code) || err).slice(0, 40)}）` });
        continue;
      }
      const dupKey = rel.toLowerCase();
      if (seenRels.has(dupKey)) {
        return `目录内存在大小写重名（规范化后指向同一远程路径）：${rel} 与 ${seenRels.get(dupKey)}；请改名后重试。`;
      }
      seenRels.set(dupKey, rel);
      const remote = normalizeRemote(joinRemotePath(baseRemote, rel));
      if (remote === null || remote === undefined || remote !== joinRemotePath(baseRemote, rel) || /[\x00-\x1f\x7f]/.test(rel)) {
        return `清单项 ${rel} 的远程映射路径非法；请检查远程目标与文件名。`;
      }
      files.push({ rel, abs, bytes: info.size, remote, identity: fileIdentity(info) });
      totalBytes += info.size;
    }
    return null;
  }

  const failure = await walk(rootAbs, '');
  if (failure) return { ok: false, message: `${failure} 操作未执行，远程零写入。` };
  if (files.length === 0) {
    const skipNote = skipped.length ? `（另有 ${skipped.length} 项符号链接/非常规文件未计入）` : '';
    return { ok: false, message: `本地目录中没有可上传的普通文件${skipNote}：操作未执行。` };
  }
  return { ok: true, files, skipped, totalBytes, remoteRoot: baseRemote, rootAbs, visited };
}

/**
 * 受限传输额度校验：单文件计为一项；恰好等于上限允许，超出拒绝（预检阶段，远程零写入）。
 */
export function assertTransferQuota({ count, totalBytes, maxFiles, maxMB }) {
  if (!Number.isFinite(maxFiles) || maxFiles < 1 || !Number.isFinite(maxMB) || maxMB <= 0) {
    return { ok: false, message: '受限传输额度配置无效：sftpBatchMaxFiles 需 ≥1、sftpBatchMaxMB 需 >0；操作未执行。' };
  }
  const limitBytes = maxMB * 1048576;
  if (count > maxFiles) {
    return { ok: false, message: `受限传输额度超出：本次 ${count} 个文件超过 sftpBatchMaxFiles 上限（${maxFiles}）；未发起确认，远程零写入。` };
  }
  if (totalBytes > limitBytes) {
    return { ok: false, message: `受限传输额度超出：本次总计 ${formatBytes(totalBytes)} 超过 sftpBatchMaxMB 上限（${maxMB}MB）；未发起确认，远程零写入。` };
  }
  return { ok: true };
}

/**
 * 执行前核对清单内的源文件（预览后可能变化）：消失/变符号链接/大小变化均不再传输并如实报告。
 */
export async function verifyPlannedSources(files, signal) {
  const unchanged = [];
  const changed = [];
  for (const file of Array.isArray(files) ? files : []) {
    if (signal?.aborted) break;
    let note;
    try {
      const info = await lstat(file.abs);
      if (info.isSymbolicLink()) note = '源路径已变为符号链接';
      else if (!info.isFile()) note = '源路径已不是普通文件';
      else if (info.size !== file.bytes) note = `源文件大小与批准清单不一致（批准 ${file.bytes} 字节，现为 ${info.size} 字节）`;
      else if (file.identity && fileIdentity(info) !== file.identity) note = '源文件在确认后发生变化';
      else if (pathKey(await realpath(file.abs)) !== pathKey(file.abs)) note = '源文件实际路径在确认后发生变化';
    } catch (err) {
      note = err && err.code === 'ENOENT' ? '源文件在确认后消失' : `源文件无法访问（${String((err && err.code) || err).slice(0, 40)}）`;
    }
    if (note) changed.push({ rel: file.rel, note });
    else unchanged.push(file);
  }
  return { unchanged, changed };
}

/**
 * 执行前本地源存在性预检（Full access 直通路径用）：逐项 lstat 只查存在与常规文件，
 * 不做大小/身份一致性比对（那是受限会话审批后核对语义）。失败报 items[N] 并对齐受限路径文案。
 */
export async function assertLocalSourcesExist(files, signal) {
  for (const file of Array.isArray(files) ? files : []) {
    if (signal?.aborted) return { ok: false, message: 'SFTP 操作已取消。' };
    let info;
    try {
      info = await lstat(file.abs);
    } catch {
      info = null;
    }
    if (!info || !info.isFile() || info.isSymbolicLink()) {
      return { ok: false, message: `items[${file.index}] 本地文件不存在：${sanitizeApprovalText(maskSecrets(String(file.abs)), 200)}` };
    }
  }
  return { ok: true };
}

/**
 * 重扫源目录，找出预览清单之外新增的普通文件（只报告，绝不传输——须重新确认）。
 * 目录此刻不可读时返回 ok:false（清单内核对仍然逐项执行）。
 */
export async function findUnconfirmedEntries(rootAbs, knownRels, budget = { remaining: TRANSFER_WALK_CAP }, signal) {
  const rels = [];
  const known = knownRels instanceof Set ? knownRels : new Set(Array.isArray(knownRels) ? knownRels : []);
  async function walk(dirAbs, relPrefix) {
    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (signal?.aborted || --budget.remaining < 0) return false;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const nested = await walk(join(dirAbs, entry.name), rel);
        if (!nested) return false;
        continue;
      }
      if (!entry.isFile()) continue;
      let isFile = true;
      try {
        isFile = (await lstat(join(dirAbs, entry.name))).isFile();
      } catch {
        isFile = false;
      }
      if (isFile && !known.has(rel)) rels.push(rel);
    }
    return true;
  }
  const ok = await walk(rootAbs, '');
  rels.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { ok, rels };
}

function fileIdentity(info) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

function invalid(message) {
  return { ok: false, message: maskSecrets(message) };
}

/** 在第一次异步操作前复制并校验整份请求。 */
export function parseBatch(operation, args, normalizeRemote) {
  const local = operation !== 'delete';
  const usage = local ? 'items: [{remotePath, localPath}]' : 'items: [{remotePath}]';
  if (['remotePath', 'localPath', 'toPath'].some(key => Object.hasOwn(args, key))
      || !Array.isArray(args.items) || !args.items.length || args.items.length > SFTP_MAX_ITEMS) {
    return invalid(`${operation} 必须使用非空 ${usage}（1–${SFTP_MAX_ITEMS} 项），单项也使用数组，不接受顶层路径。操作未执行。`);
  }
  const inputs = [];
  for (const [i, item] of args.items.entries()) {
    const error = reason => invalid(`items[${i}] ${reason}，应使用 ${usage}。操作未执行。`);
    if (!item || typeof item !== 'object' || Array.isArray(item) || !Object.hasOwn(item, 'remotePath')
        || (local && !Object.hasOwn(item, 'localPath')) || Object.keys(item).length !== (local ? 2 : 1)) {
      return error('字段缺失或包含未知字段');
    }
    const remote = normalizeRemote(item.remotePath);
    if (!remote || !item.remotePath.trim() || item.remotePath !== item.remotePath.trim() || /[\x00-\x1f\x7f\\]/.test(item.remotePath)) {
      return error('远程路径非法（空白、".." 段、控制字符或通配符 *?）');
    }
    if (operation !== 'upload' && (remote === '/' || /^~[^/]*$/.test(remote))) return error('不能指定根目录或家目录');
    if (local && (typeof item.localPath !== 'string' || !item.localPath.trim()
        || /[\x00-\x1f*?]/.test(item.localPath) || item.localPath.split(/[\\/]/).includes('..'))) {
      return error('本地路径非法');
    }
    inputs.push({ remote, local: item.localPath });
  }
  return { ok: true, inputs, resume: args.resume === true };
}

/** 目录下载展开清单的相对路径防御校验（remoteWalk 已挡控制字符/反斜杠，此处兜底注入清单的形态）。 */
function expandedRelInvalid(rel) {
  return !rel || rel.includes('\\') || rel.split('/').includes('..') || rel.startsWith('/') || /[\x00-\x1f\x7f]/.test(rel);
}

/** 已解析的文件目标和临时文件不得互为父子或指向同一位置。 */
function destinationConflict(operation, files) {
  const local = operation === 'download';
  const delimiter = local ? sep : '/';
  const targets = new Map();
  for (const file of files) {
    const keys = local ? [pathKey(file.local), pathKey(`${file.local}.simpsftp.part`)] : [file.remote.replace(/^~\//, '/')];
    for (const key of keys) {
      if (targets.has(key)) return file.index;
      targets.set(key, file.index);
    }
  }
  for (const [key, index] of targets) {
    for (let end = key.lastIndexOf(delimiter); end > 0; end = key.lastIndexOf(delimiter, end - 1)) {
      if (targets.has(key.slice(0, end))) return index;
    }
  }
  return null;
}

/** 复核下载路径和已披露的覆盖状态。 */
async function validateDestination(file, roots, nativeRoots) {
  const target = await resolveLocalPath(file.requested, { rejectDirectory: true });
  if (!target.ok || pathKey(target.resolved) !== pathKey(file.local) || target.exists !== file.overwrite.exists
      || target.sizeBytes !== file.overwrite.sizeBytes) {
    throw new Error('下载目标在确认后发生变化，未写入本地文件。');
  }
  for (const allowed of [roots, nativeRoots]) {
    if (!allowed) continue;
    const checked = await checkLocalPath(file.local, allowed, { rejectDirectory: true });
    if (!checked.ok || pathKey(checked.resolved) !== pathKey(file.local)) {
      throw new Error('下载目标已超出插件允许目录或 DSH 可写范围，未写入本地文件。');
    }
  }
}

/** 展开目录并绑定每项来源和目标，执行期只使用批准时生成的清单。
 * remoteExpansion：网关在审批前远程 readdir 的目录项展开结果（Map<输入索引, [{rel, size}]>）；
 * remoteSkipped：展开阶段已排除的符号链接/非常规文件（如实报告，不静默丢弃）；
 * walkCap：目录展开上限快照（sftpWalkCap 单源；缺失回退 TRANSFER_WALK_CAP）。 */
export async function planBatch(operation, check, { roots, nativeRoots, quota, normalizeRemote, remoteExpansion, remoteSkipped, walkCap, signal }) {
  const cap = Number.isSafeInteger(walkCap) && walkCap >= 1 ? walkCap : TRANSFER_WALK_CAP;
  const expansion = remoteExpansion instanceof Map ? remoteExpansion : null;
  const files = [];
  const directories = [];
  const skipped = Array.isArray(remoteSkipped) ? [...remoteSkipped] : [];
  let totalBytes = 0;
  let expandedBytes = 0;
  let visited = 0;
  let outsideRoots = false;
  for (const [index, input] of check.inputs.entries()) {
    if (signal?.aborted) return invalid('SFTP 操作已取消。');
    const { local, remote } = input;
    const error = message => invalid(`items[${index}] ${message}`);
    if (operation === 'delete') {
      files.push({ index, remote });
      continue;
    }
    const upload = operation === 'upload';
    const expanded = operation === 'download' && expansion ? expansion.get(index) : undefined;
    if (expanded) {
      // 目录项（远程已展开为文件清单）：本地根允许不存在（执行期逐文件创建父目录），
      // 相对路径镜像映射（joinRemotePath 的本地对偶）；每个文件的目标与覆盖披露逐项绑定。
      const target = await resolveLocalPath(local, { allowDirectory: true });
      if (!target.ok) return error(target.message);
      if (target.exists && !target.isDirectory) return error('下载目标已存在且不是目录，不能作为目录下载根。');
      if (roots) {
        const allowed = await checkLocalPath(target.resolved, roots, { allowDirectory: true });
        if (!allowed.ok) return error(allowed.message);
        if (pathKey(allowed.resolved) !== pathKey(target.resolved)) return error('本地路径已变化。');
      }
      if (nativeRoots) {
        const native = await checkLocalPath(target.resolved, nativeRoots, { allowDirectory: true });
        if (!native.ok || pathKey(native.resolved) !== pathKey(target.resolved)) {
          return error(`DSH workspace-write 不允许写入该下载目标。${native.message ?? ''}`);
        }
      }
      directories.push({ rootAbs: target.resolved, remoteRoot: remote, localRoot: target.resolved });
      for (const entry of expanded) {
        if (signal?.aborted) return invalid('SFTP 操作已取消。');
        const rel = String((entry && entry.rel) ?? '');
        if (expandedRelInvalid(rel)) return error('目录展开清单含非法相对路径。');
        const size = entry && entry.size;
        const localPath = join(target.resolved, rel);
        let exists = false;
        let sizeBytes;
        try {
          const info = await lstat(localPath);
          exists = true;
          sizeBytes = info.size;
        } catch {
          // 本地目标不存在：将创建
        }
        const file = {
          index,
          rel,
          root: remote,
          remote: joinRemotePath(remote, rel),
          requested: localPath,
          local: localPath,
          bytes: Number.isSafeInteger(size) && size >= 0 ? size : 0,
          overwrite: { exists, sizeBytes },
        };
        file.validateLocalWrite = () => validateDestination(file, roots, nativeRoots);
        files.push(file);
        expandedBytes += file.bytes;
      }
      if (expanded.length === 0) {
        const note = skipped.length ? `（另有 ${skipped.length} 项符号链接/非常规文件未计入）` : '';
        return error(`远程目录中没有可下载的普通文件${note}；操作未执行。`);
      }
      continue;
    }
    const options = { mustExist: upload, allowDirectory: upload, rejectDirectory: !upload };
    const target = await resolveLocalPath(local, options);
    if (!target.ok) return error(target.message);
    if (roots) {
      const allowed = await checkLocalPath(target.resolved, roots, options);
      if (!allowed.ok) {
        if (!upload || allowed.reason !== 'outside-roots') return error(allowed.message);
        outsideRoots = true;
      } else if (pathKey(allowed.resolved) !== pathKey(target.resolved)) return error('本地路径已变化。');
    }
    if (!upload) {
      if (nativeRoots) {
        const native = await checkLocalPath(target.resolved, nativeRoots, options);
        if (!native.ok || pathKey(native.resolved) !== pathKey(target.resolved)) {
          return error(`DSH workspace-write 不允许写入该下载目标。${native.message ?? ''}`);
        }
      }
      const file = { index, remote, requested: local, local: target.resolved, overwrite: { exists: target.exists, sizeBytes: target.sizeBytes } };
      file.validateLocalWrite = () => validateDestination(file, roots, nativeRoots);
      files.push(file);
    } else if (target.isDirectory) {
      const preview = await buildUploadPreview({ rootAbs: target.resolved, remoteTarget: remote, normalizeRemote, remaining: cap - visited, signal });
      if (!preview.ok) return error(preview.message);
      visited += preview.visited;
      directories.push({ rootAbs: target.resolved, remoteRoot: remote, known: new Set(preview.files.map(f => f.rel)) });
      for (const file of preview.files) files.push({ ...file, index, root: remote });
      skipped.push(...preview.skipped);
      totalBytes += preview.totalBytes;
    } else {
      if (remote === '/' || /^~[^/]*$/.test(remote)) return error('文件上传目标不能是根目录或家目录。');
      if (++visited > cap) return error(`整批超过预览上限 ${cap} 项。`);
      let info;
      try { info = await lstat(target.resolved); } catch { return error('无法读取上传源文件。'); }
      if (!info.isFile() || info.size !== target.sizeBytes) return error('上传源文件已变化。');
      files.push({ index, remote, abs: target.resolved, rel: target.resolved, bytes: info.size, identity: fileIdentity(info) });
      totalBytes += info.size;
    }
  }
  const conflict = destinationConflict(operation, files);
  if (conflict !== null) return invalid(`items[${conflict}] 目标重复或与其他路径冲突，操作未执行。`);
  if (quota) {
    // 目录下载的 MB 预检使用展开清单的 readdir 字节（执行期 preflight 再按远端 stat 兜底），
    // 文件项保持现状（字节由执行期 preflight 统计，不在此重复计入以免执行期双重累计）。
    const quotaBytes = operation === 'download' ? expandedBytes : totalBytes;
    const result = assertTransferQuota({ count: files.length, totalBytes: quotaBytes, ...quota });
    if (!result.ok) return result;
  }
  const batch = Object.freeze({
    operation, files: Object.freeze(files.map(Object.freeze)), directories, skipped, totalBytes, outsideRoots,
    walkBytes: expandedBytes,
    maxBytes: quota && operation === 'download' ? quota.maxMB * 1048576 : undefined,
  });
  return { ok: true, batch };
}

/** 只报告清单外文件，不把它们添加到执行队列。 */
export async function checkNewSources(batch, signal) {
  const unconfirmed = { ok: true, rels: [] };
  const budget = { remaining: TRANSFER_WALK_CAP };
  for (const dir of batch.directories) {
    if (signal?.aborted || budget.remaining < 0) break;
    const resolved = await resolveLocalPath(dir.rootAbs, { mustExist: true, allowDirectory: true });
    if (!resolved.ok || !resolved.isDirectory || pathKey(resolved.resolved) !== pathKey(dir.rootAbs)) {
      unconfirmed.ok = false;
      continue;
    }
    const found = await findUnconfirmedEntries(dir.rootAbs, dir.known, budget, signal);
    if (!found.ok) unconfirmed.ok = false;
    unconfirmed.rels.push(...found.rels);
  }
  return unconfirmed;
}

const names = { upload: '上传', download: '下载', delete: '删除' };
const clean = (text, limit = 200) => sanitizeApprovalText(maskSecrets(String(text)), limit);

/** 仅展示本批已绑定的目标及风险。 */
export function renderBatchQuestion({ preview, instanceId, concurrency, resume }) {
  const { operation, files, totalBytes, skipped, directories, outsideRoots, walkBytes } = preview;
  const singleDir = directories.length === 1 && files.every(file => file.root);
  const lines = [singleDir && operation === 'download'
    ? `批量下载目录：实例 ${instanceId}，远程 ${clean(directories[0].remoteRoot)} → 本地 ${clean(directories[0].localRoot ?? directories[0].rootAbs)}（含子目录，共 ${files.length} 个文件 / 总计 ${formatBytes(walkBytes ?? totalBytes)}）`
    : singleDir
      ? `批量上传目录：实例 ${instanceId}，本地 ${clean(directories[0].rootAbs)} → 远程 ${clean(directories[0].remoteRoot)}（含子目录，共 ${files.length} 个文件 / 总计 ${formatBytes(totalBytes)}）`
      : `批量${names[operation]}：实例 ${instanceId}，共 ${files.length} 项${operation === 'upload' ? ` / 总计 ${formatBytes(totalBytes)}` : ''}`];
  for (const file of files.slice(0, TRANSFER_ITEM_PREVIEW_LIMIT)) {
    const remote = clean(file.remote);
    if (operation === 'delete') lines.push(remote);
    if (operation === 'upload') lines.push(`${clean(singleDir ? file.rel : file.abs)}（${formatBytes(file.bytes)}）→ ${remote}`);
    if (operation === 'download') {
      const note = file.overwrite.exists ? `将覆盖已有文件，当前 ${formatBytes(file.overwrite.sizeBytes)}` : '目标不存在，将创建新文件';
      lines.push(`${remote} → ${clean(file.local)}（${note}）`);
    }
  }
  if (files.length > TRANSFER_ITEM_PREVIEW_LIMIT) lines.push(`另有 ${files.length - TRANSFER_ITEM_PREVIEW_LIMIT} 项未展示。`);
  if (skipped.length) lines.push(`不传输 ${skipped.length} 项（符号链接/非常规文件）。`);
  if (outsideRoots) lines.push(singleDir ? '该目录不在插件配置 localFileRoots 内（本次一次性授权）。' : '包含 localFileRoots 配置目录外的来源（本次一次性授权）。');
  if (operation === 'delete') lines.push('仅删除指定文件或空目录，不递归。删除后无法撤销。');
  if (operation === 'upload') lines.push('远程已存在的同名文件将被覆盖，确认后新增或已变化的本地文件不会传输。上传不会修改属主或权限；如出现权限/乱码问题，再用 simpfun_action 的 fix_permission_and_charset 修复。');
  if (operation === 'download' && files.length > 1) lines.push(`覆盖已有文件数量：${files.filter(f => f.overwrite.exists).length}。`);
  if (resume && operation !== 'delete') lines.push('按长度续传，不验证已有内容前缀。');
  lines.push(`并发上限 ${concurrency}，可能部分成功。取消后停止领取新项，已完成项不回滚。`);
  return lines.join('\n');
}

const marks = { done: '✔', failed: '✘', aborted: '⊘', 'not-started': '…', unknown: '？' };

export function itemLine(item) {
  const from = item.rel ? `${clean(item.rel, 90)} → ` : '';
  const to = item.local ? ` → ${clean(item.local, 90)}` : '';
  const note = item.note ? `｜${clean(item.note, 200)}` : '';
  return `${marks[item.status]} ${from}${clean(item.remote, 100)}${to}${note}`;
}

/** 按索引展示异常优先的有界摘要，计数覆盖完整清单。 */
export function renderBatchOutcome({ items, preview, aborted, changedSources, unconfirmed, message }) {
  const { operation, skipped } = preview;
  const counts = { done: 0, failed: 0, aborted: 0, 'not-started': 0, unknown: 0 };
  for (const item of items) counts[item.status]++;
  const status = counts.done === items.length && !aborted ? '成功' : counts.done ? '部分成功' : '失败';
  const lines = [
    `批量${names[operation]}，总计 ${items.length} 项。失败 ${counts.failed}，已取消 ${counts.aborted}，未开始 ${counts['not-started']}，结果未知 ${counts.unknown}。`,
    `执行结果：${status}（完成 ${counts.done} / ${items.length} 项${aborted ? '，已中止' : ''}）。`,
  ];
  if (message) lines.push(clean(message, 400));
  if (counts.failed || counts['not-started']) lines.push('核对失败和未开始项后可单独重新提交；中断后也可重新提交同一清单并 resume:true 恢复：已完成项按大小跳过，未完成项从 .simpsftp.part 断点续传。');
  if (counts.unknown) lines.push('结果未知的项目请先核对远端，切勿直接重试。');
  if (aborted) lines.push('传输中收到取消信号：剩余文件未开始，已完成项保持不变。重新提交同一清单并 resume:true 即可恢复：已完成项按大小跳过，未完成项从 .simpsftp.part 断点续传。');
  if (changedSources?.length) lines.push(`确认后变化未传输 ${changedSources.length} 项。`);
  if (unconfirmed?.rels.length) lines.push(`清单外新增未传输 ${unconfirmed.rels.length} 项（须重新确认）：${clean(unconfirmed.rels.slice(0, 8).join('、'))}`);
  if (unconfirmed?.ok === false) lines.push('清单外新增项检查失败，清单外内容未被传输。');
  if (skipped.length) lines.push(`预览阶段即排除 ${skipped.length} 项（符号链接/非常规文件）。`);
  const shown = items.length <= TRANSFER_RESULT_LINE_LIMIT ? items : [
    ...items.filter(item => item.status === 'unknown' || item.status === 'failed'),
    ...items.filter(item => item.status === 'aborted' || item.status === 'not-started'),
    ...items.filter(item => item.status === 'done'),
  ].slice(0, TRANSFER_RESULT_LINE_LIMIT);
  let remaining = 6000 - Buffer.byteLength(lines.join('\n'));
  let shownCount = 0;
  for (const item of shown) {
    const line = itemLine(item);
    remaining -= Buffer.byteLength(line) + 1;
    if (remaining < 0) break;
    lines.push(line);
    shownCount++;
  }
  if (shownCount < items.length) lines.push(`（其余 ${items.length - shownCount} 项未逐项显示）`);
  return lines.join('\n');
}
