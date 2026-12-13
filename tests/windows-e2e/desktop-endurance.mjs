// Long-running acceptance test. Only generated private contacts in a temporary
// directory. The normal service and the official desktop are never targeted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, writeFile, mkdir, readFile, stat } from 'node:fs/promises';
import { publishSnapshot } from './publish-snapshot.mjs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';
import { testHome } from './test-home.mjs';
import { backlogCases, runBacklog } from './desktop-backlog.mjs';
import { runBusyQuiet } from './desktop-busy-quiet.mjs';
import { runSidebarGap } from './desktop-sidebar-gap.mjs';

const { values } = parseArgs({
  options: {
    overlap: { type: 'boolean', default: false },
    msaa: { type: 'boolean', default: false },
    quiet: { type: 'boolean', default: false },
    'slow-pane': { type: 'string' },
    'slow-title': { type: 'string' },
    'repeat-http': { type: 'boolean', default: false },
    backlog: { type: 'boolean', default: false },
    'busy-quiet': { type: 'boolean', default: false },
    'sidebar-gap': { type: 'boolean', default: false },
    'keep-pane': { type: 'boolean', default: false },
    crash: { type: 'boolean', default: false },
    seconds: { type: 'string', default: '0' },
    rounds: { type: 'string', default: '0' },
    interval: { type: 'string', default: '0' },
    restart: { type: 'string', default: '40' },
    tag: { type: 'string', default: String(Date.now()) },
  },
});
const slowPane = values['slow-pane'] === undefined ? undefined : Number(values['slow-pane']);
if (slowPane !== undefined && (!Number.isSafeInteger(slowPane) || slowPane < 0 || slowPane > 550))
  throw Error('Invalid delay per stale frame');
const slowTitle = values['slow-title'] === undefined ? undefined : Number(values['slow-title']);
if (slowTitle !== undefined && (!Number.isSafeInteger(slowTitle) || slowTitle < 0 || slowTitle > 550))
  throw Error('Invalid delay per old chat title');
const seconds = Number(values.seconds),
  period = Number(values.interval),
  maxRounds = Number(values.rounds) || (seconds ? Infinity : 12),
  reboot = Number(values.restart);
if (
  !/^[A-Za-z0-9_-]{1,50}$/.test(values.tag) ||
  ![seconds, period, reboot, Number(values.rounds)].every((n) => Number.isInteger(n) && n >= 0 && n <= 604800)
)
  throw Error('Invalid endurance options');
const repeatHttp = values['repeat-http'];
const busyQuiet = values['busy-quiet'];
const sidebarGap = values['sidebar-gap'];
if (sidebarGap && (!values.msaa || !process.env.DSL_PACKAGE))
  throw Error('The sidebar probe requires packaged Windows components and --msaa');
if ([values.quiet, values.overlap, values.crash, slowPane !== undefined, slowTitle !== undefined, repeatHttp, values.backlog, busyQuiet, sidebarGap].filter(Boolean).length > 1)
  throw Error('Choose one fault scenario per run');
if (values.msaa && values.crash) throw Error('Use a separate run for abrupt cuts');
const keepPane = values['keep-pane'];
if (keepPane && slowPane === undefined) throw Error('Use --keep-pane only for delayed history probes');
const reportDir = resolve('artifacts/tests'),
  report = join(reportDir, 'endurance-' + values.tag + '.json');
await mkdir(reportDir, { recursive: true });
if (await stat(report).catch(() => null)) throw Error('existing report, use a new tag');
await using home = await testHome('e2e');
const dir = home.path,
  names = ['Alice', 'Bob', 'Cara', 'Dan', 'Eva', 'Fong'];
await writeFile(join(dir, 'synthetic-window.flag'), 'synthetic only');
const runtime = process.env.DSL_PACKAGE || process.cwd();
const driverFolder = (sidebarGap && process.env.DSL_E2E_BIN) ||
  'tests/windows-e2e/visible-driver/bin/Release/net10.0-windows';
const executable = join(dir, 'simulation', 'DouShanLuma.VisibleTests.exe');
const coreBin = process.env.DSL_PACKAGE ? join(runtime, 'runtime/node.exe') : process.execPath;
const coreJs = join(dir, 'dist/server.cjs');
await cp(resolve(driverFolder), join(dir, 'simulation'), { recursive: true });
// The harness supplies only a synthetic desktop. Exercise the exact released
// chat driver and storage code when a Windows runtime is specified.
if (process.env.DSL_PACKAGE)
  await cp(join(runtime, 'DouShanLuma.Agent.dll'), join(dir, 'simulation', 'DouShanLuma.Agent.dll'));
await cp(join(runtime, 'dist'), join(dir, 'dist'), { recursive: true });
const transport = createServer().listen(0, '127.0.0.1');
await once(transport, 'listening');
const port = transport.address().port,
  base = 'http://127.0.0.1:' + port + '/api/';
