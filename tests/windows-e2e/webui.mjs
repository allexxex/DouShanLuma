import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createServer as createReceiver } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { testHome } from './test-home.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { accessSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
await using tempHome = await testHome('ui');
const temp = tempHome.path;
const s = createServer();
s.listen(0, '127.0.0.1');
await once(s, 'listening');
const port = s.address().port;
await new Promise((r) => s.close(r));
const root = process.env.DSL_PACKAGE || process.cwd(),
  base = 'http://127.0.0.1:' + port;
const runtime = process.env.DSL_PACKAGE ? join(root, 'runtime', 'node.exe') : process.execPath;
const core = spawn(runtime, [join(root, 'dist', 'server.cjs')], {
  cwd: root,
  windowsHide: true,
  env: { ...process.env, DSL_HOME: temp, DSL_PORT: String(port) },
  stdio: 'ignore',
});
const out = process.env.DSL_TEST_REPORT
  ? resolve(process.env.DSL_TEST_REPORT, '..')
  : resolve('artifacts/tests');
await mkdir(out, { recursive: true });
let browser;
const requests = [];
const receiver = createReceiver(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  requests.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
  res.writeHead(204).end();
});
receiver.listen(0, '127.0.0.1');
await once(receiver, 'listening');
try {
  let ok = false;
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(base + '/api/status')).ok) {
        ok = true;
        break;
      }
    } catch {}
    await sleep(100);
  }
  assert.ok(ok, 'core listening');
  assert.equal(
    (await fetch(base + '/api/settings', { headers: { Origin: 'http://example.invalid' } })).status,
    403,
  );
  for (const path of ['health', 'changes']) {
    const blocked = await fetch(base + '/api/' + path, { headers: { Origin: 'http://example.invalid' } });
    assert.equal(blocked.status, 403);
  }
  assert.equal(
    (
      await fetch(base + '/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status,
    403,
  );
  const settings = await (await fetch(base + '/api/settings')).json();
  assert.equal(settings.network.hasToken, true);
  assert.ok(!('token' in settings.network));
  const exe =
    process.env.DSL_BROWSER ||
    join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  accessSync(exe);
  browser = await chromium.launch({
    executablePath: exe,
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update'],
  });
  const page = await browser.newPage({ viewport: { width: 1260, height: 820 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  await page.getByText('实时更新', { exact: true }).waitFor();
  await page.getByRole('heading', { name: '运行总览' }).waitFor();
  await page.getByText('自动回复已关闭', { exact: true }).waitFor();
  await page.screenshot({ path: join(out, 'webui-desktop.png') });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByLabel('启用自动回复').check();
  await page.getByLabel('每位联系人每分钟最多发送').fill('3');
  await page.getByRole('button', { name: '保存设置' }).click();
  await page.getByText('设置已保存').waitFor();
  await page.reload();
  await page.getByText('自动回复已启用').waitFor();
  assert.equal((await (await fetch(base + '/api/settings')).json()).rules.perMinute, 3);
  // Exercise the actual form, ephemeral local receiver and signed lifecycle, without any private event.
  const key = randomBytes(32).toString('hex');
  const receiverUrl = 'http://127.0.0.1:' + receiver.address().port + '/onebot';
  const inspectSettings = async () => (await (await fetch(base + '/api/settings')).json()).network;
  const enterSettings = () => page.getByRole('button', { name: '设置', exact: true }).click();
  const save = async () => {
    await page.getByRole('button', { name: '保存设置' }).click();
    await page.getByText('设置已保存').waitFor();
  };
  await enterSettings();
  await page.getByLabel('连接方式').selectOption('http');
  await page.getByLabel('HTTP 上报地址').fill(receiverUrl);
  await page.getByLabel('上报签名密钥', { exact: true }).fill(key);
  await save();
  for (let i = 0; i < 100 && !requests.length; i++) await sleep(50);
  assert.equal(requests.length, 1);
  const initial = requests[0];
  assert.equal(initial.path, '/onebot');
  assert.equal(initial.headers.authorization, undefined);
  assert.equal(
    initial.headers['x-signature'],
    'sha1=' + createHmac('sha1', key).update(initial.body).digest('hex'),
  );
  assert.equal(JSON.parse(initial.body.toString()).meta_event_type, 'lifecycle');
  const savedNetwork = await inspectSettings();
  assert.equal(savedNetwork.hasReportSecret, true);
  assert.equal(savedNetwork.reportUrl, receiverUrl);
  assert.ok(!('reportSecret' in savedNetwork) && !JSON.stringify(savedNetwork).includes(key));
  await page.reload();
  await enterSettings();
  assert.equal(await page.getByLabel('上报签名密钥', { exact: true }).inputValue(), '');
  await page.getByLabel('移除上报签名密钥').check();
  await save();
  for (let i = 0; i < 100 && requests.length < 2; i++) await sleep(50);
  assert.equal(requests[1]?.headers['x-signature'], undefined);
  assert.ok(requests.length >= 2);
  assert.equal((await inspectSettings()).hasReportSecret, false);
  await page.reload();
  await enterSettings();
  await page.getByLabel('连接方式').selectOption('reverse');
  await save();
  assert.equal((await inspectSettings()).mode, 'reverse');
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole('button', { name: '消息日志', exact: true }).click();
  await page.getByRole('heading', { name: '私聊记录' }).waitFor();
  await page.getByRole('searchbox').fill('空');
  await page.getByText('没有匹配的私聊记录').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  await page.screenshot({ path: join(out, 'webui-mobile.png') });
  const fallback = await browser.newPage({ viewport: { width: 360, height: 800 } });
  await fallback.route('**/api/changes', (route) => route.abort('failed'));
  await fallback.goto(base);
  await fallback.getByText('定时刷新', { exact: true }).waitFor();
  await fallback.getByText('自动回复已启用', { exact: true }).waitFor();
  const live = await (await fetch(base + '/api/settings')).json();
  const setEnabled = async (enabled) => {
    const response = await fetch(base + '/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-DSL-Local': '1' },
      body: JSON.stringify({ rules: { ...live.rules, enabled } }),
    });
    assert.ok(response.ok);
  };
  await setEnabled(false);
  await fallback.getByText('自动回复已关闭', { exact: true }).waitFor({ timeout: 6000 });
  await setEnabled(true);
  await fallback.close();
  // Render many contacts in a disposable browser only. Fail the test on
  // any attempt to submit a session during navigation or selection.
  const preview = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const issued = [];
  const contacts = Array.from({ length: 24 }, (_, i) => ({
    uid: i + 1,
    name: i === 3 ? '很长的测试昵称'.repeat(12) : '示例发信人 ' + (i + 1),
    selected: i === 0,
    switches: i * 7,
    background: i !== 1,
    writable: i !== 2 && i !== 3,
    detail: i === 2 ? 'target_row_missing' : i === 3 ? 'target_row_ambiguous' : 'visible_chat_ready',
  }));
  await preview.route('**/api/test', async (route) => {
    if (route.request().method() !== 'GET') {
      issued.push(route.request().method());
      return route.abort();
    }
    await route.fulfill({
      json: { online: true, now: Date.now(), detail: 'visible_partial', contacts, session: null },
    });
  });
  await preview.goto(base);
  await preview.getByRole('button', { name: '测试收发', exact: true }).click();
  assert.ok(preview.url().endsWith('/test'));
  await preview.getByText(/左侧列表里没有这位联系人/).waitFor();
  await preview.getByText(/列表里有同名会话/).waitFor();
  const startTest = preview.getByRole('button', { name: '开始收发测试' });
  const choose = (id) => preview.getByLabel('选择 示例发信人 ' + id + ' #' + id, { exact: true });
  assert.ok(await choose(3).isDisabled());
  await choose(1).check();
  await choose(2).check();
  assert.ok(await startTest.isDisabled());
  await preview.getByText('多联系人测试需要为每位联系人开启后台切回').waitFor();
  await choose(2).uncheck();
  const search = preview.getByLabel('筛选测试联系人');
  await search.fill('#24');
  await choose(24).check();
  assert.ok(await startTest.isEnabled());
  await search.fill('');
  assert.ok((await choose(1).isChecked()) && (await choose(24).isChecked()));
  for (const width of [1280, 820, 680, 390, 320]) {
    await preview.setViewportSize({ width, height: 850 });
    assert.ok(
      await preview.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'test page overflow at ' + width,
    );
  }
  await preview.getByRole('button', { name: '清空选择' }).click();
  assert.ok(await startTest.isDisabled());
  assert.deepEqual(issued, []);
  await preview.close();
  await browser.close();
  browser = undefined;
  assert.equal((await (await fetch(base + '/api/status')).json()).enabled, true);
  await writeFile(
    process.env.DSL_TEST_REPORT || join(out, 'webui.json'),
    JSON.stringify(
      {
        passed: [
          'desktop dashboard',
          'settings saved and persisted',
          'mobile search and viewport',
          'test roster with 24 synthetic contacts, lost and ambiguous rows, eligibility and widths from 320 to 1280',
          'cross-origin and CSRF rejection',
          'live dashboard and periodic refresh when the change stream is unavailable',
          'token hidden',
          'HTTP reporting setup, signed lifecycle, hidden key, explicit removal and mode change',
          'Core stayed online after the browser closed',
        ],
        finished: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  console.log('PASS desktop, mobile, settings persistence and local-only API checks');
} finally {
  receiver.closeAllConnections();
  receiver.close();
  await browser?.close();
  if (core.exitCode === null) {
    const quit = once(core, 'exit');
    core.kill();
    await quit;
  }
}
