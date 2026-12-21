/**
 * simpfun_sftp 工具定义与网关调用入口。
 * Full access 与受限会话由网关按当前权限策略分流。
 */

import { executeSftp, isConcurrencySafeSftp, SFTP_OPERATION_IDS } from '../src/sftp-gateway.js';
import { SFTP_MAX_ITEMS } from '../src/sftp-transfer.js';
import { runTool } from '../src/errors.js';

/** 工具名（cordis/dsh 展示用）。 */
const TOOL_NAME = 'simpfun_sftp';

/** 注册 simpfun_sftp 工具。 */
export async function registerSftpTools(ctx, config, deps) {
  const { defineTool } = await import('@deepseek-ai/dsh-tools');
  ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description: [
      'Manage SimpFun instance files over in-process SFTP. The instance determines the host. No subprocess or custom host.',
      'For upload, download or delete, combine all targets with the same instance, operation, and authorization scope in one items array. Even a single target requires items. Never mix in top-level paths. Avoid duplicate or overlapping targets.',
      'upload accepts files and recursive directories together, preserving relative paths. It can overwrite files but does not change owner or mode. If permissions or garbled filenames are already a problem, run simpfun_action fix_permission_and_charset.',
      'download accepts individual files and directories together. A directory item is expanded remotely before approval with a read-only readdir pass, so the approval summary shows the exact file count and total size; relative remote paths map under the local destination directory. Symbolic links and non-regular files inside the tree are skipped and reported, never followed. Trees larger than sftpWalkCap (default 100000, range 1-1000000) are rejected before approval. delete permanently removes exact regular files or empty directories only. No recursion, links, root or home directory deletion.',
      'Batches share sftpMaxConcurrentTransfers slots (default 4) and may queue. Deletes run exclusively per instance. Items can finish out of order or partially succeed without rollback. Check unknown results remotely before retrying. Avoid concurrent transfers to the same path.',
      'With resume, uploads append missing bytes, skip equal sizes without changing permissions, and reject larger remote files. Downloads continue .simpsftp.part, finalize equal sizes, restart oversized parts and keep partial data on failure. Byte offsets do not verify matching prefixes. After an interruption or partial failure, resubmit the exact same items with resume:true: finished items are skipped by size and unfinished ones continue from .simpsftp.part.',
      'Other operations use remotePath without items. list, read (128 KiB, 1000 lines; byte limit adjustable via sftpReadMaxKB) and stat need no approval. write overwrites text, edit replaces literals, mkdir creates directories and rename moves paths. chmod is not supported by the platform SFTP (it is unavailable in FileZilla too); use simpfun_action fix_permission_and_charset for permission or charset issues. archive and unarchive are unsupported.',
      'Ordinary Full access (danger-full-access + never, excluding auto) bypasses plugin grants, roots, prompts and transfer quotas. Input, login, credentials and file/server checks still apply. Other sessions follow DSH policy. never cannot prompt.',
      'Restricted transfers and multi-item deletes require one approval per batch before job creation. Persistent sftp:<operation> grants can cover other changes, without storing paths. Transfers enforce sftpBatchMaxFiles and sftpBatchMaxMB across the batch, counted after directory expansion: each expanded file is one item and sftpBatchMaxMB leads the total. Ordinary Full access skips these quotas.',
      'Uploads outside localFileRoots need one-time approval bound to sources, sizes, instance and targets. New or changed files and unlisted links are skipped. Restricted downloads disclose overwrites, require both localFileRoots and DSH write access, and check sizes before and during transfer. Each download replaces its destination only on success.',
      'Connection or authentication refusal may trigger one credential refresh before work begins. Read-only and single-path operations run synchronously by default; only upload, download and delete run as background jobs by default (background:false forces synchronous waiting). Background jobs return an ID and notify on completion. Use job_output for progress and results, job_list to list jobs and job_kill to cancel; never pass the job ID back into this tool.',
    ].join('\n'),
    parameters: {
      operation: {
        type: 'string',
        required: true,
        description: 'One operation for the entire call.',
        enum: [...SFTP_OPERATION_IDS],
      },
      instanceId: { type: 'string', required: true, description: 'Instance ID (serverid) from simpfun_instances, 1-16 digits.' },
      items: {
        type: 'array',
        description: `Required only for upload, download and delete. Submit 1-${SFTP_MAX_ITEMS} explicit items, even for one path. Omit for all other operations.`,
        items: {
          type: 'object',
          description: 'Use {remotePath} for delete or {remotePath, localPath} for upload and download.',
          additionalProperties: false,
          properties: {
            remotePath: { type: 'string', required: true, description: 'Exact remote POSIX path. No .. segments, NUL, * or ?.' },
            localPath: { type: 'string', description: 'Required for upload (source file or directory) and download (destination file or directory). Forbidden for delete.' },
          },
        },
      },
      remotePath: { type: 'string', description: 'POSIX path for operations without items (list defaults to /). No .. segments, NUL, * or ?.' },
      localPath: { type: 'string', description: 'Forbidden at the top level. Use items[].localPath for transfers.' },
      content: { type: 'string', description: 'Required file text for write, up to 1,048,576 characters.' },
      toPath: { type: 'string', description: 'Destination POSIX path for rename.' },
      mode: { type: 'string', description: 'chmod permissions as 3-4 octal digits, e.g. 0755.' },
      oldString: { type: 'string', description: 'Nonempty literal to edit, unique by default, up to 1,048,576 characters.' },
      newString: { type: 'string', description: 'Literal replacement for edit, up to 1,048,576 characters. Empty or omitted deletes the match.' },
      replaceAll: { type: 'boolean', description: 'Replace all literal matches for edit (default false).' },
      background: { type: 'boolean', description: 'Only upload, download and delete run as DSH jobs by default; every other operation runs synchronously and returns text directly. Set false to always wait for text output, or true to explicitly run as a background job. Falls back to synchronous execution if jobs are unavailable.' },
      resume: { type: 'boolean', description: 'Resume the entire upload or download batch by byte offset (default false). Ignored otherwise.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: (args) => isConcurrencySafeSftp(args),
    async execute(args, exec) {
      return runTool(() => executeSftp(ctx, config, deps, args, exec, { throwOnFailure: true }), { signal: exec?.signal, limit: 16384 });
    },
  }));
}

/** simpfun_sftp 的纯执行入口（测试直接调用，不经 ctx.tools 注册）。 */
export async function runSimpfunSftp(ctx, config, deps, args, exec) {
  return executeSftp(ctx, config, deps, args, exec);
}
