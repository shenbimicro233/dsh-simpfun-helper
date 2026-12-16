/**
 * 简幻欢登录页与授权交互桥：传输无关内核 + 两种传输薄壳
 * （ctx.webServer prefix 路由登录页 / ctx.connection.fetch 精确路由 api/simpfun.*）。
 * 内核实现 AuthorizationInteraction（notify 通知列表 / prompt 挂起 Promise），
 * getState/submit/cancel 供两壳共用；取消优先真 AuthorizationDeclinedError，
 * 解析失败时 reject 普通错误并撤回运行中尝试。
 * 凭据只在 POST 请求体走一次；不落日志、不回显，异常兜底固定 500 文案。
 */

import { API_TOKEN_KEY } from './credentials.js';
import { safeText } from './safe-text.js';
import { runDetached } from './error-boundaries.js';

/** 登录页路由（prefix 注册，同前缀的 /state 子路径一并接管）。 */
const ROUTE_PATH = '/simpfun/auth';
/** 轮询状态子路径。 */
const STATE_PATH = ROUTE_PATH + '/state';
/** 状态轮询保留的最近通知条数。 */
const MAX_NOTICES = 10;
/** 取消时 reject 挂起 prompt 的固定消息（不含凭据）。 */
const DECLINE_MESSAGE = '已取消登录';
/** POST 请求体大小上限（字节）。 */
const MAX_BODY_BYTES = 64 * 1024;

/** 模块级缓存：AuthorizationDeclinedError 类（undefined=未解析，null=解析失败）。 */
let declinedErrorClass;

