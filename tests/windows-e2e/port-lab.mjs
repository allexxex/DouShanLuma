// All test messages are created in a private synthetic Windows process.
// Never attach to a known port or read a regular chat profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const root = resolve(process.argv[2]), out = resolve(process.argv[3]);
await mkdir(out, { recursive: true });
const digest = b => createHash('sha256').update(b).digest('hex');
const marker = await readFile(join(root, 'lab/release.json'));
const build = JSON.parse(String(marker).replace(/^\uFEFF/, ''));
const launcher = join(root, 'DouShanLuma.Lab.exe');
assert.equal(build.kind, 'isolated-port-lab');
const record = {
  version: build.version, runtime: build.runtime, selfCheck: build.selfCheck, worker: build.worker,
  core: build.core, releaseSha256: digest(marker), launcherSha256: digest(await readFile(launcher)),
  isolated: true, started: new Date().toISOString(), tests: [], screens: [], blocked: [], instances: 0,
};
const pass = message => { record.tests.push(message); console.log('PASS', message); };
async function launch() {
  const child = spawn(launcher, ['--serve-only'], {
    cwd: root, stdio: ['ignore','pipe','inherit'], windowsHide: true,
    env: { ...process.env, DSL_PORT: '17631', DSL_HOME: 'ignore-test-environment', DSL_SYNTHETIC_EMPTY_HOME: '1' },
  });
  const exit = new Promise(done => child.once('exit', done));
  const lines = createInterface({ input: child.stdout });
  const url = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(50000) }).then(([s]) => s),
    exit.then(code => { throw Error('App exited on launch ' + code); }),
  ]);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.ok(![17631, 17632].includes(+new URL(url).port));
  let instance;
  async function raw(path, data, headers) {
    const res = await fetch(url + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { 'X-DSL-Local': '1', ...(instance ? { 'X-DSL-Instance': instance } : {}),
        ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
      redirect: 'error', signal: AbortSignal.timeout(70000),
    });
    assert.equal(res.headers.get('x-dsl-mode'), 'isolated-lab');
    return { status: res.status, value: await res.json() };
  }
  async function api(path, data, headers) {
    const { status, value } = await raw(path, data, headers);
    assert.ok(status >= 200 && status < 300, path + ' ' + status + ' ' + value.error);
    return value;
  }
  const state = () => api('lab/state');
  const initial = await state();
  assert.ok(initial.synthetic && initial.stage === 'ready');
  assert.deepEqual(initial.contacts, ['Alice', 'Bob', 'Cara']);
  assert.equal(initial.submitted + initial.confirmed + initial.received + initial.clicks + initial.inputs, 0);
  assert.equal(initial.version, build.version);
  assert.match(initial.instance, /^[a-f0-9-]{36}$/);
  instance = initial.instance;
  const ended = async () => assert.equal(await Promise.race([exit, pause(14000, -1, { ref: false })]), 0);
  const close = async () => { await api('lab/close', {}); await ended(); };
  record.instances++;
  return { url, instance, api, raw, state, ended, close };
}
const app = await launch();
const { url, api, raw, state } = app;
const command = (name, data = {}) => api('lab/' + name, { requestId: randomUUID(), ...data });
const deliver = (uids, text, auto = false) => command('deliver', { uids, text, auto });
async function until(label, test, ms = 48000) {
  let s;
  const start = performance.now();
  while (performance.now() - start < ms) {
    s = await state();
    assert.equal(s.synthetic, true);
    assert.notEqual(s.stage, 'unavailable', label);
    if (test(s)) return s;
    await pause(175);
  }
  throw Error('Timed out ' + label + ': ' + JSON.stringify({ ...s, instance: undefined }).slice(0, 1300));
}
function keys(s) { return s.rows.map(r => [r.uid, r.id, r.jobId, r.outgoingId, r.state]); }
async function confirmed(n, accepted = n) {
  const s = await until('confirmed ' + n, s => s.stage === 'ready' && s.checked
    && s.received === accepted && s.confirmed === n && s.canRestart);
  assert.equal(s.clicks, n);
  assert.equal(s.inputs, n);
  assert.equal(new Set(s.rows.map(r => r.id)).size, accepted);
  const sent = s.rows.filter(r => r.state === 'sent');
  assert.equal(new Set(sent.map(r => r.jobId)).size, n);
  assert.equal(new Set(sent.map(r => r.outgoingId)).size, n);
  for (const r of sent) {
    const receipt = await api('api/outbox/' + r.jobId);
    assert.deepEqual([receipt.uid, receipt.sourceId, receipt.outgoingId, receipt.state],
      [r.uid, r.id, r.outgoingId, 'sent']);
  }
  return s;
}
async function deny(path, value, expected, headers) {
  const { status } = await raw(path, value, headers);
  assert.equal(status, expected, path);
  record.blocked.push({ path, expected });
}

