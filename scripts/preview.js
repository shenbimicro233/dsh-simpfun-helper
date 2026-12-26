/** 本地预览宿主。全部业务请求和状态在浏览器内模拟，刷新即重置。 */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { DEFAULT_DOCS_ONLINE_INDEX_URL } from '../src/docs-online.js';
import { TRANSFER_DEFAULTS } from '../src/transfer-settings.js';

// 此函数以独立脚本发给浏览器，不依赖 Node 环境。
function previewHost(defaults) {
  const params = new URLSearchParams(location.search);
  let loggedIn = params.get('state') !== 'guest';
  let onboarded = params.get('onboard') !== '1';
  Object.defineProperty(window, 'localStorage', { value: {
    getItem: () => onboarded ? '1' : null,
    setItem: () => { onboarded = true; },
  } });

  const account = { username: '云间客', id: '820315', point: 3680, diamond: 126, verified: true, is_pro: false };
  function server(id, name, status, cpu, ram, disk, used, planGb, remaining, game, kind, version, port) {
    const bytes = gb => Math.round(gb * 1024 ** 3);
    const detail = {
      id, status, state: 1, uuid: 'e7a2f130-f382-43e2-b457-' + id.padStart(12, '0'),
      diskBytes: bytes(used), diskTotal: disk, game: { name: game, kind, version },
      traffic: { planGb, remainBytes: bytes(remaining) },
      ports: [{ port, isDefault: true }, { port: port + 1, isDefault: false }],
      access: { ip: 'cn-' + id + '.example.com', port },
      spec: { grade: ram > 4 ? '高性能' : '标准', point: cpu * 10, cpu, ram, diskGb: disk, trafficGb: planGb },
    };
    return { id, name, status, state: 1, cpu, ram, disk, detail };
  }
  const instances = params.get('state') === 'empty' ? [] : [
    server('206318', '云海生存服', 'running', 4, 8, 40, 14.2, 30, 18.5, '我的世界', 'Paper', '1.21.4', 25565),
    server('163050', '方块工坊 · 创造', 'running', 2, 4, 20, 6.8, 20, 12.6, '我的世界', 'Fabric', '1.20.1', 25712),
    server('235107', '松林小屋', 'starting', 2, 4, 20, 2.1, 20, 20, '饥荒', '联机版', '稳定版', 10999),
    server('183926', '星落群岛', 'stopped', 2, 3, 15, 12.7, 15, 15, '泰拉瑞亚', 'TShock', '1.4.4.9', 7777),
    server('241672', '帕鲁周末联机', 'running', 6, 12, 60, 36.9, 50, 8.3, '幻兽帕鲁', '专用服务器', '稳定版', 8211),
  ];

  const subscribers = new Set();
  let snapshot = { revision: 1, writable: true, value: defaults };
  const form = {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    async mutate(ops, revision) {
      if (revision !== snapshot.revision) return false;
      const value = { ...snapshot.value };
      for (const { op, path: [key], value: next } of ops) value[key] = op === 'unset' ? defaults[key] : next;
      snapshot = { ...snapshot, revision: revision + 1, value };
      subscribers.forEach(fn => fn());
      return true;
    },
  };

  // 不调用原生 fetch。登录只判断动作，不保存或回显输入内容。
  window.fetch = async (url, options = {}) => {
    options.signal?.throwIfAborted();
    const { pathname, searchParams } = new URL(url, location.href);
    const ok = data => Response.json({ ok: true, ...data });
    const fetchedAt = new Date().toISOString();
    switch (pathname) {
      case '/api/simpfun.status':
        return ok(loggedIn ? { state: 'valid', username: account.username, uid: account.id, lastCheckedAt: fetchedAt }
          : { state: 'absent' });
      case '/api/simpfun.login': return ok({ already: loggedIn });
      case '/api/simpfun.authstate':
        return ok(loggedIn ? { phase: 'idle' } : { phase: 'prompt', prompt: { kind: 'text', message: '本地预览，请使用虚构的账号和密码。' } });
      case '/api/simpfun.auth':
        loggedIn = JSON.parse(options.body).action === 'submit';
        return ok();
      case '/api/simpfun.logout':
        loggedIn = false;
        await form.mutate([{ op: 'unset', path: ['autoApprovedOperations'] }], snapshot.revision);
        return ok();
    }
    if (!loggedIn) return Response.json({ ok: false, reason: 'auth' });
    const meta = { identity: account.id + '/' + account.username, fetchedAt };
    switch (pathname) {
      case '/api/simpfun.overview.account': return ok({ ...meta, account });
      case '/api/simpfun.overview.instances': return ok({ ...meta, instances });
      case '/api/simpfun.instances': return ok({ instances: instances.map(({ id, name, state }) => ({ id, name, state })) });
      case '/api/simpfun.overview.ins-detail': {
        const instance = instances.find(item => item.id === searchParams.get('id'));
        if (instance) return ok({ ...meta, ...instance.detail });
      }
    }
    return Response.json({ ok: false, reason: 'api' }, { status: 404 });
  };

  window.__ModuleLoader__ = { load({ factory }) {
    const plugin = factory(name => name === 'react' ? React : undefined);
    let dictionary;
    plugin.apply({
      effect: fn => fn(),
      locale: {
        register: (_, { zh }) => { dictionary = zh; },
        bind: () => key => dictionary[key] ?? key,
      },
      configForms: { get: () => form },
      slots: {
        inject: (_, fn) => fn(),
        register({ name }, Page) {
          if (name === 'main') ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(Page));
        },
      },
    });
  } };
}

const defaults = {
  ...TRANSFER_DEFAULTS, localFileRoots: [], autoApprovedOperations: [],
  docsOnlineBase: DEFAULT_DOCS_ONLINE_INDEX_URL, requestTimeoutMs: 30000, checkIntervalMs: 43200000,
};
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>简幻欢助手 · 本地预览</title><link rel="icon" href="data:,">
<style>:root{color-scheme:light dark}html,body,#root{height:100%;margin:0}body{font-family:system-ui,"Microsoft YaHei",sans-serif}</style>
</head><body><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script src="/host.js"></script><script src="/client.js"></script></body></html>`;

const files = new Map([
  ['/react.js', new URL('umd/react.development.js', import.meta.resolve('react'))],
  ['/react-dom.js', new URL('umd/react-dom.development.js', import.meta.resolve('react-dom'))],
  ['/client.js', new URL('../client.js', import.meta.url)],
]);
const server = createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; frame-ancestors 'none'");
  if (req.method !== 'GET') return res.writeHead(405).end();
  if (path === '/') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
  if (path === '/host.js') return res.end(`(${previewHost})(${JSON.stringify(defaults)});`);
  if (!files.has(path)) return res.writeHead(404).end();
  try {
    res.end(await readFile(files.get(path)));
  } catch {
    res.writeHead(500).end();
  }
});
server.listen(Number(process.argv[2] ?? 4173), '127.0.0.1', () => {
  console.log(`简幻欢助手本地预览 http://127.0.0.1:${server.address().port}/`);
});
