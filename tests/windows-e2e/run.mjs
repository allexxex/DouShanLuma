// Dedicated local GUI, disposable user data and loopback peers. Never targets douyinim.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { writeFile, readFile, copyFile, mkdir } from 'node:fs/promises';
import { testHome } from './test-home.mjs';
import { soakOptions, runNative } from './native-endurance.mjs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';

const root = fileURLToPath(new URL('../../', import.meta.url));
await using tempHome = await testHome('e2e');
const home = tempHome.path;
const runId = randomBytes(6).toString('hex'),
  token = randomBytes(24).toString('hex');
const fixturePipe = 'dsl-fixture-' + runId,
  children = [],
  passed = [];
const ai = process.argv.includes('--astrbot');
const soak = process.argv.includes('--native-soak') ? await soakOptions() : null;
const newestFirst = !!soak || process.argv.includes('--newest-first');
const loseUnknown = process.argv.includes('--lose-unknown-result');
if (loseUnknown && (soak || ai || !newestFirst || process.argv.includes('--burst-only') || !process.env.DSL_PACKAGE))
  throw Error('Use --lose-unknown-result with a packaged --newest-first fixture');
const bodyReceiptInput = '正文模拟回执';
const summary = { suite: ai ? 'astrbot_fixture' : 'windows_fixture', runId, passed };
const out = soak ? null : process.env.DSL_TEST_REPORT;
const port = async () => {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
};
const uiPort = await port(),
  wsPort = await port();