await new Promise((done) => transport.close(done));
const token = randomBytes(32).toString('hex');
const env = { ...process.env, DSL_HOME: dir, DSL_PORT: String(port), DSL_SYNTHETIC_SIX: '1' };
env.DSL_SYNTHETIC_MSAA = values.msaa ? '1' : '0';
delete env.DSL_CORE_PULSE;
delete env.DSL_CORE_RESTARTS;
delete env.DSL_WEB;
const hash = async (file) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
const summary = {
  suite: sidebarGap ? 'six-sender recovery from unconfirmed sidebar'
    : busyQuiet ? 'six-sender quiet review after active message traffic'
    : values.backlog ? 'six-sender uneven HTTP backlog after a desktop interruption'
    : repeatHttp ? 'six-sender repeated HTTP replay probe'
    : slowTitle !== undefined ? 'six-sender delayed selection probe'
    : slowPane === undefined ? 'six-sender visible chat endurance' : 'six-sender delayed history probe',
  ...(slowTitle !== undefined ? { titleFrameDelayMs: slowTitle, titleTimings: [] } : {}),
  ...(busyQuiet ? { quietTraffic: [] } : {}),
  ...(sidebarGap ? { sidebarGaps: [], testDriverSHA256: await hash(join(dir, 'simulation', 'DouShanLuma.VisibleTests.dll')) } : {}),
  ...(values.backlog ? { backlog: { rounds: [] } } : {}),
  ...(repeatHttp ? { forcedRejections: 0, replayedAfterRestart: 0, httpTimings: [] } : {}),
  staleFrameDelayMs: slowPane,
  ...(slowPane !== undefined ? { keepPane, timings: [] } : {}),
  isolated: true,
  syntheticWindow: true,
  packaged: !!process.env.DSL_PACKAGE,
  overlappingBursts: values.overlap,
  crashBoundaries: values.crash,
  quiet: values.quiet,
  workerCuts: 0,
  coreCuts: 0,
  requestedSeconds: seconds,
  intervalSeconds: period,
  restartEvery: reboot,
  requestedRounds: Number(values.rounds),
  nativeMsaa: values.msaa,
  dualLayoutRounds: 0,
  historyFrames: { flat: 0, wrapped: 0 },
  simulated: values.msaa
    ? 'Hidden synthetic WinForms provider via Windows oleacc. Simulated foreground and keyboard.'
    : 'MSAA objects, foreground and keyboard',
  real: 'Core, OneBot WS, HTTP, pipe, MTA worker, routing, SQLite, UI checks',
  workerSHA256: await hash(join(dir, 'simulation', 'DouShanLuma.Agent.dll')),
  coreSHA256: await hash(coreJs),
  nodeSHA256: await hash(coreBin),
  started: new Date().toISOString(),
  completed: 0,
  received: 0,
  confirmed: 0,
  clicks: 0,
  keyboardBatches: 0,
  switches: 0,
  restarts: 0,
  onebot: 0,
  http: 0,
  testCode: 0,
  refusedDuplicateSubmissions: 0,
  duplicateIncoming: 0,
  recoveries: {},
  maxWorkerMB: 0,
  peakHeapMB: 0,
  maxCoreMB: 0,
  samples: [],
  errors: [],
};
const frameOffsets = Array(5).fill(0);
function checkedSkips(state) {
  const frames = state.msaa.skipsByFrame;
  assert.ok(Array.isArray(frames) && frames.length === 5 &&
    frames.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= state.switches));
  assert.equal(frames.reduce((x, y) => x + y, 0), state.msaa.staleSkips);
  return frames;
}

const started = Date.now(),
  latency = [];
const allIn = new Set(),
  allOut = new Set(),
  seenEvents = new Set(),
  expected = names.map(() => []);
const events = [],
  answers = new Map();
let worker,
  core,
  lines,
  peer,
  round = 0,
  cursor = 0,
  switchOffset = 0,
  captureOffset = 0,
  staleOffset = 0,
  nodeOffset = 0,
  batchOffset = 0,
  clickOffset = 0,
  stop = false;
for (const name of ['SIGINT', 'SIGTERM'])
  process.once(name, () => {
    stop = true;
  });
