// Optional smoke test against the resident service. No new tests, selections,
// incoming history, message output, screenshots, browser profile or POST requests.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: process.env.DSL_PORT || '17631' },
    browser: { type: 'boolean', default: false },
    'require-writable': { type: 'boolean', default: false },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('invalid port');
const origin = 'http://127.0.0.1:' + port;
async function check(path, status = 200, headers = {}) {
  const response = await fetch(origin + path, {
    headers: { 'X-DSL-Local': '1', ...headers },
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  });
  assert.equal(response.status, status, 'unexpected HTTP response on ' + path.split('?')[0]);
  if (status === 200) return response.json();
  await response.body?.cancel();
  return status;
}

async function render() {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({
    executablePath:
      process.env.DSL_BROWSER ||
      join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update'],
  });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1280, height: 840 } });
    let errors = 0, nonGet = 0, blockedExternal = 0, loadedExternal = 0;
    // Count additions from browser or desktop software without logging any URLs.
    // Only GET requests to the local origin may leave the isolated page.
    page.on('response', (r) => {
      if (new URL(r.url()).origin !== origin) loadedExternal++;
    });
    page.on('pageerror', () => errors++);
    await page.route('**/*', async (route) => {
      const req = route.request();
      if (req.method() === 'GET' && new URL(req.url()).origin === origin) return route.continue();
      if (req.method() !== 'GET') nonGet++;
      if (new URL(req.url()).origin !== origin) blockedExternal++;
      return route.abort();
    });
    const snapshot = page.waitForResponse((r) => r.url() === origin + '/api/test', { timeout: 12000 });
    const response = await page.goto(origin + '/test', { timeout: 12000 });
    assert.equal(response?.status(), 200);
    const { contacts, session } = await (await snapshot).json();
    const active = !!session?.active;
    if (active) {
      await page.locator('#test-run-title').waitFor({ timeout: 8000 });
    } else if (contacts.length) {
      await page.locator('.test-people input').first().waitFor({ state: 'attached', timeout: 8000 });
      const enabled = await page.locator('.test-people input').evaluateAll((nodes) =>
        nodes.map((n) => !n.disabled),
      );
      assert.deepEqual(enabled, contacts.map((c) => !!c.writable), 'the UI and test preflight disagree');
      assert.ok(await page.locator('.test-start button').isDisabled(), 'can start without a contact');
    } else {
      await page.locator('.test-empty').waitFor({ timeout: 8000 });
    }
    const widths = [1280, 680, 390, 320];
    for (const width of widths) {
      await page.setViewportSize({ width, height: 800 });
      const fits = await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        return document.documentElement.scrollWidth <= innerWidth + 1;
      });
      assert.ok(fits, 'horizontal overflow at ' + width);
    }
    assert.equal(errors, 0, 'page errors');
    assert.equal(nonGet, 0, 'requests other than GET');
    assert.equal(loadedExternal, 0, 'received data from another origin');
    return { status: response.status(), active, contacts: contacts.length,
      selectable: contacts.filter((c) => c.writable).length, widths, errors, nonGet, blockedExternal, loadedExternal };
  } finally {
    await browser.close();
  }
}

const health = await check('/api/reliability');
const test = await check('/api/test');
const tail = await check('/api/inbox');
assert.ok(Number.isSafeInteger(tail.cursor) && tail.cursor >= 0);
assert.equal(tail.items.length, 0, 'first connection should skip history');
const start = performance.now();
const next = await check('/api/inbox?limit=1&waitMs=1200&after=' + tail.cursor);
const waitMs = Math.round(performance.now() - start);
assert.ok(Number.isSafeInteger(next.cursor) && next.cursor >= tail.cursor);
assert.ok(next.items.length <= 1);
if (!next.items.length) assert.ok(waitMs >= 1100, 'empty long poll returned too early');
const noHeader = await fetch(origin + '/api/inbox', {
  signal: AbortSignal.timeout(5000),
  redirect: 'error',
});
await noHeader.body?.cancel();
assert.equal(noHeader.status, 403);
const unexpectedOrigin = await check('/api/inbox', 403, { Origin: 'https://other.invalid' });
const writable = test.contacts.filter((c) => c.writable);
const page = values.browser ? await render() : undefined;
console.log(JSON.stringify({
  observedUtc: new Date().toISOString(), version: test.version, port,
  mode: health.mode, detail: health.detail, heartbeatAgeMs: health.heartbeatAgeMs,
  workerRestarts: health.workerRestarts, coreRestarts: health.coreRestarts,
  working: health.working, pending: health.pending, unknown: health.unknown,
  contacts: test.contacts.length, writable: writable.length,
  backgroundWritable: writable.filter((c) => c.background).length,
  testActive: !!test.session?.active,
  inbox: { initialItems: tail.items.length, newItems: next.items.length, waitMs,
    missingHeader: noHeader.status, unexpectedOrigin }, page,
}, null, 2));
if (values['require-writable'] && !writable.length) process.exitCode = 2;
