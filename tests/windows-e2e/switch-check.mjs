// Acceptance tests for the standalone, disposable switch check. Never uses an existing local service.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const root = resolve(process.argv[2]),
  reportDir = resolve(process.argv[3]);
const marker = JSON.parse(
  (await readFile(join(root, 'runtime/identity.json'), 'utf8')).replace(/^\uFEFF/, ''),
);
const bundled = marker.kind === 'windows-runtime';
const identity = {
  driverSHA256: marker.driverSHA256,
  coreSHA256: marker.files[bundled ? '../dist/server.cjs' : 'server.cjs'],
  ...(bundled ? {} : { runtimeSHA256: marker.runtimeSHA256 }),
};
assert.ok(Object.values(identity).every((d) => /^[0-9a-f]{64}$/.test(d)));
const exe = join(root, 'DouShanLuma.Check.exe');
assert.equal(
  createHash('sha256')
    .update(await readFile(exe))
    .digest('hex'),
  marker.files['../DouShanLuma.Check.exe'],
);
await mkdir(reportDir, { recursive: true });
const launch = async () => {
  const task = spawn(exe, ['--serve-only'], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const code = new Promise((resolve) => task.once('exit', resolve));
  const lines = createInterface({ input: task.stdout });
  const [url] = await once(lines, 'line', { signal: AbortSignal.timeout(30000) });
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.notEqual(new URL(url).port, '17631');
  const api = async (path, data, headers) =>
    fetch(url + 'api/' + path, {
      method: data ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
      headers: data ? { 'X-DSL-Check': '1', 'Content-Type': 'application/json', ...headers } : { ...headers },
      body: data ? JSON.stringify(data) : undefined,
    });
  const current = async () => (await api('status')).json();
  const first = await current();
  assert.equal(first.version, marker.version);
  assert.equal(first.profile, 'isolated-simulation');
  assert.equal(first.result, 'idle');
  return { code, url, api, current };
};

const a = await launch();
const { url, api, current } = a;
const output = {
  version: marker.version,
  ...identity,
  bundled,
  binarySHA256: marker.files['../DouShanLuma.Check.exe'],
  identitySHA256: createHash('sha256')
    .update(await readFile(join(root, 'runtime/identity.json')))
    .digest('hex'),
  isolated: true,
  passed: [],
  runs: [],
};
let browser;
const ok = (msg) => {
  output.passed.push(msg);
  console.log('PASS ' + msg);
};
const done = async (task) => {
  const wait = AbortSignal.timeout(12000);
  const closed = await Promise.race([
    task.code,
    new Promise((resolve) => wait.addEventListener('abort', () => resolve(-1))),
  ]);
  assert.equal(closed, 0);
};
const finish = async (t) => {
  const state = await t.current();
  if (state.result !== 'running') await t.api('close', { revision: state.revision });
};
try {
  const other = await launch();
  try {
    assert.notEqual(other.url, url);
    assert.equal((await other.current()).revision, 0);
    ok('A second instance selected another loopback port');
  } finally {
    await finish(other);
    await done(other);
  }
  const valid = { revision: 0, slow: true };
  assert.equal((await api('run', valid, { 'X-DSL-Check': '0' })).status, 403);
  assert.equal((await api('run', valid, { origin: 'https://example.invalid' })).status, 403);
  assert.equal((await api('run', { ...valid, text: 'unsupported' })).status, 400);
  assert.equal((await api('run', { ...valid, revision: 9 })).status, 409);
  assert.equal((await api('run', { ...valid, slow: 1 })).status, 400);
  assert.equal((await api('run', { ...valid, text: 'x'.repeat(120) })).status, 413);
  assert.equal((await api('run', valid, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await api('close', { revision: 0, slow: true })).status, 400);
  assert.equal((await api('result.json')).status, 409);
  assert.equal((await api('inbox')).status, 404);
  assert.equal((await api('test', { uids: [1] })).status, 404);
  assert.equal((await current()).revision, 0);
  ok('No writes on load, no freeform sender, message, external origin or production API');
  browser = await chromium.launch({
    executablePath:
      process.env.DSL_BROWSER ||
      join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 1270, height: 884 }, serviceWorkers: 'block' });
  const errors = [],
    otherOrigins = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // Serve the verified bytes fetched from this instance. OS browser extensions can modify
  // HTML in transit. Keep the app requests live, disallow all other origins.
  const assets = new Map();
  for (const file of ['index.html', 'panel.js', 'panel.css']) {
    const target = url + (file === 'index.html' ? '' : file);
    const live = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(6000) });
    assert.equal(live.status, 200);
    const body = Buffer.from(await live.arrayBuffer());
    assert.equal(createHash('sha256').update(body).digest('hex'), marker.files[file]);
    assert.match(live.headers.get('content-security-policy'), /connect-src 'self'/);
    assets.set(target, {
      status: live.status,
      headers: Object.fromEntries(
        live.headers
          .entries()
          .filter(([k]) => !['connection', 'transfer-encoding', 'keep-alive'].includes(k)),
      ),
      body,
    });
  }
  await page.route('**/*', (r) => {
    const local = assets.get(r.request().url());
    if (local) return r.fulfill(local);
    if (r.request().url().startsWith(url)) return r.continue();
    otherOrigins.push(new URL(r.request().url()).origin);
    return r.abort();
  });
  await page.goto(url);
  const waitFor = async (value) =>
    page.locator('body[data-result="' + value + '"]').waitFor({ timeout: 175000 });
  await waitFor('idle');
  const screenshot = async (tag) => {
    await page.screenshot({ path: join(reportDir, tag + '.png'), fullPage: true });
  };
  const fit = async () => {
    for (const width of [1280, 1080, 960, 826, 801, 768, 640, 489, 390, 360, 340, 320]) {
      await page.setViewportSize({ width, height: 840 });
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        'overflow at ' + width,
      );
    }
    await page.setViewportSize({ width: 1270, height: 884 });
  };
  await screenshot('before');
  await fit();
  for (const n of [1, 2]) {
    if (n === 2) await page.getByLabel('模拟慢加载').uncheck();
    await page.locator('#run').click();
    await waitFor('running');
    assert.ok(await page.locator('#run').isDisabled());
    assert.ok(await page.locator('#close').isDisabled());
    assert.equal((await api('run', { revision: n, slow: true })).status, 409);
    assert.equal((await api('close', { revision: n })).status, 409);
    if (n === 1) {
      await page.locator('tbody .checked').first().waitFor({ timeout: 60000 });
      await page.waitForFunction(
        () =>
          document.querySelectorAll('tbody .received, tbody .checked').length ===
          +document.querySelector('#received').textContent,
      );
      await screenshot('progress');
      await page.reload();
    }
    await page.waitForFunction(() => ['pass', 'failed'].includes(document.body.dataset.result), null, {
      timeout: 160000,
    });
    const completed = await current();
    assert.equal(completed.result, 'pass', JSON.stringify(completed));
    await waitFor('pass');
    assert.equal(completed.revision, n);
    assert.deepEqual(completed.inFlight, []);
    assert.equal(completed.slow, n === 1);
    assert.deepEqual(
      [
        completed.confirmed,
        completed.received,
        completed.ignored,
        completed.typed,
        completed.clicks,
        completed.restarted,
        completed.verifiedStorage,
      ],
      [6, 6, 2, 6, 6, true, true],
    );
    assert.ok(completed.switches >= 3 && completed.captures > 0);
    assert.equal(new Set(completed.receipts.flatMap((r) => [r.sourceId, r.outgoingId])).size, 12);
    assert.equal(await page.locator('tbody .checked').count(), 6);
    assert.equal(await page.locator('ol li.finished').count(), 6);
    assert.ok(await page.getByText('保存本次报告').isVisible());
    const download = await api('result.json');
    assert.match(download.headers.get('content-disposition'), /^attachment/);
    assert.deepEqual(await download.json(), {
      ...completed,
      ...identity,
    });
    const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#export').click()]);
    assert.equal(await file.failure(), null);
    assert.match(file.suggestedFilename(), /^DouShanLuma-check-\d+\.json$/);
    assert.deepEqual(JSON.parse(await readFile(await file.path(), 'utf8')), {
      ...completed,
      ...identity,
    });
    await file.delete();
    assert.equal((await api('run', valid)).status, 409);
    output.runs.push(completed);
    ok(
      n === 1
        ? 'Delayed pane, restart, missing contact, duplicates, six verified receipts, browser refresh and export'
        : 'Second run with no injected latency and new empty data',
    );
    if (n === 1) {
      await screenshot('passed');
      await fit();
      await page.setViewportSize({ width: 390, height: 844 });
      await screenshot('mobile');
    }
  }
  await page.locator('#close').click();
  await page.getByText('已退出', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  assert.deepEqual(otherOrigins, []);
  await done(a);
  ok('Clean exit, 12 viewport widths, no external requests or page errors');
  Object.assign(output, {
    checked: new Date().toISOString(),
    externalRequests: otherOrigins.length,
    widths: 12,
    verifiedStaticResponses: assets.size,
    browserDownloads: 2,
    result: 'pass',
  });
  await writeFile(join(reportDir, 'switch-check.json'), JSON.stringify(output, null, 2) + '\n');
} finally {
  await browser?.close();
  await finish(a).catch(() => {});
}
