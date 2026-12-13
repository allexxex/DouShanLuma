// Real Core, worker thread, visible driver, ledgers and authenticated pipe.
// The official window is replaced by synthetic MSAA objects, including its
// accessible editor and keyboard. Production selectors and verification run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { WebSocketServer } from 'ws';
import { testHome } from './test-home.mjs';

await using home = await testHome('e2e');
await writeFile(join(home.path, 'synthetic-window.flag'), 'synthetic only');
const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));
const env = { ...process.env, DSL_HOME: home.path, DSL_PORT: String(port) };
const root = process.env.DSL_PACKAGE || process.cwd();
const runtime = process.env.DSL_PACKAGE ? join(root, 'runtime/node.exe') : process.execPath;
const receipts = process.argv.includes('--receipt-check');
const exitQueue = process.argv.includes('--exit-queue');
const heldReceipt = process.argv.includes('--slow-receipts');
assert.ok(!heldReceipt || (!exitQueue && !process.argv.includes('--exit-race')), 'Choose one shutdown scenario');
const exitRace = exitQueue || heldReceipt || process.argv.includes('--exit-race');
const reentry = process.argv.includes('--reentry');
const withBot = process.argv.includes('--visible-astrbot');
const upgrade = process.argv.includes('--upgrade-from');
if (upgrade) {
  assert.ok(reentry && process.env.DSL_PACKAGE && process.env.DSL_OLD_PACKAGE && process.env.DSL_OLD_DRIVER,
    'Use --upgrade-from with --reentry and extracted, verified old and new packages and the old visible driver');
  assert.notEqual(resolve(process.env.DSL_OLD_PACKAGE), resolve(root));
}
assert.ok([reentry, withBot, receipts, exitRace].filter(Boolean).length <= 1, 'Choose one dedicated scenario');
const modelBurst = process.argv.includes('--model-burst');
const modelSoak = process.argv.includes('--model-soak');
assert.ok(!modelSoak || (withBot && !modelBurst && !env.DSL_MODEL_URL), 'Use --model-soak with the supervised local model only');
assert.ok(!modelBurst || withBot, 'Run --model-burst with --visible-astrbot');
const testBin = resolve(
  ((reentry || withBot || receipts || exitRace) && process.env.DSL_E2E_BIN) || 'tests/windows-e2e/visible-driver/bin/Release/net10.0-windows',
);
const driverDir = join(home.path, 'simulation');
await cp(testBin, driverDir, { recursive: true });
const assembly = join(driverDir, 'DouShanLuma.Agent.dll');
if (process.env.DSL_PACKAGE) await cp(join(root, 'DouShanLuma.Agent.dll'), assembly);
const driver = join(driverDir, 'DouShanLuma.VisibleTests.exe');
// Normal bot restarts go through the packaged ServiceChild, including its
// bounded exit request. The crash and deliberately lost-result cases keep
// abrupt process termination to exercise recovery independently.
const superviseCore = exitRace || (withBot && !modelBurst);
if (superviseCore) {
  for (const [from, to] of [[runtime, 'runtime/node.exe'], [join(root, 'dist/server.cjs'), 'dist/server.cjs']])
    await cp(from, join(driverDir, to), { force: false, errorOnExist: true });
}
const url = 'http://127.0.0.1:' + port;
const passed = [];
const summary = {
  suite: 'Windows server, visible routing, test interface and local HTTP',
  isolated: true,
  packaged: !!process.env.DSL_PACKAGE,
  workerSHA256: createHash('sha256')
    .update(await readFile(assembly))
    .digest('hex'),
  syntheticWindow: true,
  editor: 'MSAA composer, synthetic accessible objects and keyboard',
  passed,
};
// Only the first launch uses the earlier runtime. Both versions see the same
// generated history and databases. No previous client data is copied here.
let previous;
if (upgrade) {
  const priorRoot = resolve(process.env.DSL_OLD_PACKAGE);
  const previousVersion = async (folder) => JSON.parse(
    (await readFile(join(folder, 'build-info.json'), 'utf8')).replace(/^\uFEFF/, ''),
  ).version;
  const version = await previousVersion(priorRoot);
  const target = await previousVersion(root);
  assert.ok(/^\d+\.\d+\.\d+$/.test(version) && version !== target);
  const dir = join(home.path, 'previous-simulation');
  await cp(resolve(process.env.DSL_OLD_DRIVER), dir, { recursive: true });
  const workerDll = join(dir, 'DouShanLuma.Agent.dll');
  await cp(join(priorRoot, 'DouShanLuma.Agent.dll'), workerDll);
  const checksum = async (p) => createHash('sha256').update(await readFile(p)).digest('hex');
  previous = {
    root: priorRoot, runtime: join(priorRoot, 'runtime/node.exe'), driver: join(dir, 'DouShanLuma.VisibleTests.exe'),
  };
  summary.upgrade = {
    version, target, workerSHA256: await checksum(workerDll),
    coreSHA256: await checksum(join(priorRoot, 'dist/server.cjs')), nodeSHA256: await checksum(previous.runtime),
  };
}
const out = process.env.DSL_TEST_REPORT
  ? resolve(process.env.DSL_TEST_REPORT, '..')
  : resolve('artifacts/tests');