/** 渲染登录页 HTML（自包含：无外部资源，样式与脚本全部内联）。 */
function renderPageHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>简幻欢账号登录</title>
<style>
  body { font-family: system-ui, "Microsoft YaHei", sans-serif; margin: 0; background: #f5f6f8; }
  main { max-width: 420px; margin: 8vh auto; background: #fff; border-radius: 12px; padding: 28px; box-shadow: 0 4px 16px rgba(0,0,0,.08); }
  h1 { font-size: 20px; margin: 0 0 12px; }
  .muted { color: #888; font-size: 14px; min-height: 20px; }
  label { display: block; margin: 14px 0 4px; font-size: 14px; color: #333; }
  label.active { color: #0a6; font-weight: 600; }
  input { display: block; width: 100%; box-sizing: border-box; padding: 8px 10px; margin-top: 4px; border: 1px solid #ccc; border-radius: 6px; font-size: 14px; }
  .buttons { display: flex; gap: 12px; margin-top: 18px; }
  button { flex: 1; padding: 9px 0; font-size: 15px; border: 0; border-radius: 6px; cursor: pointer; }
  #submit-btn { background: #2b6cb0; color: #fff; }
  #cancel-btn { background: #e2e8f0; color: #333; }
  #status { margin-top: 16px; font-size: 13px; color: #444; }
  #status p { margin: 4px 0; }
</style>
</head>
<body>
<main>
  <h1>简幻欢账号登录</h1>
  <p id="prompt-line" class="muted">等待登录流程启动…</p>
  <form id="login-form">
    <label id="label-username" for="username">账号（用户名）
      <input type="text" id="username" name="username" autocomplete="username">
    </label>
    <label id="label-passwd" for="passwd">密码
      <input type="password" id="passwd" name="passwd" autocomplete="current-password">
    </label>
    <div class="buttons">
      <button type="submit" id="submit-btn">提交</button>
      <button type="button" id="cancel-btn">取消</button>
    </div>
  </form>
  <div id="status" aria-live="polite"></div>
</main>
<script>
(function () {
  'use strict';
  var lastSeq = 0;
  var statusEl = document.getElementById('status');
  var promptEl = document.getElementById('prompt-line');
  var labelUsername = document.getElementById('label-username');
  var labelPasswd = document.getElementById('label-passwd');
  var usernameEl = document.getElementById('username');
  var passwdEl = document.getElementById('passwd');

  function say(text) {
    var line = document.createElement('p');
    line.textContent = String(text);
    statusEl.appendChild(line);
  }

  function render(state) {
    if (state.prompt) {
      promptEl.textContent = state.prompt.message || '请输入';
      labelUsername.classList.toggle('active', state.prompt.kind !== 'secret');
      labelPasswd.classList.toggle('active', state.prompt.kind === 'secret');
    }
    (state.notices || []).forEach(function (notice) {
      if (notice.seq > lastSeq) {
        lastSeq = notice.seq;
        say(notice.message);
      }
    });
  }

  function poll() {
    fetch('${STATE_PATH}', { cache: 'no-store' })
      .then(function (res) { return res.json(); })
      .then(render)
      .catch(function () {});
  }

  function post(body) {
    return fetch('${ROUTE_PATH}', { method: 'POST', body: body })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data && data.error) say(data.error);
        if (data && data.cancelled) say('已取消登录，可关闭本页');
      })
      .catch(function () { say('请求失败，请重试'); });
  }

  document.getElementById('login-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var body = new URLSearchParams();
    body.set('action', 'submit');
    body.set('username', usernameEl.value);
    body.set('passwd', passwdEl.value);
    post(body);
  });

  document.getElementById('cancel-btn').addEventListener('click', function () {
    var body = new URLSearchParams();
    body.set('action', 'cancel');
    post(body);
  });

  setInterval(poll, 800);
  poll();
})();
</script>
</body>
</html>`;
}

/** 创建登录页桥：AuthorizationInteraction 实现 + 幂等路由注册。 */
export function createLoginWebBridge(ctx) {
  let pending = null;
  let phase = 'idle';
  let noticeSeq = 0;
  const notices = [];
  let registered = false;
  let routeDisposer = null;

  /** 通知进入轮询可见列表（dsh-authorization 的 notify 为 fire-and-forget）。 */
  function pushNotice(notice) {
    const message = safeText(notice, { fallback: '' });
    noticeSeq += 1;
    notices.push({ seq: noticeSeq, message });
    while (notices.length > MAX_NOTICES) notices.shift();
  }

  /** 挂起新 prompt（旧挂起请求作废，避免跨步骤串答案）。 */
  function createPendingPrompt(spec) {
    return new Promise((resolve, reject) => {
      if (pending) {
        const stale = pending;
        pending = null;
        stale.reject(new Error('已有新的输入请求，本次输入已作废'));
      }
      pending = { prompt: spec, resolve, reject };
      phase = 'prompt';
    });
  }

  /** 按取消约定 reject 挂起 prompt：优先真 AuthorizationDeclinedError，解析失败时 reject 普通错误并撤回运行中尝试。 */
  async function rejectPendingAsDeclined() {
    const entry = pending;
    pending = null;
    phase = 'idle';
    if (!entry) return;
    if (declinedErrorClass === undefined) {
      try {
        declinedErrorClass = (await import('@deepseek-ai/dsh-authorization')).AuthorizationDeclinedError || null;
      } catch {
        declinedErrorClass = null;
      }
    }
    let error;
    if (typeof declinedErrorClass === 'function') {
      error = new declinedErrorClass(DECLINE_MESSAGE);
    } else {
      error = new Error(DECLINE_MESSAGE);
      try {
        if (ctx.authorization && typeof ctx.authorization.cancel === 'function') {
          await runDetached(() => ctx.authorization.cancel(API_TOKEN_KEY), { operation: 'login-bridge-cancel', domain: 'auth' });
        }
      } catch {
        // 撤回为尽力而为：seam 侧 signal.aborted 同样归结为 cancelled
      }
    }
    entry.reject(error);
  }

  /** 读取 POST 请求体（urlencoded，64KB 上限；不落日志、不回显）。 */
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error('payload too large'));
          if (typeof req.destroy === 'function') req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  /** 统一 JSON 响应（no-store）。 */
  function sendJson(res, status, obj) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }

  /** 内核：轮询状态（当前 prompt 形状 + 最近通知，永不包含凭据）。 */
  function getState() {
    return {
      phase,
      prompt: pending
        ? {
          kind: pending.prompt && pending.prompt.kind,
          message: safeText(pending.prompt && pending.prompt.message, { fallback: '' }),
          placeholder: safeText(pending.prompt && pending.prompt.placeholder, { fallback: '' }),
        }
        : null,
      notices,
    };
  }

  /** 内核：处理提交——按挂起 prompt 的 kind 取对应字段值 resolve。 */
  function submit(fields) {
    const entry = pending;
    if (!entry) {
      return { ok: false, code: 'NO_PENDING_PROMPT', error: '当前没有待回答的输入' };
    }
    const kind = entry.prompt && entry.prompt.kind;
    const value = kind === 'secret' ? (fields.passwd || '') : (fields.username || '');
    if (!value.trim()) {
      return { ok: false, error: kind === 'secret' ? '请输入密码' : '请输入用户名' };
    }
    pending = null;
    phase = 'idle';
    entry.resolve(value);
    return { ok: true };
  }

  /** 内核：取消登录（reject 挂起 prompt，归结为 cancelled）。 */
  async function cancel() {
    await rejectPendingAsDeclined();
    return { ok: true, cancelled: true };
  }

  /** 轮询状态响应（永不包含凭据）。 */
  function serveState(res) {
    sendJson(res, 200, getState());
  }

  /** 处理提交/取消（webServer 薄壳：urlencoded → 内核）。 */
  async function handlePost(req, res) {
    const raw = await readBody(req);
    const params = new URLSearchParams(raw);
    if (params.get('action') === 'cancel') {
      sendJson(res, 200, await cancel());
      return;
    }
    sendJson(res, 200, submit({ username: params.get('username'), passwd: params.get('passwd') }));
  }

  /** 路由分发（所有异常兜底为固定 500 文案）。 */
  async function handler(req, res) {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (req.method === 'GET' && pathname === ROUTE_PATH) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(renderPageHtml());
        return;
      }
      if (req.method === 'GET' && pathname === STATE_PATH) {
        serveState(res);
        return;
      }
      if (req.method === 'POST' && pathname === ROUTE_PATH) {
        await handlePost(req, res);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('未找到');
    } catch {
      // 固定文案兜底：不含请求体/凭据/错误细节，不打印任何日志。
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        }
        res.end('登录服务内部错误');
      } catch {
        // 客户端已断开，无法响应
      }
    }
  }

  /** 幂等注册登录页路由。 */
  function ensureRegistered() {
    if (registered) return routeDisposer;
    routeDisposer = ctx.webServer.register({ kind: 'prefix', path: ROUTE_PATH, handler });
    registered = true;
    return routeDisposer;
  }

  /** AuthorizationInteraction 实现。 */
  const interaction = {
    /** fire-and-forget 通知：进入页面轮询可见列表。 */
    notify(notice) {
      pushNotice(notice);
    },
    /** 挂起等待页面输入。 */
    prompt(spec) {
      return createPendingPrompt(spec);
    },
  };

  /** 是否有挂起中的登录页输入请求（供设置页 UI 路由避免并发 begin）。 */
  function isActive() {
    return phase === 'prompt';
  }

  return { interaction, ensureRegistered, isActive, getState, submit, cancel };
}
