/**
 * 受限 SFTP 传输规划（纯函数，无网络、无凭据）：
 * 上传目录预览（递归清单/字节统计/远程映射）、传输额度校验、执行前源文件核对与结果渲染。
 * Full access 直通路径只消费预览与批量执行器，不消费任何授权门。
 */

import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { formatBytes } from './read-format.js';

/** 目录遍历安全上限：超过即拒绝预览（防止超大树拖垮确认卡）。 */
export const TRANSFER_WALK_CAP = 20000;

/** 审批卡/结果文本中逐项显示的条数上限（超出以计数行说明）。 */
export const TRANSFER_ITEM_PREVIEW_LIMIT = 8;

/** 结果渲染的逐项行数上限。 */
export const TRANSFER_RESULT_LINE_LIMIT = 40;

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
export async function buildUploadPreview({ rootAbs, remoteTarget, normalizeRemote }) {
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
      visited += 1;
      if (visited > TRANSFER_WALK_CAP) {
        return `本地目录内容超过预览上限（>${TRANSFER_WALK_CAP} 项）：请缩小目录范围后再批量上传。`;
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
      let size;
      try {
        const info = await lstat(abs);
        if (!info.isFile()) {
          skipped.push({ rel, note: '非常规文件不传输' });
          continue;
        }
        size = info.size;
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
      if (remote === null || remote === undefined) {
        return `清单项 ${rel} 的远程映射路径非法；请检查远程目标与文件名。`;
      }
      files.push({ rel, abs, bytes: size, remote });
      totalBytes += size;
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
export async function verifyPlannedSources(files) {
  const unchanged = [];
  const changed = [];
  for (const file of Array.isArray(files) ? files : []) {
    let note;
    try {
      const info = await lstat(file.abs);
      if (info.isSymbolicLink()) note = '源路径已变为符号链接';
      else if (!info.isFile()) note = '源路径已不是普通文件';
      else if (info.size !== file.bytes) note = `源文件大小与批准清单不一致（批准 ${file.bytes} 字节，现为 ${info.size} 字节）`;
    } catch (err) {
      note = err && err.code === 'ENOENT' ? '源文件在确认后消失' : `源文件无法访问（${String((err && err.code) || err).slice(0, 40)}）`;
    }
    if (note) changed.push({ rel: file.rel, note });
    else unchanged.push(file);
  }
  return { unchanged, changed };
}

/**
 * 重扫源目录，找出预览清单之外新增的普通文件（只报告，绝不传输——须重新确认）。
 * 目录此刻不可读时返回 ok:false（清单内核对仍然逐项执行）。
 */
export async function findUnconfirmedEntries(rootAbs, knownRels) {
  const rels = [];
  const known = knownRels instanceof Set ? knownRels : new Set(Array.isArray(knownRels) ? knownRels : []);
  let visited = 0;
  async function walk(dirAbs, relPrefix) {
    let entries;
    try {
      entries = await readdir(dirAbs, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > TRANSFER_WALK_CAP) return false;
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

/** 审批卡问题正文：批量目录上传（清单 + 额度 + 覆盖风险 + 一次性说明要点）。 */
export function renderBatchQuestion({ preview, instanceId, outsideRoots }) {
  const { files, totalBytes, skipped, remoteRoot, rootAbs } = preview;
  const shown = files.slice(0, TRANSFER_ITEM_PREVIEW_LIMIT)
    .map((file) => `${file.rel}（${formatBytes(file.bytes)}）→ ${file.remote}`);
  const truncNote = files.length > TRANSFER_ITEM_PREVIEW_LIMIT
    ? `\n（仅显示前 ${TRANSFER_ITEM_PREVIEW_LIMIT} 项，共 ${files.length} 项 / 总计 ${formatBytes(totalBytes)}）`
    : '';
  const skipNote = skipped.length ? `\n不传输 ${skipped.length} 项（符号链接/非常规文件）。` : '';
  const rootNote = outsideRoots ? '\n该目录不在插件配置 localFileRoots 内（本次一次性授权）。' : '';
  return [
    `批量上传目录：实例 ${instanceId}，本地 ${rootAbs} → 远程 ${remoteRoot}（含子目录，共 ${files.length} 个文件 / 总计 ${formatBytes(totalBytes)}）`,
    `将写入：\n${shown.join('\n')}${truncNote}${skipNote}${rootNote}`,
    '远程已存在的同名文件将被覆盖（预览阶段未连接远端，无法逐项核对现有文件）；确认后新增或已变化的本地文件不会传输，需重新确认。',
  ].join('\n');
}

/**
 * 批量上传结果渲染（sftp-client 已逐项脱敏；这里只做纯文本组织，调用方再统一脱敏有界）。
 */
export function renderBatchUploadOutcome({ items, preview, aborted, changedSources, unconfirmed }) {
  const { files, skipped, remoteRoot, totalBytes } = preview;
  const lines = [`批量上传 ${remoteRoot}（清单 ${files.length} 项 / ${formatBytes(totalBytes)}）：`];
  const shown = (Array.isArray(items) ? items : []).slice(0, TRANSFER_RESULT_LINE_LIMIT);
  for (const item of shown) {
    const mark = item.status === 'done' ? '✔' : item.status === 'failed' ? '✘' : item.status === 'aborted' ? '⊘' : '…';
    const note = item.note && !item.note.startsWith('权限已按 start.sh 校验一致') ? `｜${item.note}` : '';
    lines.push(`${mark} ${item.rel} → ${item.remote}${note}`);
  }
  const itemCount = Array.isArray(items) ? items.length : 0;
  if (itemCount > shown.length) lines.push(`（其余 ${itemCount - shown.length} 项未逐项显示）`);
  const done = (Array.isArray(items) ? items : []).filter((item) => item.status === 'done').length;
  if (Array.isArray(changedSources) && changedSources.length) {
    const note = changedSources.slice(0, TRANSFER_RESULT_LINE_LIMIT)
      .map((entry) => `${entry.rel} — ${entry.note}`);
    lines.push(`确认后变化未传输 ${changedSources.length} 项：\n${note.join('\n')}`);
  }
  if (unconfirmed && Array.isArray(unconfirmed.rels) && unconfirmed.rels.length) {
    const shownRels = unconfirmed.rels.slice(0, TRANSFER_RESULT_LINE_LIMIT).join('、');
    lines.push(`清单外新增未传输 ${unconfirmed.rels.length} 项（须重新确认）：${shownRels}${unconfirmed.rels.length > TRANSFER_RESULT_LINE_LIMIT ? '…' : ''}`);
  } else if (unconfirmed && unconfirmed.ok === false) {
    lines.push('清单外新增项检查失败（源目录此刻不可读）；清单外内容未被传输。');
  }
  if (aborted) lines.push('传输中收到取消信号：剩余文件未开始，已完成项保持不变。');
  if (Array.isArray(skipped) && skipped.length) {
    lines.push(`预览阶段即排除 ${skipped.length} 项（符号链接/非常规文件）。`);
  }
  lines.push(`执行结果：${done === itemCount && itemCount > 0 && !aborted ? '成功' : done === 0 ? '失败' : '部分成功'}（完成 ${done} / ${itemCount} 项${aborted ? '，已中止' : ''}）。`);
  return lines.join('\n');
}