await mkdir(out, { recursive: true });
const report = process.env.DSL_TEST_REPORT || join(out,
  heldReceipt ? 'desktop-slow-receipts.json'
    : exitQueue ? 'desktop-exit-queue.json'
    : exitRace ? 'desktop-exit-race.json'
    : upgrade ? 'desktop-upgrade.json'
    : receipts ? 'desktop-receipt-check.json'
    : reentry ? 'desktop-reentry.json'
    : modelSoak ? 'desktop-astrbot-soak.json'
    : modelBurst ? 'desktop-astrbot-burst.json'
    : withBot ? 'desktop-astrbot.json' : 'desktop-server.json');
let core, worker, lines, browser, bridge, finishCore;
const errors = [];
const ok = (name) => {
  passed.push(name);
  console.log('PASS', name);
};
const deadline = async (promise, message, ms = 10000) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
async function until(name, predicate, ms = 17000) {
  for (const start = Date.now(); Date.now() - start < ms; ) {
    const v = await predicate();
    if (v) return v;
    await sleep(110);
  }
  throw Error('Timed out: ' + name);
}
async function raw(path, body, verb, headers) {
  return fetch(url + '/api/' + path, {
    method: verb || (body ? 'POST' : 'GET'),
    headers: { 'X-DSL-Local': '1', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(23000),
  });
}
async function api(path, body, verb) {
  const res = await raw(path, body, verb);
  const json = await res.json();
  assert.ok(res.ok, path + ' ' + res.status + ' ' + JSON.stringify(json));
  return json;
}
async function line() {
  const value = await deadline(lines.next(), 'fixture pipe stalled');
  assert.ok(!value.done, 'synthetic client exited');
  return JSON.parse(value.value);
}
async function command(op, data = {}) {
  worker.stdin.write(JSON.stringify({ op, ...data }) + '\n');
  return line();
}
const incoming = (...messages) =>
  command('in', { messages: messages.map(([title, text]) => ({ title, text })) });
async function start(emptyHome = false) {
  const current = previous ?? { root, runtime, driver };
  previous = undefined;
  const workerEnv = {
    ...env, DSL_SYNTHETIC_SIX: '0', DSL_SYNTHETIC_MSAA: withBot || receipts || exitRace ? '1' : '0',
    DSL_SYNTHETIC_EXIT: exitRace ? '1' : '0',
    DSL_SYNTHETIC_EMPTY_HOME: emptyHome ? '1' : '0',
  };
  worker = spawn(current.driver, ['--pipe-fixture'], {
    env: workerEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  });
  lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
  assert.equal((await line()).ready, true);
  if (superviseCore) {
    const owner = spawn(current.driver, ['--supervised-core'], {
      env, cwd: driverDir, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    });
    let output = '';
    owner.stdout.setEncoding('utf8').on('data', (part) => { output += part; });
    const closed = once(owner, 'close');
    finishCore = async () => {
      if (owner.exitCode === null && owner.signalCode === null) owner.stdin.end('finish\n');
      try {
        const [code] = await deadline(closed, 'supervised Core did not shut down', 8500);
        assert.equal(code, 0, 'Windows Core supervisor exited abnormally');
        const result = JSON.parse(output);
        if (!modelSoak) (summary.cleanCoreExits ??= []).push(result);
        assert.deepEqual([result.pulsed, result.exitCode, result.starts], [true, 0, 1]);
        assert.ok(Number.isInteger(result.elapsedMs) && result.elapsedMs >= 0 && result.elapsedMs < 3500);
        if (modelSoak) {
          summary.normalExits++;
          summary.maxExitMs = Math.max(summary.maxExitMs, result.elapsedMs);
        }
      } finally {
        if (owner.exitCode === null && owner.signalCode === null) {
          owner.kill();
          await closed;
        }
      }
    };
  } else {
    core = spawn(current.runtime, [join(current.root, 'dist/server.cjs')], {
      env, cwd: current.root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
    });
  }
  await until('authenticated visible worker', async () => {
    try {
      const snap = await api('test');
      if (snap.contacts.length !== 3) return false;
      if (emptyHome)
        return !snap.online && snap.contacts.every((c) => !c.writable && c.detail === 'target_row_missing');
      return snap.online && snap.contacts.every((c) => c.writable);
    } catch {
      return false;
    }
  });
}
async function shutdown(onCoreExit) {
  const finish = finishCore;
  finishCore = undefined;
  let failure;
  if (finish) {
    try { await finish(); } catch (e) { failure = e; }
  }
  if (core?.exitCode === null && core.signalCode === null) {
    const close = once(core, 'exit');
    core.kill();
    await close;
  }
  if (onCoreExit) {
    try { await onCoreExit(worker); } catch (e) { failure ??= e; }
  }
  if (worker?.exitCode === null && worker.signalCode === null) {
    const close = once(worker, 'exit');
    try {
      await command('quit');
      await deadline(close, 'fixture refused shutdown', 3000);
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) {
        worker.kill();
        await close;
      }
    }
  }
  core = worker = lines = undefined;
  if (failure) throw failure;
}
const actions = (s) => s.items.map((i) => [i.uid, i.state, i.sourceId, i.jobId, i.outgoingId]);
async function runDesktopChecks() {
  await start();
  const snap = await api('test');
  const names = Object.fromEntries(snap.contacts.map((c) => [c.uid, c.name]));
  assert.deepEqual(names, { 1: 'Alice', 2: 'Bob', 3: 'Cara' });
  assert.equal((await api('health')).enabled, false);
  assert.equal((await fetch(url + '/api/inbox')).status, 403);
  assert.equal((await raw('test', { uids: [2] }, 'POST', { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await raw('test', { uids: [2], reply: 'unrestricted' })).status, 400);
  assert.equal((await raw('test', { uids: [44] })).status, 403);
  assert.equal((await api('test')).session, null);
  ok('authenticated production server, locked local endpoints, no unsolicited outgoing');
  browser = await chromium.launch({
    executablePath:
      process.env.DSL_BROWSER ||
      join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const screen = async (name) => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(out, 'desktop-test-' + name + '.png'), fullPage: true });
  };
  await page.goto(url + '/test');
  await page.getByRole('heading', { name: '收发测试' }).waitFor();
  await button('开始收发测试').waitFor();
  assert.equal(await button('开始收发测试').isDisabled(), true);
  await page.getByLabel('选择 Alice #1').check();
  assert.ok(await button('开始收发测试').isEnabled());
  await button('清空选择').click();
  assert.ok(await button('开始收发测试').isDisabled());
  await screen('preflight');
  for (const [id, name] of Object.entries(names)) await page.getByLabel('选择 ' + name + ' #' + id).check();
  await page.getByLabel('每人测试次数').selectOption('2');
  await button('开始收发测试').click();
  await button('停止测试').waitFor();
  const run = (await api('test')).session;
  assert.ok(run.active);
  assert.equal(new Set(run.items.map((i) => i.code)).size, 6);
  assert.equal((await raw('test', { uids: [1] })).status, 409);
  await screen('waiting');
  await page.setViewportSize({ width: 390, height: 820 });
  await screen('mobile');
  await page.setViewportSize({ width: 1280, height: 920 });
  const current = () => api('test/' + run.id);
  const batch = (n) => run.items.filter((i) => i.round === n).map((i) => [names[i.uid], i.code]);
  const first = batch(1),
    second = batch(2);
  await command('lag', { frames: 2 });
  const feed = api('inbox?after=0&waitMs=9500');
  await incoming(first[2], first[1], first[0], ['Bob', first[0][1]], first[0]);
  const stream = await feed;
  assert.ok(stream.items.length > 0);
  await until('three correct recipients', async () => (await current()).confirmed === 3);
  await until('each of the five inputs stored', async () => (await api('inbox?after=0')).items.length === 5);
  const partial = await current();
  const acks = await command('state');
  assert.equal(acks.clicks.length, 3);
  for (const i of partial.items.filter((i) => i.round === 1)) {
    assert.ok(i.sourceId && i.outgoingId && i.jobId && i.state === 'sent');
    assert.deepEqual(acks.replies[names[i.uid]], [i.reply]);
  }
  assert.equal((await api('inbox?after=0')).items.filter((i) => i.flow === 'test_ignored').length, 2);
  ok('Edge opened /test, issued six codes; three contacts replied once; wrong and duplicate codes ignored');
  await shutdown();
  await start();
  await page.reload();
  await button('停止测试').waitFor();
  assert.deepEqual(actions(await current()), actions(partial));
  assert.equal((await command('state')).clicks.length, 0);
  await command('open', { title: 'Bob' });
  await incoming(second[0], second[2], second[1]);
  await until('post-restart replies', async () => (await current()).confirmed === 6);
  const done = await current();
  assert.ok(!done.active);
  await page.getByRole('heading', { name: '全部收发成功' }).waitFor();
  await page.locator('progress[value="6"][max="6"]').waitFor();
  assert.equal(await page.locator('.test-time').count(), 6);
  await screen('confirmed');
  const currentWindow = await command('state');
  for (const [id, name] of Object.entries(names)) {
    assert.deepEqual(
      currentWindow.replies[name],
      done.items.filter((i) => i.uid === Number(id)).map((i) => i.reply),
    );
  }
  assert.equal(currentWindow.clicks.length, 3);
  summary.verifiedTestReplies = done.confirmed;
  ok('restarted Core, worker and ledger mid-test; restored original IDs and sent only three fresh replies');
  const cursor = (await api('inbox')).cursor;
  const next = api('inbox?after=' + cursor + '&uid=2&waitMs=8000');
  await incoming(['Bob', 'HTTP 接入测试']);
  const row = (await next).items[0];
  assert.deepEqual([row.uid, row.text, row.canReply], [2, 'HTTP 接入测试', true]);
  const endpoint = 'messages/' + row.id + '/reply';
  assert.equal((await raw(endpoint, { uid: 1, text: '错误收件人' })).status, 403);
  const [left, right] = await Promise.all([1, 2].map(() => api(endpoint, { uid: 2, text: '定向回复' })));
  assert.equal(left.id, right.id);
  await until('outbox confirmed', async () => (await api('outbox/' + left.id)).state === 'sent');
  const proof = await api('outbox/' + left.id);
  assert.ok(proof.outgoingId && proof.uid === 2 && proof.sourceId === row.id);
  assert.equal((await command('state')).replies.Bob.filter((x) => x === '定向回复').length, 1);
  const tail = await api('inbox?after=' + row.id + '&waitMs=150');
  assert.deepEqual(tail, { cursor: row.id, more: false, items: [] });
  ok(
    'HTTP long poll, cursor continuation, wrong recipient refusal, duplicate submission and delivery receipt',
  );
  const stop = await api('test', { uids: [1] });
  await button('停止测试').click();
  await until(
    'cancelled by browser',
    async () => (await api('test/' + stop.id)).items[0].state === 'cancelled',
  );
  await incoming(['Alice', stop.items[0].code]);
  await until(
    'cancelled code captured',
    async () => (await api('inbox?after=' + row.id)).items[0]?.flow === 'test_ignored',
  );
  assert.equal((await command('state')).clicks.length, 4);
  assert.deepEqual(errors, []);
  await browser.close();
  browser = null;
  ok('cancelled from Edge; subsequent code remained local with no send');
  const recovery = await api('test', { uids: [1, 2] });
  await command('interrupt', { title: 'Cara' });
  await incoming(['Alice', recovery.items[0].code]);
  const result = () => api('test/' + recovery.id);
  await until('unconfirmed click', async () => (await result()).items[0].state === 'unknown');
  const preflight = (await api('test')).contacts;
  const waitingReceipt = preflight.find((c) => c.uid === 1);
  assert.ok(!waitingReceipt.writable && waitingReceipt.detail === 'test_blocked_by_receipt');
  assert.ok(preflight.some((c) => c.uid === 2 && c.writable));
  await incoming(['Bob', recovery.items[1].code]);
  await until('unaffected Bob', async () => (await result()).items[1].state === 'sent', 12000);
  assert.equal((await result()).items[0].state, 'unknown');
  await until('only verified the missing receipt', async () => (await result()).confirmed === 2, 25000);
  const after = await command('state');
  assert.equal(after.clicks.length, 6);
  assert.equal(after.replies.Alice.filter((x) => x === recovery.items[0].reply).length, 1);
  ok('a lost receipt switched away after click; Bob continued while Alice reconciled without resending');
  const bridgeToken = randomBytes(24).toString('hex');
  bridge = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(bridge, 'listening');
  const events = [],
    answers = [];
  let client;
  bridge.on('connection', (ws, req) => {
    if (req.headers.authorization !== 'Bearer ' + bridgeToken) {
      ws.close();
      return;
    }
    client = ws;
    ws.on('message', (wire) => {
      const data = JSON.parse(wire);
      if (data.post_type === 'message') events.push(data);
      if (data.echo) answers.push(data);
    });
  });
  const settings = await api('settings');
  await api(
    'settings',
    {
      rules: { ...settings.rules, enabled: true, perMinute: 60 },
      network: {
        mode: 'reverse',
        url: 'ws://127.0.0.1:' + bridge.address().port + '/ws',
        token: bridgeToken,
      },
    },
    'PUT',
  );
  await until('connected to local OneBot', async () => (await api('health')).network.events);
  await command('lag', { frames: 1 });
  const rounds = process.argv.includes('--stress') ? 12 : 2;
  const startTime = Date.now();
  for (let n = 1; n <= rounds; n++) {
    const msg = '同文来信-' + n;
    const start = (n - 1) * 3;
    await incoming(['Cara', msg], ['Bob', msg], ['Alice', msg]);
    await until('all three events ' + n, () => events.length >= start + 3, 12000);
    const group = events.slice(start, start + 3);
    assert.deepEqual(group.map((m) => m.user_id).sort(), [1, 2, 3]);
    await command('open', { title: names[group[0].user_id] });
    for (const event of group.reverse()) {
      assert.equal(event.raw_message, msg);
      client.send(
        JSON.stringify({
          action: 'send_private_msg',
          echo: 'response-' + event.message_id,
          params: {
            user_id: event.user_id,
            message: [
              { type: 'reply', data: { id: event.message_id } },
              { type: 'text', data: { text: names[event.user_id] + ' 收到 ' + n } },
            ],
          },
        }),
      );
    }
    await until('three verified OneBot responses ' + n, () => answers.length >= start + 3, 18000);
    assert.ok(answers.slice(start).every((a) => a.status === 'ok' && a.data.message_id));
    const view = await command('state');
    for (const name of Object.values(names))
      assert.deepEqual(
        view.replies[name].slice(-n),
        Array.from({ length: n }, (_, k) => name + ' 收到 ' + (k + 1)),
      );
    assert.equal(view.clicks.length, 6 + 3 * n);
  }
  const complete = await command('state');
  summary.onebotReplies = rounds * 3;
  summary.onebotElapsedMs = Date.now() - startTime;
  summary.switchesAfterRestart = complete.switches;
  assert.equal(events.length, rounds * 3);
  assert.equal(new Set(events.map((m) => m.message_id)).size, rounds * 3);
  assert.equal(answers.length, rounds * 3);
  const metrics = (await api('health')).counts;
  assert.equal(metrics.sent, 9 + rounds * 3);
  assert.equal(metrics.failed + metrics.unknown, 0);
  ok(
    'three simultaneous identical inputs, reversed OneBot actions and deliberate changes of active chat, ' +
      rounds * 3 +
      ' verified replies',
  );
  // A model response may arrive while a minimized window or a missing
  // sidebar row makes an already-verified sender temporarily unavailable.
  const delayed = (m, text) =>
    client.send(
      JSON.stringify({
        action: 'send_private_msg',
        echo: 'delayed-' + m.message_id,
        params: {
          user_id: m.user_id,
          message: [
            { type: 'reply', data: { id: m.message_id } },
            { type: 'text', data: { text } },
          ],
        },
      }),
    );
  const waitAnswer = async (m) => {
    const action = await until('verified deferred OneBot action', () =>
      answers.find((a) => a.echo === 'delayed-' + m.message_id),
    );
    assert.equal(action.status, 'ok', action.message);
  };
  const original = events.length;
  await incoming(['Bob', '最小化前来信']);
  await until('reported before minimizing', () => events.length === original + 1);
  const bob = events[original];
  assert.equal(bob.user_id, 2);
  await command('minimize');
  await until('window temporarily unavailable', async () => !(await api('health')).online);
  delayed(bob, '恢复后答复乙');
  await until('held while minimized', async () => (await api('reliability')).pending === 1);
  assert.equal((await command('state')).clicks.length, complete.clicks.length);
  await command('restore');
  await waitAnswer(bob);
  assert.deepEqual((await command('state')).replies.Bob.slice(-1), ['恢复后答复乙']);
  await incoming(['Alice', '离开列表前来信']);
  await until('Alice delivered to OneBot', () => events.length === original + 2);
  const alice = events[original + 1];
  assert.equal(alice.user_id, 1);
  await command('open', { title: 'Cara' });
  await command('hide', { title: 'Alice' });
  await until(
    'Alice temporarily unavailable',
    async () => (await api('health')).chats.find((c) => c.uid === 1)?.delivery === 'pause',
  );
  delayed(alice, '返回后答复甲');
  await until('retained until the row returns', async () => (await api('reliability')).pending === 1);
  await incoming(['Cara', '其他人继续收发']);
  await until('Cara still receives while Alice waits', () => events.length === original + 3);
  const cara = events[original + 2];
  assert.equal(cara.user_id, 3);
  delayed(cara, '先回复丙');
  await waitAnswer(cara);
  assert.equal((await command('state')).clicks.length, complete.clicks.length + 2);
  assert.ok(!answers.some((a) => a.echo === 'delayed-' + alice.message_id));
  await command('hide', { title: '' });
  await waitAnswer(alice);
  const finalView = await command('state');
  assert.equal(finalView.clicks.length, complete.clicks.length + 3);
  for (const [name, text] of [
    ['Bob', '恢复后答复乙'],
    ['Alice', '返回后答复甲'],
    ['Cara', '先回复丙'],
  ])
    assert.deepEqual(finalView.replies[name].slice(-1), [text]);
  assert.equal((await api('reliability')).pending, 0);
  assert.equal(events.length, original + 3);
  assert.equal(answers.length, original + 3);
  summary.deferredScenarioReplies = 3;
  ok('delayed OneBot replies survive minimization and a missing row, freeing other contacts to reply first');
  // Deliberately freeze a header over another contact's old transcript
  // while the OneBot grant is live. The worker must not type, click,
  // advance a cursor or refuse the exact reply before the pane settles.
  await command('lag', { frames: 0 });
  await command('open', { title: 'Bob' });
  await incoming(['Bob', '切换前已授权']);
  await until('Bob received a grant', () => events.length === original + 4);
  const late = events.at(-1);
  assert.equal(late.user_id, 2);
  const freeze = (frames) => command('staleTranscript', { title: 'Bob', previous: 'Alice', frames });
  const beforeHold = await freeze(100);
  await until('waiting for a matching transcript', async () =>
    (await api('health')).chats.some(
      (c) => c.uid === 2 && c.detail === 'visible_history_changed' && c.delivery === 'pause',
    ),
  );
  delayed(late, '只给乙的延迟回复');
  await until('action accepted while waiting for a matching body', async () => {
    assert.ok(!answers.some((a) => a.echo === 'delayed-' + late.message_id));
    return (await api('reliability')).pending === 1;
  });
  const whileHeld = await command('state');
  assert.equal(whileHeld.inputs, beforeHold.inputs);
  assert.deepEqual(whileHeld.clicks, beforeHold.clicks);
  await freeze(0);
  await waitAnswer(late);
  const settled = await command('state');
  assert.equal(settled.inputs, beforeHold.inputs + 1);
  assert.deepEqual(settled.clicks.slice(beforeHold.clicks.length), [
    { title: 'Bob', text: '只给乙的延迟回复' },
  ]);
  assert.equal(events.length, original + 4);
  assert.equal(answers.length, original + 4);
  summary.staleTranscriptReplies = 1;
  ok('OneBot held a verified reply under the wrong body and then clicked Bob once');
  // A local consumer may have advanced its cursor by the time a contact
  // becomes temporarily unreachable. Keep the original source and route.
  await api('settings', { rules: { ...settings.rules, enabled: false, perMinute: 60 } }, 'PUT');
  await command('lag', { frames: 0 });
  const origin = (await api('inbox')).cursor;
  await incoming(['Alice', 'HTTP 等待窗口'], ['Bob', 'HTTP 其他人']);
  const originalRows = await until('two fresh local sources', async () => {
    const items = (await api('inbox?after=' + origin)).items;
    return items.length === 2 && items.every((m) => m.canReply) && items;
  });
  const a = originalRows.find((r) => r.uid === 1);
  const b = originalRows.find((r) => r.uid === 2);
  await command('open', { title: 'Bob' });
  await command('hide', { title: 'Alice' });
  await until('hidden Alice after inbound', async () =>
    (await api('health')).chats.some((chat) => chat.uid === 1 && chat.delivery === 'pause'),
  );
  const hidden = (await api('inbox?after=' + origin)).items.find((r) => r.id === a.id);
  assert.ok(hidden.canReply && hidden.replyDeferred, 'a verified temporary route must still accept a reply');
  const localPath = 'messages/' + a.id + '/reply';
  const bodyA = { uid: 1, text: '恢复后只答甲一次' };
  assert.equal((await raw(localPath, { ...bodyA, uid: 2 })).status, 403);
  const deferred = await api(localPath, bodyA);
  assert.ok(deferred.state === 'pending' && deferred.replyDeferred);
  assert.equal((await api(localPath, bodyA)).id, deferred.id);
  assert.equal((await raw(localPath, { uid: 1, text: '另一条' })).status, 409);
  const direct = await api('messages/' + b.id + '/reply', { uid: 2, text: '无需等待甲' });
  await until('unaffected HTTP sender', async () => (await api('outbox/' + direct.id)).state === 'sent');
  const waiting = await api('outbox/' + deferred.id);
  assert.deepEqual(
    [waiting.uid, waiting.state, waiting.attempts, waiting.replyDeferred],
    [1, 'pending', 0, true],
  );
  const beforeReopen = await command('state');
  assert.equal(beforeReopen.clicks.length, settled.clicks.length + 1);
  assert.equal(beforeReopen.replies.Bob.at(-1), '无需等待甲');
  assert.ok(!beforeReopen.replies.Alice.includes(bodyA.text));
  // Restart with the original databases and restored sidebar. The repeated
  // submit uses the same job ID and cannot dispatch the same message twice.
  await shutdown();
  await start();
  await until(
    'deferred HTTP receipt after restart',
    async () => (await api('outbox/' + deferred.id)).state === 'sent',
  );
  assert.equal((await api(localPath, bodyA)).id, deferred.id);
  const finalReceipt = await api('outbox/' + deferred.id);
  assert.equal(finalReceipt.sourceId, a.id);
  assert.equal(finalReceipt.uid, 1);
  assert.ok(finalReceipt.outgoingId && !finalReceipt.replyDeferred);
  const afterReopen = await command('state');
  assert.equal(afterReopen.clicks.length, 1);
  assert.equal(afterReopen.replies.Alice.filter((v) => v === bodyA.text).length, 1);
  assert.ok(!afterReopen.replies.Bob.includes(bodyA.text));
  assert.equal((await api('reliability')).pending, 0);
  summary.localDeferredScenarioReplies = 2;
  ok(
    'HTTP kept a verified reply across a missing row and restart without blocking or misrouting the other sender',
  );
}
try {
  if (reentry || withBot || receipts || exitRace) {
    summary.coreSHA256 = createHash('sha256').update(await readFile(join(root, 'dist/server.cjs'))).digest('hex');
    summary.nodeSHA256 = createHash('sha256').update(await readFile(runtime)).digest('hex');
  }
  if (heldReceipt) {
    const { checkSlowReceipts } = await import('./desktop-slow-receipts.mjs');
    await checkSlowReceipts({ home: home.path, start, shutdown, api, command, incoming, until, ok, summary });
  } else if (exitQueue) {
    const { checkExitQueue } = await import('./desktop-exit-queue.mjs');
    await checkExitQueue({ home: home.path, start, shutdown, api, raw, command, incoming, until, ok, summary });
  } else if (exitRace) {
    const { checkExitRace } = await import('./desktop-exit-race.mjs');
    await checkExitRace({ home: home.path, port, start, shutdown, api, raw, command, incoming, until, ok, summary });
  } else if (withBot) {
    const { checkVisibleBot } = await import('./desktop-astrbot.mjs');
    await checkVisibleBot({ home: home.path, env, start, shutdown, api, command, incoming, until, ok, summary, report });
  } else if (receipts) {
    const { checkReceipts } = await import('./desktop-receipt-check.mjs');
    await checkReceipts({ home: home.path, port, runtime, start, shutdown, api, incoming, command, until, summary, ok });
  } else if (reentry) {
    summary.suite = 'Windows server, restore private conversations after an empty client restart';
    const { runReentry } = await import('./desktop-reentry.mjs');
    await runReentry({ start, shutdown, api, raw, command, incoming, actions, until, ok, summary, port });
  } else {
    await runDesktopChecks();
  }
} catch (e) {
  summary.error = e.message;
  if (modelSoak) summary.result = 'fail';
  try {
    summary.last = (await api('health')).chats;
    summary.lastRun = (await api('test')).session?.items.map((i) => [i.uid, i.state, i.reason]);
    summary.lastEvents = (await api('activity')).slice(0, 14);
    console.error(JSON.stringify(summary));
  } catch {}
  throw e;
} finally {
  await browser?.close();
  for (const peer of bridge?.clients || []) peer.terminate();
  bridge?.close();
  await shutdown();
  summary.finished = new Date().toISOString();
  if (modelSoak) await writeFile(report + '.progress.json', JSON.stringify(summary, null, 2));
  await writeFile(report, JSON.stringify(summary, null, 2));
}
