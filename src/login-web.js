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
  :root {
    color-scheme: light dark;
    --page: #f5f7fa; --panel: #fff; --line: #dce2ea; --control: #aeb9c8;
    --text: #182333; --muted: #53647a; --accent: #2563eb; --tint: #eff5ff; --error: #b42318;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --page: #10141b; --panel: #191f29; --line: #353f4e; --control: #637189;
      --text: #f1f5fa; --muted: #b3c0d2; --accent: #8ab7ff; --tint: #22344e; --error: #ffa79d;
    }
  }
  * { box-sizing: border-box; }
  body {
    display: grid; place-items: center; min-height: 100vh; min-height: 100svh;
    margin: 0; padding: 16px; background: var(--page); color: var(--text);
    font: 15px/1.6 system-ui, "Microsoft YaHei", sans-serif; overflow-wrap: anywhere;
  }
  main {
    width: min(100%, 420px); min-width: 0; padding: clamp(18px, 6vw, 32px);
    background: var(--panel); border: 1px solid var(--line); border-radius: 14px;
    box-shadow: 0 8px 30px rgba(17, 31, 53, .06);
  }
  h1 { display: flex; gap: 12px; align-items: center; font-size: 21px; margin: 0; }
  svg { flex: none; padding: 8px; border-radius: 10px; color: var(--accent); background: var(--tint); }
  form, #status:not(:empty) { margin-top: 24px; }
  .prompt { display: flex; gap: 12px; align-items: baseline; justify-content: space-between; }
  label { font-weight: 500; }
  #step { color: var(--muted); font-size: 14px; white-space: nowrap; }
  input, button {
    min-width: 0; min-height: 44px; border: 1px solid var(--line); border-radius: 10px;
    background: var(--panel); color: inherit; font: inherit;
  }
  input { width: 100%; font-size: 16px; padding: 9px 12px; margin-top: 8px; border-color: var(--control); }
  input::placeholder { color: var(--muted); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .buttons { display: grid; grid-template-columns: 1fr 2fr; gap: 12px; margin-top: 22px; }
  button { cursor: pointer; padding: 8px; font-weight: 600; }
  button:disabled { opacity: .65; cursor: wait; }
  #submit-btn { background: #2563eb; color: #fff; border-color: transparent; }
  #submit-btn:enabled:hover { background: #1d4ed8; }
  #cancel-btn:enabled:hover { background: var(--tint); }
  #status { color: var(--muted); }
  #status p { margin: 0; }
  #status p + p { margin-top: 8px; }
  #error:not(:empty), #offline { margin-top: 12px; color: var(--error); font-size: 14px; }
</style>
</head>
<body>
<main>
  <h1>
    <svg aria-hidden="true" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
      <rect x="4" y="10" width="16" height="12" rx="3"/>
      <path d="M7 10V7a5 5 0 0 1 10 0v3m-5 5v2"/>
    </svg>
    简幻欢账号登录
  </h1>
  <form id="login-form" method="post" hidden>
    <div class="prompt">
      <label id="prompt-line" for="username"></label>
      <span id="step"></span>
    </div>
    <input type="text" id="username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" aria-describedby="step" required disabled hidden>
    <input type="password" id="passwd" name="passwd" autocomplete="current-password" aria-describedby="step" required disabled hidden>
    <div class="buttons">
      <button type="button" id="cancel-btn">取消</button>
      <button type="submit" id="submit-btn">下一步</button>
    </div>
  </form>
  <div id="status" role="status">正在获取登录状态…</div>
  <div id="error" role="alert"></div>
  <div id="offline" role="status" hidden>连接中断，正在重试…</div>
</main>
<script>
(function () {
  'use strict';
  const form = document.getElementById('login-form');
  const statusEl = document.getElementById('status');
  const errorEl = document.getElementById('error');
  const offline = document.getElementById('offline');
  const promptEl = document.getElementById('prompt-line');
  const step = document.getElementById('step');
  const usernameEl = document.getElementById('username');
  const passwdEl = document.getElementById('passwd');
  const submit = document.getElementById('submit-btn');
  const cancel = document.getElementById('cancel-btn');
  let active = null;
  let lastSeq = null;
  let pollTimer;
  let pollRequest;

  function reset(message) {
    form.hidden = true;
    active = null;
    usernameEl.value = passwdEl.value = '';
    usernameEl.disabled = passwdEl.disabled = true;
    errorEl.textContent = '';
    statusEl.textContent = message;
  }

  function render(state) {
    // 通知列表跨登录保留。进入新步骤时忽略旧结果，避免同时显示成功和登录表单。
    const first = lastSeq === null;
    const notices = state.notices || [];
    const fresh = first ? notices.slice(-1) : notices.filter(notice => notice.seq > lastSeq);
    lastSeq = notices.length ? notices[notices.length - 1].seq : 0;
    offline.hidden = true;
    if (state.prompt) {
      const secret = state.prompt.kind === 'secret';
      const field = secret ? passwdEl : usernameEl;
      if (active === field) return;
      reset('');
      active = field;
      usernameEl.hidden = secret;
      passwdEl.hidden = !secret;
      active.disabled = false;
      active.placeholder = state.prompt.placeholder || '';
      promptEl.htmlFor = active.id;
      promptEl.textContent = state.prompt.message || (secret ? '密码' : '用户名');
      step.textContent = secret ? '2 / 2' : '1 / 2';
      submit.textContent = secret ? '登录' : '下一步';
      form.hidden = false;
      active.focus();
    } else if (fresh.length) {
      reset('');
      fresh.forEach(function (notice) {
        const line = document.createElement('p');
        line.textContent = notice.message;
        statusEl.appendChild(line);
      });
    } else if (active || first) {
      reset('请在 DSH 的简幻欢主页发起登录。');
    }
  }

  async function poll() {
    const controller = new AbortController();
    pollRequest = controller;
    try {
      const res = await fetch('${STATE_PATH}', { cache: 'no-store', signal: controller.signal });
      if (!res.ok) throw new Error();
      const state = await res.json();
      if (!controller.signal.aborted) render(state);
    } catch {
      if (!controller.signal.aborted) offline.hidden = false;
    } finally {
      if (!controller.signal.aborted) pollTimer = setTimeout(poll, 800);
    }
  }

  async function post(action) {
    if (!active || active.disabled) return;
    clearTimeout(pollTimer);
    pollRequest.abort();
    errorEl.textContent = '';
    const body = new URLSearchParams();
    body.set('action', action);
    if (action === 'submit') body.set(active.name, active.value);
    active.disabled = submit.disabled = cancel.disabled = true;
    try {
      const res = await fetch('${ROUTE_PATH}', { method: 'POST', body: body });
      const data = await res.json();
      if (data.cancelled) reset('已取消登录，可关闭本页。');
      else if (data.ok) reset(active === passwdEl ? '正在验证账号…' : '正在获取登录状态…');
      else errorEl.textContent = data.error || '请求失败，请重试';
    } catch {
      errorEl.textContent = '请求失败，请重试';
    } finally {
      submit.disabled = cancel.disabled = false;
      if (active) {
        active.disabled = false;
        active.focus();
      }
      poll();
    }
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    post('submit');
  });
  cancel.addEventListener('click', function () { post('cancel'); });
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