const env = { ...process.env, DSL_HOME: home, DSL_PORT: String(uiPort), PYTHONUTF8: '1' };
const exe = (path) => resolve(root, path);
function launch(binary, args, extra = {}) {
  const proc = spawn(binary, args, {
    env: { ...env, ...extra },
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.on('error', (err) => {
    console.error('child_start_error', err.code);
  });
  proc.stdout.on('data', (b) => {
    if (process.env.DSL_VERBOSE_TEST) process.stdout.write(b);
  });
  proc.stderr.on('data', (b) => {
    if (process.env.DSL_VERBOSE_TEST) process.stderr.write(b);
  });
  children.push(proc);
  return proc;
}
async function until(label, fn, ms = 18000, slowMs = ms) {
  let info;
  const start = Date.now();
  for (; Date.now() - start < ms; ) {
    try {
      const v = await fn();
      if (v) {
        const elapsed = Date.now() - start;
        if (process.env.DSL_TRACE_UIA) (summary.waits ??= []).push({ label, ms: elapsed });
        if (elapsed >= slowMs) (summary.slowWaits ??= []).push({ label, ms: elapsed, slowMs, limit: ms });
        return v;
      }
    } catch (e) {
      info = e.message;
    }
    await sleep(110);
  }
  if (process.env.DSL_TRACE_UIA) {
    // Retain the failed deadline. Keep observing only the isolated fixture
    // to distinguish a late response from an unrecovered worker.
    for (let n = 0; n < 40; n++) {
      try {
        const s = await api('reliability'),
          h = await api('health');
        (summary.afterTimeout ??= []).push({
          ms: Date.now() - start,
          mode: s.mode,
          detail: s.detail,
          heartbeat: s.heartbeatAgeMs,
          workerRestarts: s.workerRestarts,
          pending: s.pending,
          working: s.working,
          unknown: s.unknown,
          botRecovery: s.botRecovery,
          counts: h.counts,
        });
        if (label === 'failure persisted' && h.counts.failed === 1) break;
      } catch {
        (summary.afterTimeout ??= []).push({ ms: Date.now() - start, mode: 'unreachable' });
      }
      if (!agent || !core || !gui) break;
      await sleep(1000);
    }
  }
  throw Error(label + ' timed out' + (info ? ' (' + info + ')' : ''));
}
function fixtureOnce(msg) {
  return new Promise((resolve, reject) => {
    const s = createConnection('\\\\.\\pipe\\' + fixturePipe);
    s.setTimeout(2500, () => s.destroy(Error('fixture_timeout')));
    let line = '';
    s.on('connect', () => s.write(JSON.stringify(msg) + '\n'));
    s.on('error', reject);
    s.on('data', (b) => {
      line += b.toString();
      if (line.includes('\n')) {
        s.end();
        try {
          resolve(JSON.parse(line));
        } catch (e) {
          reject(e);
        }
      }
    });
  });
}
async function fixture(msg) {
  for (let i = 0; ; i++) {
    try {
      return await fixtureOnce(msg);
    } catch (e) {
      if (i >= 60 || !['ENOENT', 'EBUSY'].includes(e.code)) throw e;
      await sleep(25);
    }
  }
}
const api = async (path, body, method = 'PUT') => {
  const r = await fetch(
    'http://127.0.0.1:' + uiPort + '/api/' + path,
    body
      ? {
          method,
          headers: { 'Content-Type': 'application/json', 'X-DSL-Local': '1' },
          body: JSON.stringify(body),
        }
      : {},
  );
  if (!r.ok) throw Error('HTTP ' + r.status);
  return r.json();
};
const ok = (name) => {
  passed.push(name);
  console.log('PASS', name);
};
let peer, latest, agent, core, gui;
const wire = [],
  events = [];
function startFixture() {
  return launch(
    exe('tests/windows-e2e/fixture/bin/Release/net10.0-windows/DslFixture.exe'),
    [
      fixturePipe,
      join(home, 'transcript.json'),
      ...(newestFirst ? ['--newest-first'] : []),
      ...(soak ? ['--rolling'] : []),
    ],
    { DSL_FIXTURE_BACKGROUND: '1' },
  );
}
function startAgent() {
  const agentExe = process.env.DSL_PACKAGE
    ? join(process.env.DSL_PACKAGE, 'DouShanLuma.Agent.exe')
    : exe('apps/windows-agent/bin/Release/net10.0-windows/DouShanLuma.Agent.exe');
  return launch(agentExe, ['--fixture', soak ? '--no-client-restart' : '--no-core']);
}
function startCore() {
  if (process.env.DSL_PACKAGE) {
    const pkg = process.env.DSL_PACKAGE;
    return launch(join(pkg, 'runtime', 'node.exe'), [join(pkg, 'dist', 'server.cjs')], {
      DSL_WEB: join(pkg, 'dist', 'web'),
    });
  }
  return launch(process.execPath, [exe('dist/server.cjs')]);
}
async function stopChild(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    const quit = once(child, 'exit');
    child.kill();
    await quit;
  }
}
async function inspectFixture(mode) {
  const { stdout, stderr } = await promisify(execFile)(
    exe('tools/uia-inspector/bin/Release/net10.0-windows/DouShanLuma.Inspector.exe'),
    ['--fixture', mode, '--samples', '2', '--interval', '1'],
    { encoding: 'utf8', timeout: 30000, windowsHide: true },
  );
  const report = JSON.parse(stdout);
  assert.equal(report.process, 'DslFixture');
  assert.deepEqual(
    report.samples.map((sample) => sample.number),
    [1, 2],
  );
  const windows = report.samples.map((sample) => {
    assert.equal(sample.desktopAvailable, true);
    assert.equal(sample.windows.length, 1);
    const [window] = sample.windows;
    assert.ok(window.windowKey);
    return window;
  });
  assert.equal(windows[0].windowKey, windows[1].windowKey);
  return { windows, decoded: JSON.stringify(report) + stderr };
}

function checkInspectorTree(view) {
  assert.equal(view.truncated, false);
  assert.equal(view.nodeCount, view.nodes.length);
  const indexes = new Set();
  for (const node of view.nodes) {
    assert.ok(Number.isInteger(node.index) && !indexes.has(node.index));
    if (indexes.size === 0) assert.equal(node.parentIndex ?? null, null);
    else assert.ok(indexes.has(node.parentIndex), 'parent appears before its child');
    indexes.add(node.index);
  }
}

function checkInspectorRedaction(decoded, state) {
  const bodies = state.chats[state.active].map((message) => message.body);
  assert.ok(bodies.length > 0, 'an open fixture conversation contains message text');
  for (const value of [
    'account-test',
    'DouShanLuma 私聊测试窗口',
    '本地测试账号',
    'private-A',
    'private-B',
    '联系人 A',
    '联系人 B',
    'unread=',
    ...bodies,
  ])
    assert.ok(!decoded.includes(value), 'fixture identifiers and text are redacted');
}

async function checkInspector() {
  const before = await fixture({ op: 'state' });
  const { windows, decoded } = await inspectFixture('--compare');
  const [first, ...others] = windows.flatMap((window) =>
    ['control', 'raw'].map((name) => {
      const view = window[name];
      checkInspectorTree(view);
      const buttonIds = new Set();
      for (const node of view.nodes) {
        if (node.type === 'Button' && node.patterns.includes('Invoke') && node.identifiers?.id)
          buttonIds.add(node.identifiers.id);
      }
      assert.ok(buttonIds.size >= 2, `${name} view distinguishes actionable buttons`);
      return buttonIds;
    }),
  );
  assert.ok(
    [...first].some((identifier) => others.every((ids) => ids.has(identifier))),
    'the same button has an equal ID token across views and samples',
  );
  checkInspectorRedaction(decoded, before);
  assert.deepEqual(await fixture({ op: 'state' }), before);
}

async function checkMsaaInspector() {
  const { active } = await fixture({ op: 'state' });
  const before = await fixture({ op: 'in', key: active, text: 'https://example.invalid/fixture-only' });
  const { windows, decoded } = await inspectFixture('--msaa');
  const [first, second] = windows.map(({ msaa }) => {
    checkInspectorTree(msaa);
    assert.equal(typeof msaa.incomplete, 'boolean');
    const buttons = new Set();
    const pushButtonRole = 43;
    for (const { role, state, identifiers } of msaa.nodes) {
      for (const value of [role, state]) assert.ok(value == null || Number.isInteger(value));
      for (const [property, token] of Object.entries(identifiers)) {
        assert.ok(['name', 'description', 'action'].includes(property));
        assert.match(token, /^[0-9A-F]{32}$/);
      }
      if (role === pushButtonRole && identifiers.name) buttons.add(identifiers.name);
    }
    assert.ok(buttons.size >= 2, 'MSAA distinguishes fixture buttons by their name tokens');
    return buttons;
  });
  assert.deepEqual(first, second, 'MSAA name tokens remain stable across samples');
  checkInspectorRedaction(decoded, before);
  assert.deepEqual(await fixture({ op: 'state' }), before);
}
try {
  const template = exe('tests/windows-e2e/fixture-profile.json');
  const profilePath = join(home, 'profile.json');
  if (newestFirst) {
    const profile = JSON.parse(await readFile(template, 'utf8'));
    await writeFile(
      profilePath,
      JSON.stringify({
        ...profile,
        newestFirstHistory: true,
        bubbleText: { property: 'id', pattern: '^body$' },
        receiptElement: { property: 'id', pattern: '^receipt$' },
        confirmed: { ...profile.confirmed, property: 'name' },
        failed: { ...profile.failed, property: 'name' },
      }),
    );
    summary.newestFirstHistory = true;
  } else {
    await copyFile(template, profilePath);
  }
  if (ai) {
    const { startLocalBot } = await import('./local-astrbot.mjs');
    await startLocalBot({ launch, port, home, env, token, wsPort, until, summary });
  } else {
    peer = new WebSocketServer({ host: '127.0.0.1', port: wsPort });
    await once(peer, 'listening');
    peer.on('connection', (ws, req) => {
      if (req.headers.authorization !== 'Bearer ' + token) {
        ws.close(1008);
        return;
      }
      latest = ws;
      ws.on('message', (buf) => {
        const m = JSON.parse(buf);
        wire.push(m);
        if (m.post_type === 'message') {
          events.push(m);
          const input = m.message[0].data.text;
          const reply = soak
            ? 'R' + m.message_id + ' ' + input
            : newestFirst && input === bodyReceiptInput
              ? 'sent'
              : '回 ' + input;
          ws.send(
            JSON.stringify({
              action: 'send_private_msg',
              echo: 'reply-' + m.message_id,
              params: {
                user_id: m.user_id,
                message: [{ type: 'text', data: { text: reply } }],
              },
            }),
          );
        }
      });
    });
  }
  gui = startFixture();
  if (!soak) core = startCore();
  agent = startAgent();
  await until('fixture ready', () => fixture({ op: 'state' }));
  await until('Core ready', () => api('status'));
  await until('Agent ready', async () => (await api('status')).online);
  const settings = await api('settings');
  assert.equal(settings.rules.enabled, false);
  await api('settings', {
    rules: { ...settings.rules, enabled: true, perMinute: 60 },
    network: { mode: 'reverse', url: (ai ? 'wss://' : 'ws://') + '127.0.0.1:' + wsPort + '/ws', token },
  });
  await until(
    'OneBot connected',
    async () => (await api('status')).network.state === 'connected',
    ai ? 120000 : 12000,
  );
  ok('authenticated reverse WebSocket and live UIA desktop');
  assert.equal((await fixture({ op: 'state' })).active, 'A');
  await fixture({ op: 'background' });
  if (soak) {
    await runNative(soak, {
      home,
      fixture,
      api,
      wire,
      events,
      restartTray: async () => {
        await stopChild(agent);
        await until('previous tray disconnected', () => !latest || latest.readyState !== 1);
        agent = startAgent();
        await until(
          'supervised processes ready',
          async () => {
            const state = await api('status');
            return state.online && state.network.state === 'connected' && latest?.readyState === 1;
          },
          30000,
        );
      },
    });
    ok('packaged tray, sustained UIA switching and stable message routes');
  } else if (ai) {
    await fixture({ op: 'in', key: 'A', text: '你好。' });
    await until(
      'AstrBot model reply confirmed',
      async () => (await api('messages')).some((m) => m.name === '联系人 A' && m.state === 'sent'),
      150000,
    );
    const st = await fixture({ op: 'state' });
    const answer = st.chats.A.filter((m) => m.out);
    assert.equal(answer.length, 1);
    assert.equal(st.chats.B.length, 0);
    const logs = await api('messages');
    assert.equal(logs[0].reply, answer[0].body);
    const proof = JSON.parse(await readFile(join(home, 'astrbot', 'model-evidence.json'), 'utf8'));
    assert.ok(
      proof.some((x) => x.content.trim() === answer[0].body.trim() && x.tokens > 0),
      'sent text must match a real model completion',
    );
    summary.input = '你好。';
    summary.reply = answer[0].body;
    ok('real AstrBot model reply routed to A and confirmed by UIA');
    const turns = [
      ['A', '青竹'],
      ['B', '白鹭'],
      ['A', '山茶'],
      ['B', '云杉'],
    ];
    for (const [key, word] of turns) await fixture({ op: 'in', key, text: '请复述词语：' + word });
    await until(
      'four AstrBot replies confirmed',
      async () => (await api('status')).counts.sent === 5,
      160000,
    );
    const evidence = JSON.parse(await readFile(join(home, 'astrbot', 'model-evidence.json'), 'utf8'));
    const messages = await api('messages'),
      both = await fixture({ op: 'state' });
    for (const [key, word] of turns) {
      const response = evidence.find((e) => e.marker === word && e.tokens > 0);
      assert.ok(response, 'model trace ' + word);
      const m = messages.find((x) => x.text === '请复述词语：' + word);
      assert.equal(m.name, '联系人 ' + key);
      assert.equal(m.reply, response.content.trim());
      assert.ok(both.chats[key].some((x) => x.out && x.body === m.reply && x.state === 'sent'));
    }
    assert.equal(both.chats.A.filter((x) => x.out).length, 3);
    assert.equal(both.chats.B.filter((x) => x.out).length, 2);
    summary.model = evidence[0].model;
    summary.completionTokens = evidence.reduce((n, e) => n + e.tokens, 0);
    ok('four interleaved A/B messages matched to individual model completions and UI receipts');
  } else {
    // B's second message lands inside the selection action, after its unread
    // count was sampled. A first visit must not skip the earlier message.
    await fixture({
      op: 'in_batch',
      duringOpen: { key: 'B', text: 'B 二' },
      messages: [
        ['B', 'B 一'],
        ['A', 'A 一'],
        ['A', 'A 二'],
      ].map(([key, text]) => ({ key, text })),
    });
    await until('four confirmed replies', async () => (await api('status')).counts.sent === 4, 40000);
    let st = await fixture({ op: 'state' });
    const eventTexts = events.map((event) => event.message[0].data.text);
    for (const k of ['A', 'B']) {
      const expected = [k + ' 一', k + ' 二'];
      assert.deepEqual(
        eventTexts.filter((text) => text.startsWith(k + ' ')),
        expected,
      );
      assert.deepEqual(
        st.chats[k].filter((m) => m.out).map((m) => m.body),
        expected.map((text) => '回 ' + text),
      );
    }
    assert.equal(events.length, 4);
    assert.equal(new Set(events.map((m) => m.message_id)).size, 4);
    ok('background inactive B, bursts and interleaved A/B, distinct recipients, no self-loop');
    ok('first unread range retained an extra incoming during the selection action');
    if (newestFirst) ok('newest-first UIA history reported inbound messages in chronological order');
    if (process.argv.includes('--burst-only')) {
      summary.sendChecks = (await api('activity')).filter((a) => a.event.startsWith('send_'));
    } else {
      const ids = await api('contacts');
      await fixture({ op: 'minimize' });
      await fixture({ op: 'in', key: 'B', text: '最小化' });
      await until('restored reply', async () => (await api('status')).counts.sent === 5);
      st = await fixture({ op: 'state' });
      assert.equal(st.minimized, false);
      assert.ok(st.chats.B.some((m) => m.out && m.body === '回 最小化'));
      ok('minimized desktop fixture restored and receipt confirmed');
      await fixture({ op: 'next', state: 'pending' });
      await fixture({ op: 'in', key: 'A', text: '延迟回执' });
      // A database state transition precedes the asynchronous OneBot result.
      // A restart in that gap simulates a broken transport. Exercise this
      // explicitly in the loss case and require an actual result otherwise.
      if (loseUnknown) {
        await until('pending click on original WebSocket', async () =>
          (await fixture({ op: 'state' })).chats.A.some((m) => m.out && m.state === 'pending'));
        assert.equal((await api('status')).counts.unknown, 0);
        latest.terminate();
      }
      await until('uncertain state', async () => (await api('status')).counts.unknown === 1);
      const delayedEvent = events.find((e) => e.raw_message === '延迟回执');
      assert.ok(delayedEvent);
      const responsesFor = (e) => wire.filter((m) => m.echo === 'reply-' + e.message_id);
      if (loseUnknown) {
        assert.equal(responsesFor(delayedEvent).length, 0);
      } else {
        const errorResult = await until('OneBot received uncertain action result',
          () => responsesFor(delayedEvent)[0], 5000);
        assert.equal(errorResult.status, 'failed');
        assert.equal(errorResult.retcode, 1502);
        assert.equal(errorResult.message, 'send_outcome_unknown');
        assert.equal(responsesFor(delayedEvent).length, 1);
        summary.uncertainReported = true;
      }
      const beforeRestart = await fixture({ op: 'state' });
      const delayed = beforeRestart.chats.A.find((m) => m.out && m.body === '回 延迟回执');
      assert.equal(delayed?.state, 'pending');
      const oldMessages = (await api('messages')).map(({ id, uid }) => [id, uid]);
      const eventCount = events.length;
      await stopChild(agent);
      await stopChild(core);
      await stopChild(gui);
      gui = startFixture();
      const restored = await until('fixture restored transcript after full restart', () =>
        fixture({ op: 'state' }),
      );
      assert.deepEqual(restored.chats, beforeRestart.chats);
      core = startCore();
      agent = startAgent();
      await until('restarted ready', async () => (await api('status')).online);
      await fixture({ op: 'confirm', key: 'A' });
      await until('automatic reconciliation', async () => (await api('status')).counts.sent === 6, 50000);
      st = await fixture({ op: 'state' });
      assert.deepEqual(
        st.chats.A.filter((m) => m.out && m.body === delayed.body),
        [{ ...delayed, state: 'sent' }],
      );
      assert.deepEqual(await api('contacts'), ids);
      assert.deepEqual(
        (await api('messages')).map(({ id, uid }) => [id, uid]),
        oldMessages,
      );
      assert.equal(events.length, eventCount);
      ok('full fixture/Agent/Core restart preserved identities and reconciled the same delayed receipt');

      await fixture({ op: 'background' });
      const repeated = [
        ['B', 'B 一'],
        ['A', 'A 一'],
      ];
      const beforeRepeated = st;
      await fixture({ op: 'in_batch', messages: repeated.map(([key, text]) => ({ key, text })) });
      if (loseUnknown) {
        const began = Date.now();
        // Do not count the documented recovery interval as ordinary delivery.
        // B must proceed and A must be the only queued sender throughout.
        const gate = await until('one queued while the other sender gets a receipt', async () => {
          const s = await api('reliability');
          return (await api('status')).counts.sent === 7 && s.botRecovery.contacts === 1 &&
            s.botRecovery.queued === 1 && s.botRecovery.nextAt && s.botRecovery;
        }, 30000);
        const otherMs = Date.now() - began;
        const unblocked = events.slice(eventCount);
        assert.equal(unblocked.length, 1);
        assert.equal(unblocked[0].raw_message, 'B 一');
        const waitMs = gate.nextAt - Date.now();
        assert.ok(waitMs > 90000 && waitMs <= 190000);
        let samples = 0;
        while (Date.now() + 1250 < gate.nextAt) {
          const recovery = (await api('reliability')).botRecovery;
          if (Date.now() >= gate.nextAt) break;
          assert.deepEqual(recovery, gate);
          assert.equal(events.length, eventCount + 1);
          assert.equal(responsesFor(delayedEvent).length, 0);
          samples++;
          await sleep(1000);
        }
        await sleep(Math.max(0, gate.nextAt - Date.now()));
        summary.disconnectRecovery = { otherMs, waitMs, samples, queued: gate.queued };
      }
      await until(
        'both background replies after full restart',
        async () => (await api('status')).counts.sent === 8,
        // Two contacts after a cold start. Retain the 18 s latency warning separately.
        30000,
        18000,
      );
      const newEvents = events.slice(eventCount);
      assert.equal(newEvents.length, repeated.length);
      // Verify both result frames before testing an unrelated disconnect.
      await until('both restart action results delivered',
        () => newEvents.every((e) => responsesFor(e).length === 1), 5000);
      for (const event of newEvents) {
        const response = responsesFor(event)[0];
        assert.equal(response.status, 'ok');
        assert.equal(response.retcode, 0);
        assert.ok(Number.isSafeInteger(response.data.message_id) && response.data.message_id > 0);
      }
      assert.equal(new Set(newEvents.map((e) => responsesFor(e)[0].data.message_id)).size, 2);
      assert.equal(responsesFor(delayedEvent).length, loseUnknown ? 0 : 1);
      assert.equal((await api('reliability')).botRecovery.queued, 0);
      summary.restartResults = newEvents.length;
      assert.equal(new Set(events.map((m) => m.message_id)).size, events.length);
      st = await fixture({ op: 'state' });
      for (const [key, text] of repeated) {
        const expectedContact = ids.find((contact) => contact.name === '联系人 ' + key);
        assert.ok(expectedContact, 'the fixture contact existed before restart');
        const oldEvent = events.find((m) => m.message[0].data.text === text);
        const [event] = newEvents.filter((m) => m.message[0].data.text === text);
        assert.equal(oldEvent?.user_id, expectedContact.id);
        assert.equal(event?.user_id, expectedContact.id);
        const newReplies = st.chats[key].slice(beforeRepeated.chats[key].length).filter((m) => m.out);
        assert.deepEqual(
          newReplies.map(({ body, state }) => ({ body, state })),
          [{ body: '回 ' + text, state: 'sent' }],
        );
      }
      assert.deepEqual(await api('contacts'), ids);
      ok('background A/B after full restart kept contact IDs and routed repeated text as new messages');
      latest.terminate();
      await until(
        'WebSocket reconnected',
        async () => (await api('status')).network.state === 'connected' && latest.readyState === 1,
      );
      await fixture({ op: 'next', state: 'failed' });
      await fixture({ op: 'in', key: 'B', text: '错误回执' });
      const waitingSince = Date.now();
      let due = 0;
      await until('failure persisted', async () => {
        const status = await api('status');
        if (process.env.DSL_TRACE_UIA && Date.now() >= due) {
          due = Date.now() + 500;
          const s = await api('reliability');
          (summary.receiptStages ??= []).push({
            ms: Date.now() - waitingSince,
            mode: s.mode,
            detail: s.detail,
            heartbeat: s.heartbeatAgeMs,
            workerRestarts: s.workerRestarts,
            pending: s.pending,
            working: s.working,
            counts: status.counts,
          });
        }
        return status.counts.failed === 1;
      });
      assert.ok((await api('messages')).some((m) => m.reason === 'client_rejected'));
      ok('WebSocket reconnect and explicit client error persisted');
      await stopChild(gui);
      await until(
        'client exit detection',
        async () => (await api('status')).agent?.state === 'client_closed',
      );
      gui = startFixture();
      await until('restarted fixture', () => fixture({ op: 'state' }));
      await until('client restart detected', async () => (await api('status')).online);
      await fixture({ op: 'in', key: 'A', text: '重启后' });
      await until('client recovered', async () => (await api('status')).counts.sent === 9);
      assert.ok((await fixture({ op: 'state' })).chats.A.some((m) => m.out && m.body === '回 重启后'));
      ok('client exit/restart and successful delivery with preserved transcript');
      await fixture({ op: 'pause_editor' });
      await fixture({ op: 'in', key: 'B', text: '暂时只读' });
      await until('pre-invoke retry recorded', async () =>
        (await api('messages')).some((m) => m.text === '暂时只读' && m.reason === 'editor_readonly'),
      );
      await fixture({ op: 'resume_editor' });
      await until('transient recovery', async () => (await api('status')).counts.sent === 10, 30000);
      assert.equal(
        (await fixture({ op: 'state' })).chats.B.filter((m) => m.out && m.body === '回 暂时只读').length,
        1,
      );
      ok('temporarily disabled editor retried automatically with one confirmed send');
      const live = await api('settings');
      await api('settings', { rules: { ...live.rules, enabled: false } });
      const autoEvents = events.length;
      const departure = await fixture({ op: 'in_on_leave', text: '切走前最后一条' });
      const race = await until(
        'message at the switch boundary with no unread badge',
        async () => {
          const rows = (await api('messages')).filter((m) => ['切走前最后一条', '触发切换'].includes(m.text));
          return rows.length === 2 && rows;
        },
        12000,
      );
      assert.equal(race.find((m) => m.text === '切走前最后一条').name, '联系人 ' + departure.active);
      assert.notEqual(race[0].uid, race[1].uid);
      ok('captured a no-badge message injected after the last read and immediately before switching away');
      await fixture({ op: 'in', key: 'A', text: '仅手动回复' });
      const manual = await until('manual source logged', async () =>
        (await api('messages')).find((m) => m.text === '仅手动回复' && m.canReply && m.flow === 'filtered'),
      );
      const path = 'messages/' + manual.id + '/reply';
      const body = { uid: manual.uid, text: '手动确认一次' };
      await assert.rejects(api(path, { ...body, uid: 9999 }, 'POST'), /HTTP 403/);
      const tries = await Promise.all([api(path, body, 'POST'), api(path, body, 'POST')]);
      assert.equal(tries[0].id, tries[1].id);
      await assert.rejects(api(path, { ...body, text: '重复发送' }, 'POST'), /HTTP 409/);
      await until('manual receipt', async () =>
        (await api('messages')).some(
          (m) => m.id === manual.id && m.origin === 'manual' && m.state === 'sent' && m.reply === body.text,
        ),
      );
      assert.equal(
        (await fixture({ op: 'state' })).chats.A.filter((m) => m.out && m.body === body.text).length,
        1,
      );
      assert.equal(
        (await fixture({ op: 'state' })).chats.B.filter((m) => m.out && m.body === body.text).length,
        0,
      );
      await api('settings', { rules: live.rules });
      await sleep(700);
      assert.equal(events.length, autoEvents);
      ok(
        'manual reply crossed the real Agent once with auto off, rejected a wrong recipient and deduplicated concurrent submissions',
      );
      if (newestFirst) {
        for (const [key, text, state] of [
          ['A', bodyReceiptInput, 'body_receipt'],
          ['B', '两个回执控件', 'ambiguous_receipt'],
        ]) {
          await fixture({ op: 'next', state });
          await fixture({ op: 'in', key, text });
          await until(`untrusted receipt remains unresolved for ${key}`, async () =>
            (await api('messages')).some(
              (m) => m.text === text && m.state === 'unknown' && m.reason === 'receipt_missing',
            ),
          );
        }
        assert.equal((await api('status')).counts.sent, 11);
        ok('receipt-shaped body text and duplicate receipt controls did not confirm delivery');
      }
      if (!process.env.DSL_PACKAGE) {
        await stopChild(agent);
        await checkInspector();
        ok('read-only UIA comparison preserves hierarchy and redacts fixture labels and text');
        await checkMsaaInspector();
        ok('read-only MSAA preserves hierarchy and redacts fixture labels, text and URLs');
      }
    }
  }
} catch (e) {
  summary.error = String(e.message);
  if (soak) {
    const partial = JSON.parse(await readFile(soak.report, 'utf8').catch(() => '{}'));
    if (partial.state === 'starting')
      await writeFile(
        soak.report,
        JSON.stringify({ result: 'fail', errors: [summary.error.slice(0, 240)] }) + '\n',
      );
  }
  try {
    summary.status = await api('status');
    summary.sendChecks = (await api('activity')).filter((a) => a.event.startsWith('send_'));
    if (!soak) summary.messages = await api('messages');
  } catch {}
  try {
    summary.fixture = await fixture({ op: 'state' });
  } catch {}
  console.error(JSON.stringify(summary, null, 2));
  process.exitCode = 1;
} finally {
  for (const child of children.reverse()) await stopChild(child);
  peer?.close();
  summary.finished = new Date().toISOString();
  if (out) {
    await mkdir(resolve(out, '..'), { recursive: true });
    await writeFile(out, JSON.stringify(summary, null, 2));
  }
}