if (process.argv[4] === '--single-burst') {
  // One target throughout. Submit each burst without waiting for individual
  // receipts. Exercise separate sources and deliberately duplicate requests.
  try {
    await command('select', { uid: 2 });
    const timings = [];
    let prior = [], count = 0, replayed = 0, limited = false;
    for (const texts of [
      ['连发 1', '连发 2', '连发 3'],
      ['完全相同', '完全相同', '完全相同'],
      ['独立来源 1', '独立来源 2', '独立来源 3'],
      ['重启以后再发'],
    ]) {
      const manual = count === 6, started = performance.now();
      const actions = [];
      for (const text of texts) await deliver([1], text, !manual);
      const total = count + texts.length;
      if (manual) {
        const queued = await until('three pending sources', s => s.received === total);
        for (const row of queued.rows.slice(count)) {
          assert.equal(row.uid, 1);
          const path = 'api/messages/' + row.id + '/reply';
          const payload = { uid: 1, text: '手动连发 ' + row.text };
          const [job, copy] = await Promise.all([api(path, payload), api(path, payload)]);
          assert.equal(job.id, copy.id);
          replayed++;
          actions.push({ path, payload, id: job.id });
        }
      }
      const queuedMs = Math.round(performance.now() - started);
      await until('all single-conversation receipts', s => {
        limited ||= s.rows.some(row => row.rateLimited);
        return s.confirmed === total && s.checked;
      }, 105000);
      const result = await confirmed(total);
      assert.deepEqual(keys(result).slice(0, count), prior);
      const batch = result.rows.slice(count);
      assert.deepEqual(batch.map(r => r.text), texts);
      assert.ok(batch.every(r => r.uid === 1));
      assert.deepEqual(batch.map(r => r.reply), texts.map(t => (manual ? '手动连发 ' : '收到，Alice · ') + t));
      assert.ok(result.rows.every((r, i, rows) => !i || r.outgoingId > rows[i - 1].outgoingId));
      prior = keys(result);
      count = total;
      timings.push({ total, queuedMs, confirmedMs: Math.round(performance.now() - started) });
      if (count === 6 || count === 9) {
        await command('restart');
        for (const { path, payload, id } of actions) {
          assert.equal((await api(path, payload)).id, id);
          replayed++;
        }
        assert.deepEqual(keys(await confirmed(total)), prior);
      }
      pass('one conversation, ordered distinct receipts after ' + count + ' messages');
    }
    const final = await confirmed(10);
    assert.equal(final.restarts, 2);
    assert.equal(replayed, 6);
    assert.ok(final.switches >= 1);
    Object.assign(record, { result: 'pass', ended: new Date().toISOString(), limited,
      contactsUsed: 1, received: final.received, confirmed: final.confirmed, clicks: final.clicks,
      inputs: final.inputs, restarts: final.restarts, switches: final.switches, replayed, timings });
    await writeFile(join(out, 'single-burst.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  } finally { await app.close(); }
} else if (process.argv[4] === '--burst') {
  try {
    const batches = [];
    let limited = false, previous = [];
    for (let round = 0; round < 8; round++) {
      const text = '同文测试 / ' + round % 2;
      for (const order of [[3,1,2],[2,3,1],[1,3,2],[2,1,3]]) {
        await deliver(order, text, true);
        await pause(125);
      }
      const total = (round + 1) * 12;
      await until('queued repeated messages ' + total, s => {
        limited ||= s.rows.some(r => r.rateLimited);
        return s.checked && s.confirmed === total;
      }, 95000);
      const s = await confirmed(total);
      assert.deepEqual(keys(s).slice(0, total - 12), previous);
      const fresh = s.rows.slice(-12);
      for (const uid of [1,2,3]) {
        const sameSender = fresh.filter(r => r.uid === uid);
        assert.equal(sameSender.length, 4);
        for (const r of sameSender) {
          assert.equal(r.text, text);
          assert.equal(r.reply, '收到，' + s.contacts[uid - 1] + ' · ' + text);
        }
      }
      previous = keys(s);
      if (round === 2 || round === 5) {
        await command('restart');
        assert.deepEqual(keys(await confirmed(total)), previous);
      }
      batches.push({ received: s.received, confirmed: s.confirmed, inputs: s.inputs,
        clicks: s.clicks, switches: s.switches, restarts: s.restarts, seconds: Math.round((Date.now() - Date.parse(record.started)) / 1000) });
      console.log('PASS burst', total, 'sent, restart count', s.restarts, 'rate limit observed', limited);
    }
    await deny('lab/deliver', { requestId: randomUUID(), uids: [1], text: 'beyond capacity', auto: true }, 409);
    const s = await confirmed(96);
    assert.equal(s.restarts, 2);
    assert.equal(s.capacity, s.submitted);
    Object.assign(record, { result: 'pass', ended: new Date().toISOString(), limited, received: s.received,
      confirmed: s.confirmed, clicks: s.clicks, inputs: s.inputs, switches: s.switches, restarts: s.restarts, batches });
    await writeFile(join(out, 'port-lab-burst.json'), JSON.stringify(record, null, 2) + '\n');
  } finally { await app.close(); }
} else await regular();

async function regular() {
  let browser, closed = false;
  try {
    const second = await launch();
    try {
      assert.notEqual(url, second.url);
      assert.notEqual(app.instance, second.instance);
      const req = { requestId: randomUUID(), uid: 1 };
      assert.equal((await second.raw('lab/select', req, { 'X-DSL-Instance': app.instance })).status, 409);
      assert.equal((await second.state()).submitted, 0);
      const reading = second.raw('api/inbox?after=0&waitMs=20000');
      await pause(300);
      await second.api('lab/close', {});
      assert.equal((await reading).status, 503);
    } finally { await second.ended(); }
    pass('separate ports and instance IDs, shutdown interrupts an idle long poll');
    await deny('api/inbox', undefined, 403, { 'X-DSL-Local': '0' });
    await deny('api/health', undefined, 403, { Origin: 'http://example.invalid' });
    await deny('api/settings', undefined, 404);
    await deny('api/chats', {}, 404);
    await deny('api/test', { uids: [1] }, 403, { 'X-DSL-Local': '0' });
    await deny('lab/close', {}, 409, { 'X-DSL-Instance': 'wrong-instance' });
    const bad = { requestId: randomUUID(), uids: [4], text: 'test', auto: true };
    await deny('lab/deliver', bad, 400);
    await deny('lab/deliver', { ...bad, requestId: randomUUID(), uids: [1], text: 'a\nb' }, 400);
    await deny('lab/deliver', { ...bad, requestId: randomUUID(), uids: [1], title: 'other' }, 400);
    assert.equal((await state()).submitted, 0);
    pass('local header, origin, controls and three synthetic recipients only');

    browser = await chromium.launch({
      executablePath: process.env.DSL_BROWSER || join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
      headless: true, args: ['--disable-background-networking', '--disable-component-update', '--disable-gpu'],
    });
    const page = await browser.newPage({ viewport: { width: 1300, height: 960 }, serviceWorkers: 'block' });
    const errors = [], otherOrigins = [];
    page.on('pageerror', e => errors.push(e.message));
    const files = new Map();
    for (const name of ['page.html', 'view.js', 'view.css']) {
      const path = url + (name === 'page.html' ? '' : name);
      const res = await fetch(path, { redirect: 'error' });
      const body = Buffer.from(await res.arrayBuffer());
      assert.equal(digest(body), build.files[name]);
      assert.match(res.headers.get('content-security-policy'), /connect-src 'self'/);
      files.set(path, { body, status: 200, headers: Object.fromEntries(
        [...res.headers].filter(([k]) => !['connection', 'keep-alive', 'transfer-encoding'].includes(k))) });
    }
    await page.route('**/*', r => {
      const path = r.request().url();
      if (files.has(path)) return r.fulfill(files.get(path));
      if (path.startsWith(url)) return r.continue();
      otherOrigins.push(new URL(path).origin);
      return r.abort();
    });
    const count = async n => page.waitForFunction(v => document.getElementById('confirmed').textContent === String(v), n);
    const shot = async key => {
      await page.screenshot({ path: join(out, key + '.png'), fullPage: true });
      record.screens.push(key);
    };
    const fit = async () => {
      for (const width of record.widths) {
        await page.setViewportSize({ width, height: 912 });
        const excess = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth,
          ...Array.from(document.querySelectorAll('.row,.panel,.people span,button,dialog[open],pre'),
            e => e.clientWidth ? e.scrollWidth - e.clientWidth : 0)));
        assert.ok(excess <= 2, 'Overflow ' + excess + ' at width ' + width);
      }
      await page.setViewportSize({ width: 1300, height: 960 });
    };
    record.widths = [1480, 1280, 1080, 1024, 940, 850, 831, 830, 768, 681, 680, 520, 414, 390, 360, 320];
    await page.goto(url);
    await page.waitForFunction(() => !document.getElementById('one').disabled);
    await fit();
    await shot('ready');
    await page.selectOption('#selected', '2');
    await until('open Bob', s => s.active === 2);
    await page.click('#all');
    const first = await confirmed(3);
    assert.equal(new Set(first.rows.map(r => r.text)).size, 1);
    assert.ok(first.rows.every(r => r.openAtArrival === 2));
    assert.deepEqual(first.rows.map(r => r.uid).sort(), [1, 2, 3]);
    for (const r of first.rows) assert.equal(r.reply, '收到，' + first.contacts[r.uid - 1] + ' · ' + r.text);
    await count(3);
    await shot('three');
    await fit();
    await page.setViewportSize({ width: 390, height: 825 });
    await shot('mobile');
    await page.setViewportSize({ width: 1300, height: 960 });
    await page.locator('.detail button').first().click();
    assert.match(await page.textContent('#dialogBody'), /outgoingId/);
    await page.click('#dismiss');
    await page.click('#reboot');
    await until('restart', s => s.restarts === 1 && s.stage === 'ready');
    assert.deepEqual(keys(await confirmed(3)), keys(first));
    await page.waitForFunction(() => !document.getElementById('hidden').disabled);
    pass('three simultaneous same-body inputs and correct recipients across restart');
    await page.selectOption('#hidden', '1');
    await until('hide Alice', s => s.hidden === 1);
    await page.click('#all');
    const two = await until('Bob and Cara', s => s.confirmed === 5 && s.received === 5 && s.pending.length === 1);
    assert.equal(two.pending[0].uid, 1);
    assert.equal(two.canRestart, false);
    await deny('lab/restart', { requestId: randomUUID() }, 409);
    await page.waitForFunction(() => document.getElementById('hidden').value === '1');
    await count(5);
    await shot('hidden');
    await page.selectOption('#hidden', '0');
    const six = await confirmed(6);
    assert.equal(six.rows.at(-1).uid, 1);
    for (const uid of [1,2,3]) assert.equal(six.rows.filter(r => r.uid === uid).length, 2);
    pass('a hidden sender does not block the other two and is recovered once');

    await page.click('#example');
    await fit();
    await shot('example');
    await page.locator('#actions .primary').click();
    await page.reload();
    await page.waitForFunction(() => !document.getElementById('one').disabled);
    assert.equal(await page.isChecked('#auto'), false);
    const sample = spawn(join(root,'engine/runtime/node.exe'), [join(root,'lab/example.mjs'),new URL(url).port],
      { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    const sampleExit = once(sample, 'exit');
    const sampleLines = createInterface({ input: sample.stdout })[Symbol.asyncIterator]();
    assert.match((await sampleLines.next()).value, /已就绪/);
    await page.locator('input[name=uid][value="3"]').check();
    await page.fill('#message', '一条新来信 · 例子');
    await page.click('#one');
    const response = JSON.parse((await sampleLines.next()).value);
    const result = JSON.parse((await sampleLines.next()).value);
    assert.equal((await sampleExit)[0], 0);
    const seven = await confirmed(7);
    const r = seven.rows.at(-1);
    assert.deepEqual(response, { uid: 3, sourceId: r.id, jobId: r.jobId });
    assert.deepEqual(result, { state: 'sent', outgoingId: r.outgoingId });
    pass('bundled example skips old messages, replies to one new source and checks its receipt');

    await page.locator('input[name=uid][value="1"]').check();
    const literal = '原样显示 <strong>文本</strong> & 🍵';
    await page.fill('#message', literal);
    await page.click('#one');
    await page.click('[data-filter=waiting]');
    const row = page.locator('[data-reply]').first();
    await row.waitFor();
    assert.equal(await page.locator('.row .text').first().textContent(), literal);
    await row.click();
    await page.fill('#draft', '人工回复已确认');
    await page.locator('#actions .primary').click();
    const eight = await confirmed(8);
    assert.equal(eight.rows.at(-1).reply, '人工回复已确认');
    await page.click('[data-filter=all]');
    pass('manual reply to a selected source and literal rendering');

    const cursor = (await api('api/inbox')).cursor;
    const next = api('api/inbox?after=' + cursor + '&waitMs=14000&uid=2');
    const request = { requestId: randomUUID(), uids: [2], text: '重复提交', auto: false };
    const [one, again] = await Promise.all([api('lab/deliver', request), api('lab/deliver', request)]);
    assert.deepEqual(one, again);
    await deny('lab/deliver', { ...request, text:'changed' }, 409);
    const arrival = (await next).items[0];
    assert.equal(arrival.uid, 2);
    const path = 'api/messages/' + arrival.id + '/reply', reply = { uid: 2, text: '同一条只回复一次' };
    await deny(path, { ...reply, uid: 3 }, 403);
    const [job, duplicate] = await Promise.all([api(path, reply), api(path, reply)]);
    assert.equal(job.id, duplicate.id);
    const nine = await confirmed(9);
    await deny(path, { ...reply, text: '冲突回复' }, 409);
    await command('restart');
    assert.equal((await api(path, reply)).id, job.id);
    assert.deepEqual(keys(await confirmed(9)), keys(nine));
    assert.equal((await api('api/inbox?after=' + arrival.id + '&waitMs=200')).items.length, 0);
    pass('long poll, wrong recipient blocked, repeated request and HTTP reply stay idempotent across restart');

    const run = await api('api/test', { uids: [1, 2, 3], rounds: 1 });
    const code = uid => run.items.find(x => x.uid === uid).code;
    await deliver([2], code(1));
    await deliver([1], code(1));
    await deliver([3], code(3));
    await deliver([2], code(2));
    await deliver([1], code(1));
    const final = await confirmed(12, 14);
    assert.equal(final.rows.filter(r => r.flow === 'test_ignored').length, 2);
    assert.equal((await api('api/test/' + run.id)).confirmed, 3);
    const stop = await api('api/test', { uids: [3] });
    await api('api/test/' + stop.id + '/stop', {});
    assert.equal((await api('api/test/' + stop.id)).active, false);
    pass('real test API routes in isolation, wrong-sender and repeated codes ignored');

    await count(12);
    await page.click('[data-filter=sent]');
    await page.waitForFunction(() => document.querySelectorAll('.row').length === 12);
    await fit();
    await shot('receipts');
    const download = page.waitForEvent('download');
    await page.click('#download');
    const exported = JSON.parse(await readFile(await (await download).path(), 'utf8'));
    assert.equal(exported.receipts.length, 14);
    assert.equal(exported.checked, true);
    assert.equal(exported.confirmed, 12);
    assert.ok(!JSON.stringify(exported).includes(literal) && !JSON.stringify(exported).includes(run.id));
    for (const receipt of exported.receipts)
      assert.deepEqual(Object.keys(receipt).sort(), ['jobId', 'openAtArrival', 'outgoingId', 'sourceId', 'state', 'uid']);
    await page.click('#exit');
    await page.locator('#actions .primary').click();
    await page.locator('#end').waitFor();
    await app.ended();
    closed = true;
    assert.deepEqual(errors, []);
    assert.deepEqual(otherOrigins, []);
    pass('offline page, responsive layouts, redacted export and graceful exit');
    Object.assign(record, { result:'pass', ended:new Date().toISOString(), external:otherOrigins.length,
      errors, restarts:final.restarts, clicks:final.clicks, inputs:final.inputs, switches:final.switches,
      received:final.received, confirmed:final.confirmed, ignored:2, checked:final.checked,
      receipts:exported.receipts });
    await writeFile(join(out,'port-lab.json'), JSON.stringify(record, null, 2) + '\n');
  } finally {
    await browser?.close();
    if (!closed) await app.close().catch(e => console.warn('Cleanup', e.message));
  }
}
