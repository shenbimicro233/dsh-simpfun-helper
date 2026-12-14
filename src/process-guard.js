/**
 * 进程级兜底：SFTP/SSH 断连类异步错误记录后继续运行。
 */

import { maskSecrets } from './api-client.js';

const DISCONNECT_RE = /No response from server|ECONNRESET|ECONNABORTED|ECONNREFUSED|EPIPE|ENOTCONN|ETIMEDOUT|ERR_STREAM_PREMATURE_CLOSE|ERR_NOT_CONNECTED|connection (?:closed|lost|reset|ended|dropped)/i;

/** 判断错误是否属于可继续运行的 SSH/SFTP 断连类。 */
function isDisconnectReason(reason) {
  const text = reason instanceof Error ? `${reason.message}\n${reason.stack || ''}` : String(reason ?? '');
  return DISCONNECT_RE.test(text);
}

/** 安装进程级 unhandledRejection / uncaughtException 兜底；返回移除函数。 */
export function installProcessErrorGuard({
  onError = console.error,
  processLike = process,
  onFatal = (reason) => { setImmediate(() => { throw reason; }); },
} = {}) {
  const handler = (reason) => {
    const source = reason instanceof Error ? (reason.stack || reason.message) : reason;
    const detail = String(source).slice(0, 600);
    const log = (prefix) => {
      try {
        onError('[simpfun-agent] ' + prefix + maskSecrets(detail));
      } catch {
        try {
          onError('[simpfun-agent] ' + prefix + '日志格式化失败。');
        } catch {
          // 日志通道不可用时不再抛出
        }
      }
    };
    if (!reason || isDisconnectReason(reason)) {
      log('已兜底未处理的异步/同步错误：');
      return;
    }
    log('非断连类错误，按失败终止：');
    try {
      onFatal(reason);
    } catch {
      // 防止兜底自身触发新的进程异常
    }
  };
  processLike.on('unhandledRejection', handler);
  processLike.on('uncaughtException', handler);
  return () => {
    try {
      processLike.removeListener('unhandledRejection', handler);
      processLike.removeListener('uncaughtException', handler);
    } catch {
      // 移除失败不掩盖宿主卸载流程
    }
  };
}