let firstAnswerAt;
const bridge = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await once(bridge, 'listening');
bridge.on('connection', (ws, req) => {
  if (req.headers.authorization !== 'Bearer ' + token) {
    ws.close();
    return;
  }
  peer = ws;
  ws.on('message', (raw) => {
    const data = JSON.parse(raw);
    if (data.post_type === 'message') {
      if (seenEvents.has(data.message_id)) summary.duplicateIncoming++;
      seenEvents.add(data.message_id);
      events.push(data);
    } else if (data.echo) {
      if (!answers.size) firstAnswerAt = Date.now();
      answers.set(data.echo, data);
    }
  });
});
function recovery(kind) {
  summary.recoveries[kind] = (summary.recoveries[kind] || 0) + 1;
}
async function save() {
  summary.checked = new Date().toISOString();
  summary.wallSeconds = Math.floor((Date.now() - started) / 1000);
  const ordered = latency.slice().sort((a, b) => a - b);
  const pct = (p) => ordered[Math.max(0, Math.ceil(ordered.length * p) - 1)] ?? null;
  summary.roundMs = { median: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: pct(1) };
  await writeFile(report + '.tmp', JSON.stringify(summary, null, 2) + '\n');
  await publishSnapshot(report + '.tmp', report);
}
async function until(name, fn, timeout = 35000) {
  const start = Date.now();
  do {
    const result = await fn();
    if (result) return result;
    if (stop) throw Error('Stopped by operator');
    await delay(145);
  } while (Date.now() - start < timeout);
  throw Error('Timed out: ' + name);
}
async function api(path, body, method) {
  const res = await fetch(base + path, {
    method: method || (body ? 'POST' : 'GET'),
    redirect: 'error',
    headers: { 'X-DSL-Local': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12500),
  });
  const data = await res.json();
  if (!res.ok) throw Error(path + ' ' + res.status + ' ' + String(data.error));
  return data;
}
async function line() {
  let timer;
  try {
    const l = await Promise.race([
      lines.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Synthetic client stalled')), 15000);
      }),
    ]);
    if (l.done) throw Error('Synthetic client exited');
    return JSON.parse(l.value);
  } finally {
    clearTimeout(timer);
  }
}
async function command(op, fields = {}) {
  worker.stdin.write(JSON.stringify({ op, ...fields }) + '\n');
  return line();
}
async function ready() {
  const s = await until('ready after startup', async () => {
    try {
      const s = await api('test');
      return s.online && s.contacts.length === 6 && s.contacts.every((c) => c.writable) && s;
    } catch {
      return false;
    }
  });
  assert.deepEqual(
    s.contacts.map((c) => [c.uid, c.name]),
    names.map((name, i) => [i + 1, name]),
  );
  summary.version = s.version;
}
async function launchWorker() {
  worker = spawn(executable, ['--pipe-fixture'], {
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
  assert.equal((await line()).ready, true);
}
async function launchCore() {
  core = spawn(coreBin, [coreJs], {
    cwd: dir,
    env,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await ready();
}
async function launch() {
  await launchWorker();
  await launchCore();
  const settings = await api('settings');
  await api(
    'settings',
    {
      rules: { ...settings.rules, enabled: false, perMinute: 60 },
      network: { mode: 'reverse', url: 'ws://127.0.0.1:' + bridge.address().port + '/ws', token },
    },
    'PUT',
  );
  await until('local bridge', async () => peer?.readyState === 1 && (await api('health')).network.events);
}
async function shutdown() {
  if (core?.exitCode === null) {
    const done = once(core, 'exit');
    core.kill();
    await done;
  }
  if (worker?.exitCode === null) {
    const done = once(worker, 'exit');
    try {
      const last = await command('quit');
      switchOffset += last.switches;
      if (values.msaa) {
        captureOffset += last.msaa.captures;
        staleOffset += last.msaa.staleSkips;
        checkedSkips(last).forEach((n, i) => { frameOffsets[i] += n; });
        nodeOffset += last.msaa.objects;
      }
      clickOffset += last.clicks;
      batchOffset += last.inputs;
      await Promise.race([done, delay(3500, undefined, { ref: false })]);
    } finally {
      if (worker.exitCode === null) {
        worker.kill();
        await done;
      }
    }
  }
  core = worker = lines = undefined;
}
async function restart() {
  await shutdown();
  await launch();
  summary.restarts++;
  assert.equal((await api('inbox')).cursor, cursor);
}
async function enable(enabled) {
  const s = await api('settings');
  if (s.rules.enabled !== enabled)
    await api(
      'settings',
      {
        rules: { ...s.rules, enabled },
        network: {
          mode: 'reverse',
          url: 'ws://127.0.0.1:' + bridge.address().port + '/ws',
          token,
        },
      },
      'PUT',
    );
  await until(
    'reconnected local bridge',
    async () => peer?.readyState === 1 && (await api('health')).network.events,
  );
}
async function readInputs(inputs, timeout = 35000) {
  // Use only the pages the test would already read. Keep progress for a
  // timeout without adding calls or including test codes or message bodies.
  const start = Date.now();
  const wanted = names.map((title) => inputs.filter((m) => m.title === title).length);
  const trace = { wanted, deadlineMs: timeout, progress: [], polls: 0 };
  summary.readInProgress = trace;
  let lastSize = -1;
  const rows = await until(
    'all inbound ' + inputs.length,
    async () => {
      const page = await api('inbox?after=' + cursor + '&limit=100');
      trace.polls++;
      trace.lastPollMs = Date.now() - start;
      if (page.items.length !== lastSize) {
        const counts = names.map((_, index) => page.items.filter((m) => m.uid === index + 1).length);
        trace.progress.push({ ms: trace.lastPollMs, counts });
        lastSize = page.items.length;
      }
      assert.ok(!page.more && page.items.length <= inputs.length, 'unexpected/repeated inbound');
      if (page.items.length === inputs.length) {
        cursor = page.cursor;
        return page.items;
      }
    },
    timeout,
  );
  for (const [i, name] of names.entries()) {
    assert.deepEqual(
      rows.filter((m) => m.uid === i + 1).map((m) => m.text),
      inputs.filter((m) => m.title === name).map((m) => m.text),
    );
  }
  for (const m of rows) {
    assert.ok(!allIn.has(m.id));
    allIn.add(m.id);
  }
  summary.received = allIn.size;
  if (summary.running?.fault === 'delayedSelection') {
    summary.titleReads ??= { batches: 0, slowestMs: 0 };
    summary.titleReads.batches++;
    if (trace.lastPollMs >= summary.titleReads.slowestMs) {
      Object.assign(summary.titleReads, { round, slowestMs: trace.lastPollMs, trace });
    }
  }
  delete summary.readInProgress;
  return rows;
}
function delivered(id) {
  assert.ok(Number.isSafeInteger(id) && id > 0 && !allIn.has(id) && !allOut.has(id), 'non-unique outgoing');
  allOut.add(id);
  summary.confirmed = allOut.size;
}
function reply(m) {
  const body = '收件人 ' + names[m.uid - 1] + ' ✔ ' + round + ' / ' + m.id;
  expected[m.uid - 1].push(body);
  return body;
}
async function inject(inputs, fault) {
  if (fault === 'minimized') await command('minimize');
  if (fault === 'rowHidden') await command('hide', { title: inputs[0].title });
  if (fault === 'selectionFailed') await command('failSelection', { title: inputs[0].title });
  if (fault === 'slowHistory') await command('historyLag', { frames: 5, delayMs: slowPane });
  if (fault === 'delayedSelection') await command('lag', { frames: 4, delayMs: slowTitle });
  await command('in', { messages: inputs });
  if (['minimized', 'rowHidden', 'selectionFailed'].includes(fault)) {
    await delay(2600);
    if (fault === 'minimized') await command('restore');
    if (fault === 'rowHidden') await command('hide', { title: '' });
    if (fault === 'selectionFailed') await command('failSelection', { title: '' });
  }
}

async function runOnebot(rows, fault) {
  // The bot has already seen each source. The desktop becomes unavailable
  // before its actions arrive, so only durable, previously granted replies
  // can be held. No UI input or click is allowed while the window is minimized.
  const defer = fault === 'replyWhileMinimized';
  if (defer) {
    assert.equal(new Set(rows.map((r) => r.uid)).size, rows.length);
    await until('all grants before minimizing', () => events.length === rows.length);
    await command('minimize');
    await until('passive observation', async () => (await api('reliability')).mode === 'passive');
  }
  // A second, independent probe leaves the window alone between batches.
  // The normal stress test still changes the open pane before every reply.
  let initial = null;
  const outstanding = new Map(rows.map((r) => [r.id, r]));
  while (outstanding.size) {
    const n = new Set([...outstanding.values()].map((r) => r.uid)).size;
    await until('event for each sender', () => events.length >= n);
    const batch = events.splice(0, n);
    assert.equal(new Set(batch.map((e) => e.user_id)).size, n);
    if (keepPane) initial = await command('state');
    for (const evt of keepPane ? batch : batch.reverse()) {
      const row = outstanding.get(evt.message_id);
      assert.ok(row && row.uid === evt.user_id && row.text === evt.raw_message);
      outstanding.delete(row.id);
      dispatchReply(row);
    }
  }
  if (defer) {
    await until('hold all late replies', async () => {
      assert.equal(answers.size, 0, 'unexpected OneBot result before restore');
      const status = await api('reliability');
      assert.equal(status.working + status.unknown, 0);
      return status.pending === rows.length;
    });
    const resting = await command('state');
    assert.equal((await api('reliability')).mode, 'passive');
    assert.equal(resting.inputs + batchOffset, summary.keyboardBatches);
    assert.equal(resting.clicks + clickOffset, summary.clicks);
    await command('restore');
    summary.heldReplies = (summary.heldReplies || 0) + rows.length;
  }
  await confirmActions(rows, initial);
}
function dispatchReply(row) {
  peer.send(
    JSON.stringify({
      action: 'send_private_msg',
      echo: 'accept-' + row.id,
      params: {
        user_id: row.uid,
        message: [
          { type: 'reply', data: { id: row.id } },
          { type: 'text', data: { text: reply(row) } },
        ],
      },
    }),
  );
}
async function confirmActions(rows, initial = null, start = Date.now()) {
  const trace = [];
  try {
    await until(
      'all OneBot action receipts',
      async () => {
        if (answers.size >= rows.length) return true;
        if (slowPane !== undefined && Date.now() - start >= trace.length * 2500) {
          const { pending, working, unknown } = await api('reliability');
          trace.push({ ms: Date.now() - start, replies: answers.size, pending, working, unknown });
        }
        return false;
      },
      Math.max(1, 45000 - (Date.now() - start)),
    );
    assert.ok(Date.now() - start < 45000, 'OneBot action receipt deadline');
  } finally {
    const elapsed = Date.now() - start;
    summary.maxActionWaitMs = Math.max(summary.maxActionWaitMs || 0, elapsed);
    if (slowPane !== undefined) {
      const firstMs = answers.size > 0 ? Math.max(0, firstAnswerAt - start) : undefined;
      const first = rows.find((r) => 'accept-' + r.id === answers.keys().next().value);
      summary.lastProbe = { round, elapsed, trace };
      const matched = initial && first ? initial.open === names[first.uid - 1] : undefined;
      summary.timings.push({ round, elapsed, firstMs, matched });
      if (summary.timings.length > 256) summary.timings.shift();
    }
  }
  for (const r of rows) {
    const response = answers.get('accept-' + r.id);
    assert.equal(response?.status, 'ok', response?.message || 'Missing action result');
    delivered(response.data.message_id);
    answers.delete('accept-' + r.id);
  }
  assert.equal(answers.size, 0);
  summary.onebot += rows.length;
}

// Keep sending while several other recipients have outstanding actions. A
// reply to a busy user must not consume a different user's next request.
async function runOverlap(order) {
  const inputs = [],
    sent = new Map();
  const burst = async (titles, body) => {
    const messages = titles.map((title) => ({ title, text: body }));
    inputs.push(...messages);
    await command('in', { messages });
  };
  const drain = () => {
    for (const event of events.splice(0).reverse()) {
      const row = { uid: event.user_id, id: event.message_id, text: event.raw_message };
      assert.ok(!sent.has(row.id), 'duplicate delivery from the bridge');
      assert.ok(names[row.uid - 1], 'unknown recipient');
      const seen = [...sent.values()].filter((r) => r.uid === row.uid).length;
      assert.equal(
        row.text,
        inputs.filter((m) => m.title === names[row.uid - 1])[seen]?.text,
        'wrong event order or event attached to another recipient',
      );
      sent.set(row.id, row);
      dispatchReply(row);
    }
  };
  const hot = order[4];
  const body = '交错消息 ' + (round % 3);
  await command('busy', { value: true });
  await burst([hot, hot, ...order], body);
  await until('queued replies before the next burst', async () => {
    drain();
    return sent.size >= 2 && (await api('reliability')).pending >= 1;
  });
  assert.equal(answers.size, 0, 'unexpected click while keyboard is busy');
  await burst(order.slice().reverse(), body);
  await command('busy', { value: false });
  await until('first response before traffic ends', () => {
    drain();
    return answers.size > 0;
  });
  await command('open', { title: order[1] });
  await burst([order[5], order[1], order[4]], '在途中 ' + round);
  await delay(260);
  drain();
  await burst([order[3], order[2], order[0]], '在途中 ' + round);
  await until(
    'all overlapping events',
    () => {
      drain();
      return sent.size >= inputs.length;
    },
    60000,
  );
  const rows = await readInputs(inputs);
  for (const r of rows) assert.deepEqual(sent.get(r.id), { uid: r.uid, id: r.id, text: r.text });
  await confirmActions(rows);
  summary.overlapRounds = (summary.overlapRounds || 0) + 1;
}
async function cutAtBoundary(stage) {
  const marker = join(dir, 'fixture-cut-' + round);
  await command('cut', { stage, sequence: round });
  await until('worker reached ' + stage, () => stat(marker).catch(() => false), 13000);
  if (stage.startsWith('worker-')) {
    await until('fixture-only worker exit', () => worker.exitCode !== null, 5000);
    assert.equal(worker.exitCode, 73);
    const snapshot = JSON.parse(await readFile(marker, 'utf8'));
    assert.equal(snapshot.stage, stage);
    switchOffset += snapshot.switches;
    batchOffset += snapshot.inputs;
    clickOffset += snapshot.clicks;
    await launchWorker();
    await ready();
    summary.workerCuts++;
  } else {
    assert.equal(await readFile(marker, 'utf8'), stage);
    const done = once(core, 'exit');
    core.kill();
    await done;
    await writeFile(marker + '.continue', 'ok');
    await launchCore();
    summary.coreCuts++;
  }
  assert.equal((await api('inbox')).cursor, cursor);
}
async function runHttp(rows, fault) {
  const reserved = [];
  if (values.crash) await command('busy', { value: true });
  const blocked = fault === 'replyWhileHidden';
  if (blocked) {
    await command('open', { title: names[0] });
    await command('hide', { title: names[5] });
    await until('verified sender six waiting', async () =>
      (await api('health')).chats.some((chat) => chat.uid === 6 && chat.delivery === 'pause'),
    );
    const hiddenSource = rows.find((r) => r.uid === 6);
    const reread = (await api('inbox?uid=6&after=' + (hiddenSource.id - 1))).items[0];
    assert.equal(reread.id, hiddenSource.id);
    assert.ok(reread.canReply && reread.replyDeferred, 'waiting HTTP reply not offered');
  }
  if (fault === 'lostReceipt') await command('interrupt', { title: names[(round + 1) % names.length] });
  if (['busy', 'delayInput'].includes(fault)) await command(fault, { value: true });
  for (let uid = 6; uid >= 1; uid--) {
    for (const row of rows.filter((r) => r.uid === uid)) {
      assert.ok(row.canReply, 'inbox refused reply for uid ' + uid + ' flow ' + row.flow);
      const endpoint = 'messages/' + row.id + '/reply',
        body = { uid, text: reply(row) };
      const job = await api(endpoint, body);
      if (blocked && uid === 6) assert.ok(job.replyDeferred && job.state === 'pending');
      if (reserved.length === 0) {
        const again = await api(endpoint, body);
        assert.equal(again.id, job.id);
        summary.refusedDuplicateSubmissions++;
      }
      reserved.push({ id: job.id, uid, source: row.id, ...(repeatHttp ? { endpoint, body } : {}) });
    }
  }
  if (['busy', 'delayInput'].includes(fault)) {
    await delay(1500);
    await command(fault, { value: false });
  }
  if (values.crash) await cutAtBoundary(fault);
  const inspect = () => Promise.all(reserved.map((j) => api('outbox/' + j.id)));
  if (blocked) {
    await until(
      'other HTTP replies confirmed while six is unavailable',
      async () => {
        const jobs = await inspect();
        for (const job of jobs.filter((j) => j.uid === 6))
          assert.ok(job.replyDeferred && job.state === 'pending' && job.attempts === 0);
        return jobs.filter((j) => j.uid !== 6).every((j) => j.state === 'sent');
      },
      60000,
    );
    summary.heldHttpReplies = (summary.heldHttpReplies || 0) + reserved.filter((j) => j.uid === 6).length;
    await command('hide', { title: '' });
  }
  if (fault === 'lostReceipt') {
    await until('one unresolved click while other contacts progressed', async () => {
      const jobs = await inspect();
      return jobs.some((j) => j.state === 'unknown') && jobs.some((j) => j.state === 'sent');
    });
    if (reboot > 0) await restart();
  }
  const waitFrom = Date.now();
  const receipts = await until(
    'all HTTP receipts',
    async () => {
      const jobs = await inspect();
      const bad = jobs.find((j) => j.state === 'failed');
      if (bad) throw Error('HTTP action failed: ' + bad.reason);
      return jobs.every((j) => j.state === 'sent') && jobs;
    },
    60000,
  );
  receipts.forEach((r, i) => {
    const job = reserved[i];
    assert.equal(r.uid, job.uid);
    assert.equal(r.sourceId, job.source);
    delivered(r.outgoingId);
  });
  summary.http += receipts.length;
  if (repeatHttp) {
    assert.equal(reserved.length, 8);
    lastHttpBatch = reserved.map((item, i) => ({ ...item, outgoingId: receipts[i].outgoingId }));
    return Date.now() - waitFrom;
  }
}

// Independent regression for a missed 60 s HTTP deadline in a long MSAA run.
// Hold the injected fault until the desktop has actually tried the row. The
// hot sender changes each round. Each source keeps its own ID even if the same
// user has repeated the same text three times in the burst.
let lastHttpBatch = [];
async function repeatHttpBatch(order) {
  const before = await command('state');
  assert.ok(Number.isSafeInteger(before.failedSelections), 'rebuild the Windows test driver');
  const messages = [...order, order[0], order[0]].map((title) => ({ title, text: '同文消息 ' + (round % 3) }));
  await command('failSelection', { title: order[0] });
  const started = Date.now();
  await command('in', { messages });
  await delay(2600);
  await until('failed row actually attempted', async () => (await command('state')).failedSelections > before.failedSelections);
  summary.forcedRejections++;
  await command('failSelection', { title: '' });
  const rows = await readInputs(messages);
  const inboundMs = Date.now() - started;
  assert.equal(new Set(rows.map((r) => r.id)).size, 8);
  await command('open', { title: order[2] });
  const submit = Date.now();
  const receiptMs = await runHttp(rows, 'selectionFailed');
  assert.ok(receiptMs > 0 && receiptMs < 60_000, 'all HTTP receipts within the original deadline');
  summary.httpTimings.push({ round, inboundMs, receiptMs, totalReplyMs: Date.now() - submit });
  if (summary.httpTimings.length > 256) summary.httpTimings.shift();
}

async function replayLastHttpBatch() {
  assert.equal(lastHttpBatch.length, 8);
  await until('all six chats available after restart', async () => (await api('reliability')).writable === 6);
  for (const item of lastHttpBatch) {
    const response = await api(item.endpoint, item.body);
    assert.equal(response.id, item.id);
    assert.equal(response.state, 'sent');
    const receipt = await api('outbox/' + item.id);
    assert.equal(receipt.uid, item.uid);
    assert.equal(receipt.sourceId, item.source);
    assert.equal(receipt.outgoingId, item.outgoingId);
    assert.equal(receipt.state, 'sent');
    summary.replayedAfterRestart++;
  }
  await delay(850);
  const frame = await command('state');
  assert.equal(frame.clicks + frame.inputs + frame.pending, 0, 'a replay caused fresh desktop activity');
  assert.deepEqual(frame.counts, expected.map((list) => list.length));
  assert.equal((await api('inbox?after=' + cursor)).items.length, 0);
  const status = await api('reliability');
  assert.equal(status.pending + status.working + status.unknown, 0);
}
async function testSession(fault) {
  // Run with OneBot enabled to prove the local test never escapes to it.
  const session = await api('test', { uids: [6, 4, 1, 3, 5, 2], rounds: 1 });
  const batch = session.items.map((i) => ({ title: names[i.uid - 1], text: i.code }));
  for (const item of session.items) expected[item.uid - 1].push(item.reply);
  const began = Date.now();
  await inject(batch, fault);
  const source = await readInputs(batch);
  const inboundMs = Date.now() - began;
  const result = await until('local test results', async () => {
    const state = await api('test/' + session.id);
    return state.confirmed === 6 && state;
  });
  for (const s of result.items) {
    assert.equal(s.state, 'sent');
    assert.equal(s.sourceId, source.find((row) => row.uid === s.uid)?.id);
    delivered(s.outgoingId);
  }
  summary.testCode += 6;
  if (slowTitle !== undefined) {
    summary.titleTimings.push({ round, inboundMs, confirmedMs: Date.now() - began });
    if (summary.titleTimings.length > 256) summary.titleTimings.shift();
  }
}
// A repeated body equal to the previous outgoing keeps the same preview,
// timestamp, position and unread state. Use a real monotonic clock throughout.
async function runQuiet() {
  await command('idle', { value: false });
  await delay(4500);
  const before = await command('state');
  const batch = names
    .filter((title) => title !== before.open)
    .map((title) => ({
      title,
      text: expected[names.indexOf(title)].at(-1) ?? 'anchor-' + title[0],
    }));
  assert.equal(batch.length, 5);
  await command('in', { messages: batch });
  await delay(round === 1 ? 96_000 : 3_000);
  const still = await command('state');
  assert.equal(still.switches, before.switches, 'interrupted a busy desktop for a quiet check');
  assert.equal((await api('inbox?after=' + cursor)).items.length, 0, 'unexpected cue during quiet setup');
  const start = Date.now();
  await command('idle', { value: true });
  const source = await readInputs(batch, 145_000);
  await command('idle', { value: false });
  const time = Date.now() - start;
  assert.ok(time >= 15000, 'quiet checks must be spaced apart');
  summary.maxQuietMs = Math.max(time, summary.maxQuietMs || 0);
  await runOnebot(source);
  summary.quietRecovered = (summary.quietRecovered || 0) + batch.length;
}
async function verify() {
  const state = await command('state');
  const frames = await command('historyFrames');
  for (const kind of ['flat', 'wrapped']) {
    assert.ok(Number.isSafeInteger(frames[kind]) && frames[kind] > 0, 'missing history layout ' + kind);
    summary.historyFrames[kind] += frames[kind];
  }
  summary.dualLayoutRounds++;
  summary.keyboardBatches = batchOffset + state.inputs;
  summary.clicks = clickOffset + state.clicks;
  summary.switches = switchOffset + state.switches;
  if (values.msaa) {
    assert.ok(state.msaa && state.msaa.captures > 0 && state.msaa.objects > state.msaa.captures);
    summary.msaa = {
      captures: captureOffset + state.msaa.captures,
      staleSkips: staleOffset + state.msaa.staleSkips,
      skipsByFrame: checkedSkips(state).map((n, i) => n + frameOffsets[i]),
      objects: nodeOffset + state.msaa.objects,
      maxNodes: Math.max(summary.msaa?.maxNodes || 0, state.msaa.maxNodes),
      maxCaptureMs: Math.max(summary.msaa?.maxCaptureMs || 0, state.msaa.maxCaptureMs),
    };
  }
  assert.equal(summary.received, summary.confirmed);
  assert.equal(summary.clicks, summary.confirmed, 'multiple clicks or missing receipt');
  assert.equal(summary.keyboardBatches, summary.clicks, 'unequal input and click counts');
  assert.deepEqual(
    state.counts,
    expected.map((list) => list.length),
    'wrong recipient or duplicate',
  );
  for (const [index, list] of expected.entries())
    if (list.length)
      assert.deepEqual(
        state.recent[index].slice(-Math.min(6, list.length)),
        list.slice(-6),
        'wrong reply ordering',
      );
  assert.equal(summary.duplicateIncoming, 0);
  assert.equal(events.length, 0, 'unexpected OneBot event');
  const status = await api('reliability');
  assert.equal(status.pending + status.working + status.unknown, 0, 'uncleared queue');
  const health = await api('health');
  assert.equal(health.counts.failed, 0);
  assert.equal(health.counts.unknown, 0);
  assert.equal((await api('inbox?after=' + cursor)).items.length, 0);
  summary.peakHeapMB = Math.max(summary.peakHeapMB, Math.round(state.heap / 1048576));
  summary.maxWorkerMB = Math.max(summary.maxWorkerMB, Math.round(state.memory / 1048576));
  summary.maxCoreMB = Math.max(summary.maxCoreMB, status.serviceMemoryMB ?? 0);
  if (round === 1 || round % 10 === 0) {
    summary.samples.push({
      round,
      minutes: Math.floor((Date.now() - started) / 60000),
      handoffs: summary.switches,
      workerMB: Math.round(state.memory / 1048576),
      coreMB: status.serviceMemoryMB,
    });
    if (summary.samples.length > 240) summary.samples.splice(1, 1);
  }
}
const cycle = [
  ['onebot', ''],
  ['http', 'busy'],
  ['onebot', 'rowHidden'],
  ['http', 'selectionFailed'],
  ['onebot', 'slowHistory'],
  ['http', 'delayInput'],
  ['test', 'delayedSelection'],
  ['http', 'lostReceipt'],
  ['onebot', 'minimized'],
  ['http', 'replyWhileHidden'],
  ['onebot', 'replyWhileMinimized'],
  ['test', ''],
];
try {
  await save();
  await launch();
  for (
    round = 1;
    round <= maxRounds && !stop && (!seconds || Date.now() - started < seconds * 1000);
    round++
  ) {
    const begin = Date.now();
    const [mode, fault] = sidebarGap ? [round % 2 ? 'http' : 'onebot', 'sidebarGap']
      : busyQuiet ? ['quietAfterTraffic', '']
      : values.backlog ? ['http', backlogCases[(round - 1) % backlogCases.length]]
      : repeatHttp ? ['http', 'selectionFailed']
      : slowTitle !== undefined
      ? ['test', 'delayedSelection']
      : slowPane !== undefined
        ? ['onebot', 'slowHistory']
        : values.quiet
          ? ['quiet', '']
          : values.overlap
            ? ['overlap', '']
            : values.crash
              ? ['http', ['worker-typed', 'worker-clicked', 'core-typed', 'core-clicked'][(round - 1) % 4]]
              : cycle[(round - 1) % cycle.length];
    summary.running = { round, mode, fault };
    if (reboot > 0 && round > 1 && (round - 1) % reboot === 0) {
      await restart();
      if (repeatHttp) await replayLastHttpBatch();
    }
    await enable(mode !== 'http');
    const order = [...names.slice(round % 6), ...names.slice(0, round % 6)];
    if (!keepPane && !values.backlog && !busyQuiet && !sidebarGap) await command('open', { title: order[4] });
    if (sidebarGap) {
      await runSidebarGap({ mode, order, names, command, api, until, cursor, readInputs, reply, delivered,
        dispatchReply, events, answers, confirmActions, runOnebot, runHttp, round, summary });
    } else if (busyQuiet) {
      await runBusyQuiet({ api, command, names, round, summary, readInputs, runOnebot, expected, until, cursor: () => cursor });
    } else if (values.backlog) {
      await runBacklog({ api, names, command, round, fault, cursor, until, readInputs, reply, restart, delivered, summary });
    } else if (repeatHttp) {
      await repeatHttpBatch(order);
    } else if (mode === 'quiet') {
      await runQuiet();
    } else if (mode === 'overlap') {
      await runOverlap(order);
    } else if (mode === 'test') {
      await testSession(fault);
    } else {
      const inputs = order.map((title) => ({ title, text: '同文消息 ' + (round % 3) }));
      if (slowPane === undefined && round % 3 === 1) inputs.push({ ...inputs[0] }, { ...inputs[0] });
      await inject(inputs, fault);
      const rows = await readInputs(inputs);
      if (!keepPane) await command('open', { title: order[2] });
      if (mode === 'onebot') await runOnebot(rows, fault);
      else await runHttp(rows, fault);
    }
    if (fault === 'delayedSelection') await command('lag', { frames: 0 });
    if (fault === 'slowHistory') await command('historyLag', { frames: 0 });
    if (fault) recovery(fault);
    await verify();
    latency.push(Date.now() - begin);
    summary.completed = round;
    delete summary.running;
    await save();
    if (round % 120 === 0) console.log('verified rounds', round, 'sent', summary.confirmed);
    const wait = period * 1000 - (Date.now() - begin);
    if (wait > 0 && round < maxRounds)
      await delay(seconds ? Math.max(0, Math.min(wait, started + seconds * 1000 - Date.now())) : wait);
  }
  if (!stop && repeatHttp) {
    await restart();
    await replayLastHttpBatch();
    assert.equal(summary.http, summary.completed * 8);
    assert.equal(summary.forcedRejections, summary.completed);
    assert.equal(summary.replayedAfterRestart, summary.restarts * 8);
  }
  await shutdown();
  const db = new DatabaseSync(join(dir, 'messages.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM messages WHERE direction='in'").get().n,
      summary.received,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM messages WHERE direction='out'").get().n,
      summary.confirmed,
    );
    assert.equal(db.prepare("SELECT COUNT(*) n FROM outbox WHERE state!='sent'").get().n, 0);
    const all = db
      .prepare(
        'SELECT c.uid,o.text FROM outbox o JOIN messages m ON m.id=o.source JOIN conversations c ON c.id=m.cid ORDER BY o.outgoing',
      )
      .all();
    for (const [index, list] of expected.entries())
      assert.deepEqual(
        all.filter((o) => o.uid === index + 1).map((o) => o.text),
        list,
        'cross-delivery in ledger',
      );
  } finally {
    db.close();
  }
  const agent = new DatabaseSync(join(dir, 'agent.sqlite'), { readOnly: true });
  try {
    assert.equal(agent.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(agent.prepare('SELECT COUNT(*) n FROM attempts').get().n, summary.confirmed);
    assert.equal(agent.prepare('SELECT COUNT(*) n FROM inbox').get().n, summary.received);
    assert.equal(agent.prepare('SELECT COUNT(*) n FROM rejected').get().n, 0);
    summary.remainingDraftMarkers = agent.prepare('SELECT COUNT(*) n FROM drafts').get().n;
    assert.equal(summary.remainingDraftMarkers, 0);
  } finally {
    agent.close();
  }
  summary.verifiedStorage = true;
  if (!stop) assert.ok(summary.completed > 0, 'no complete rounds');
  assert.equal(summary.duplicateIncoming, 0);
  assert.equal(events.length, 0, 'late OneBot replays');
  summary.result = stop ? 'stopped' : 'pass';
} catch (e) {
  summary.result = 'fail';
  summary.errors.push(String(e.message).slice(0, 400));
  try {
    const { pending, working, unknown, heartbeatAgeMs } = await api('reliability');
    summary.failureState = { pending, working, unknown, heartbeatAgeMs, answers: answers.size };
    summary.routes = (await api('health')).chats;
    summary.audit = (await api('activity')).slice(0, 14);
    const state = await command('state');
    summary.lastView = {
      open: state.open,
      switches: state.switches,
      counts: state.counts,
      pending: state.pending,
      inputs: state.inputs,
      clicks: state.clicks,
      ...(values.msaa ? { msaa: state.msaa } : {}),
    };
  } catch {}
  throw e;
} finally {
  for (const c of bridge.clients) c.terminate();
  bridge.close();
  await shutdown();
  await save();
  console.log(
    JSON.stringify({
      result: summary.result,
      completed: summary.completed,
      confirmed: summary.confirmed,
      errors: summary.errors,
    }),
  );
}
