import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createLoginWebBridge } from '../src/login-web.js';
import { registerUiRoutes } from '../src/ui-routes.js';

test('换号后授权列表立即显示新账号的实例', async () => {
  let uid = 101;
  const routes = new Map();
  const ctx = {
    credentials: { readRecord: () => ({ payload: { token: 'demo', uid, username: 'user' + uid, status: 'valid' } }) },
    connection: { fetch: { register: route => routes.set(route.path, route) } },
  };
  const api = { get: async () => ({ ok: true, data: { list: [{ id: uid }] } }) };
  registerUiRoutes(ctx, {}, { api }, {});
  const read = async () => (await routes.get('/api/simpfun.instances').fetch()).json();
  assert.equal((await read()).instances[0].id, '101');
  uid = 202;
  assert.equal((await read()).instances[0].id, '202');
});

test('简幻欢本地预览', async t => {
  const script = fileURLToPath(new URL('./preview.js', import.meta.url));
  const server = spawn(process.execPath, [script, '0'], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    if (server.exitCode !== null || server.signalCode !== null) return;
    const exit = once(server, 'exit');
    server.kill();
    await exit;
  });
  const lines = createInterface({ input: server.stdout });
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(10000) });
  const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
  assert.ok(url, line);
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  const cards = page.getByRole('article');
  const tab = key => page.locator('#simpfun-tab-' + key).click();
  const narrow = () => page.setViewportSize({ width: 320, height: 640 });
  async function checkWidth() {
    assert.equal(await page.locator('h2,h3,h4,h5,h6').count(), 0);
    const overflow = await page.locator('html, .simpfun-page, [role=tabpanel]:visible, dialog[open]').evaluateAll(
      nodes => nodes.filter(node => node.scrollWidth > node.clientWidth).map(node => node.tagName + '#' + node.id));
    assert.deepEqual(overflow, [], '页面或面板出现横向滚动');
  }

  await t.test('按名称、ID 和状态筛选，清空后查看详情', async () => {
    await page.goto(url);
    await cards.nth(4).waitFor();
    assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1);
    await checkWidth();
    const search = page.getByRole('searchbox');
    const filter = page.getByRole('combobox', { name: /状态/ });
    await search.fill('云海');
    assert.equal(await cards.count(), 1);
    assert.match(await cards.innerText(), /206318/);
    await search.fill('183926');
    assert.match(await cards.innerText(), /星落群岛/);
    await filter.selectOption({ label: '正在运行' });
    assert.equal(await cards.count(), 0);
    await page.getByRole('button', { name: /清除|重置/ }).click();
    assert.equal(await search.inputValue(), '');
    assert.equal(await filter.inputValue(), '');
    assert.equal(await cards.count(), 5);
    await narrow();
    await checkWidth();
    await cards.filter({ hasText: '206318' }).getByRole('button').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('cn-206318.example.com').waitFor();
    await checkWidth();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  });

  await t.test('保存受限模式授权时保留另一页的传输草稿', async () => {
    await narrow();
    await page.goto(url);
    await cards.first().waitFor();
    await tab('transfer');
    const limit = page.locator('#simpfun-sftpMaxConcurrentTransfers');
    const save = page.getByRole('tabpanel').getByRole('button', { name: /保存/ });
    await limit.fill('3');
    await checkWidth();
    await tab('settings');
    const grant = page.getByRole('checkbox', { name: /terminal:exec:206318/ });
    await grant.check();
    await checkWidth();
    await save.click();
    await page.getByRole('tabpanel').getByText(/已保存/).waitFor();
    assert.ok(await save.isDisabled());
    await tab('transfer');
    assert.equal(await limit.inputValue(), '3');
    assert.ok(await save.isEnabled());
    await save.click();
    await page.getByRole('tabpanel').getByText(/已保存/).waitFor();
    assert.ok(await save.isDisabled());
    await tab('settings');
    assert.ok(await grant.isChecked());
    assert.ok(await save.isDisabled());
  });

  await t.test('窄屏下区分未登录和已登录但无实例', async () => {
    await narrow();
    await page.goto(url + '?state=guest');
    await page.getByRole('button', { name: /登录/ }).click();
    await page.locator('input[type=password]').waitFor();
    assert.equal(await cards.count(), 0);
    await checkWidth();
    await page.goto(url + '?state=empty');
    await page.getByRole('tabpanel').getByText(/暂无实例/).waitFor();
    assert.equal(await cards.count(), 0);
    await checkWidth();
  });

  await t.test('退出登录会丢弃未保存的终端授权', async () => {
    await page.goto(url);
    await cards.first().waitFor();
    await tab('settings');
    const grant = page.getByRole('checkbox', { name: /terminal:exec:206318/ });
    await grant.check();
    await tab('instances');
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.getByRole('button', { name: /确认登出/ }).click();
    await page.getByRole('button', { name: '登录简幻欢' }).waitFor();
    await tab('settings');
    await page.getByText('登录后可查看实例。', { exact: false }).waitFor();
    assert.equal(await grant.count(), 0);
    assert.equal(await page.getByRole('checkbox', { checked: true }).count(), 0);
  });

  await t.test('独立登录页按步骤提交并清空当前字段', async () => {
    let html;
    const bridge = createLoginWebBridge({ webServer: { register: ({ handler }) => handler } });
    const handler = bridge.ensureRegistered();
    await handler({ method: 'GET', url: '/simpfun/auth' }, { writeHead() {}, end(body) { html = body; } });
    const submitted = [];
    await page.route('**/simpfun/auth**', async route => {
      const request = route.request();
      if (request.method() === 'POST') {
        const fields = Object.fromEntries(new URLSearchParams(request.postData()));
        submitted.push(Object.keys(fields));
        return route.fulfill({ json: bridge.submit(fields) });
      }
      if (request.url().endsWith('/state')) return route.fulfill({ json: bridge.getState() });
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    });
    const username = bridge.interaction.prompt({ kind: 'text', message: '用户名' });
    await page.goto(url + 'simpfun/auth');
    await page.locator('#username').fill('demo');
    await page.locator('#submit-btn').click();
    assert.equal(await username, 'demo');
    const password = bridge.interaction.prompt({ kind: 'secret', message: '密码' });
    await page.locator('#passwd').fill('mock-password');
    await checkWidth();
    await page.locator('#submit-btn').click();
    assert.equal(await password, 'mock-password');
    await page.locator('#passwd').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#passwd').inputValue(), '');
    assert.deepEqual(submitted, [['action', 'username'], ['action', 'passwd']]);
  });
  assert.deepEqual(errors, []);
});
