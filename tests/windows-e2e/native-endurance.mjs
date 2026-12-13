// Real WinForms controls, packaged tray, supervised children and the existing loopback OneBot peer.
// Invoked through run.mjs --native-soak. No official account or settings are used.
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { publishSnapshot } from './publish-snapshot.mjs';
import { resolve, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  actionReplies, checkedElapsed, checkReceiptIds, nativeDeadlineMs, observeNativeBatch, verifyPersistedIds,
} from './native-receipts.mjs';

export async function soakOptions() {
  const { values } = parseArgs({
    options: {
      'native-soak': { type: 'boolean' },
      tag: { type: 'string', default: String(Date.now()) },
      seconds: { type: 'string', default: '60' },
      interval: { type: 'string', default: '24' },
      restart: { type: 'string', default: '40' },
    },
  });
  const seconds = Number(values.seconds),
    interval = Number(values.interval),
    restart = Number(values.restart);
  assert.ok(
    values['native-soak'] && process.env.DSL_PACKAGE,
    'Native soak needs a packaged runtime and --native-soak',
  );
  assert.ok(
    [seconds, interval, restart].every((n) => Number.isInteger(n) && n >= 0 && n <= 604800) &&
      seconds > 0 &&
      interval >= 6,
  );
  assert.match(values.tag, /^[a-zA-Z0-9_-]{1,48}$/);
  const dir = resolve('artifacts/tests');
  await mkdir(dir, { recursive: true });
  const report = join(dir, 'native-' + values.tag + '.json');
  await writeFile(report, JSON.stringify({ state: 'starting' }) + '\n', { flag: 'wx' });
  return { seconds, interval, restart, report };
}

export async function runNative(o, { home, fixture, api, restartTray, wire, events }) {
  const digest = async (name) =>
    createHash('sha256')
      .update(await readFile(join(process.env.DSL_PACKAGE, name)))
      .digest('hex');
  const report = {
    suite: 'WinForms UIA, rolling chat window, packaged tray and reverse OneBot',
    isolated: true,
    syntheticWindow: true,
    packaged: true,
    senders: 2,
    workerSHA256: await digest('DouShanLuma.Agent.dll'),
    coreSHA256: await digest('dist/server.cjs'),
    nodeSHA256: await digest('runtime/node.exe'),
    version: (await api('health')).version,
    requestedSeconds: o.seconds,
    intervalSeconds: o.interval,
    restartEvery: o.restart,
    started: new Date().toISOString(),
    completed: 0,
    received: 0,
    confirmed: 0,
    clicks: 0,
    switches: 0,
    trayRestarts: 0,
    workerRestarts: 0,
    coreRestarts: 0,
    maxWorkerMB: 0,
    maxCoreMB: 0,
    slowRounds: 0,
    deadlineMs: nativeDeadlineMs,
    checkedReceiptIds: 0,
    restartsVerified: 0,
    priorReceiptReads: 0,
    finalReceiptReads: 0,
    ignoredEditorInput: 0,
    activations: 0,
    samples: [],
    errors: [],
  };
  const start = Date.parse(report.started),
    roundTimes = [];
  const save = async () => {
    report.updated = new Date().toISOString();
    report.wallSeconds = Math.floor((Date.parse(report.updated) - start) / 1000);
    const sorted = roundTimes.toSorted((a, b) => a - b);
    const quantile = (f) => sorted[Math.ceil(f * sorted.length) - 1] ?? 0;
    report.roundMs = { median: quantile(0.5), p95: quantile(0.95), p99: quantile(0.99), max: quantile(1) };
    await writeFile(o.report + '.tmp', JSON.stringify(report, null, 2) + '\n');
    await publishSnapshot(o.report + '.tmp', o.report);
  };
  const open = () => new DatabaseSync(join(home, 'messages.sqlite'), { readOnly: true });
  const seen = new Set(),
    uids = new Map();
  const recorded = [];
  const inspect = (after = lastId) => {
    const db = open();
    try {
      return db
        .prepare(
          `SELECT m.id, c.uid, t.native AS sender, m.text AS input,
        t.account, c.native AS conversation, m.native AS sourceNative, o.id AS jobId,
        o.outgoing, reply.native AS receiptNative,
        o.text AS answer,o.state,o.reason,o.attempts,m.flow,reply.text AS output,reply.cid = m.cid AS sameChat
        FROM messages m JOIN conversations c ON c.id=m.cid JOIN contacts t ON t.id=c.uid
        LEFT JOIN outbox o ON o.source=m.id LEFT JOIN messages reply ON reply.id=o.outgoing
        WHERE m.direction='in' AND m.id>? ORDER BY m.id`,
        )
        .all(after);
    } finally {
      db.close();
    }
  };
  let lastId = 0;
  let observation;
  const recheckLedger = () => {
    const ledger = new DatabaseSync(join(home, 'agent.sqlite'), { readOnly: true });
    try {
      const attempts = ledger.prepare('SELECT id, job, result FROM attempts').all();
      return verifyPersistedIds(recorded, inspect(0), attempts);
    } finally {
      ledger.close();
    }
  };
  const reply = (id, text) => 'R' + id + ' ' + text;
  const readState = async () => {
    const h = await api('reliability');
    report.maxWorkerMB = Math.max(report.maxWorkerMB, h.workerMemoryMB || 0);
    report.maxCoreMB = Math.max(report.maxCoreMB, h.serviceMemoryMB || 0);
    report.workerRestarts = Math.max(report.workerRestarts, h.workerRestarts);
    report.coreRestarts = Math.max(report.coreRestarts, h.coreRestarts);
    return h;
  };
  try {
    await save();
    let current = await fixture({ op: 'state' });
    assert.ok(current.rolling, 'A non-rolling test window was started');
    // The selector driver can do a read-only check in another conversation at
    // any time. Compare all messages and clicks, then use the fresh selection.
    const checkTranscript = async () => {
      const snapshot = await fixture({ op: 'state' });
      assert.equal(snapshot.received, current.received);
      assert.equal(snapshot.sent, current.sent, 'Unexpected repeated send');
      assert.equal(snapshot.invocations, current.invocations, 'Unexpected click during an idle interval');
      assert.deepEqual(snapshot.chats, current.chats, 'Changed transcript without a new arrival');
      return snapshot;
    };
    for (let round = 1; Date.now() - start < 1000 * o.seconds; round++) {
      const started = Date.now();
      if (o.restart && round > 1 && (round - 1) % o.restart === 0) {
        await restartTray();
        report.trayRestarts++;
        report.priorReceiptReads += recheckLedger();
        report.restartsVerified++;
      }
      current = await checkTranscript();
      const priorSwitches = current.switches;
      assert.equal(events.length, 0, 'Late event replayed');
      const other = current.active === 'A' ? 'B' : 'A',
        active = current.active;
      const make = (key, n) => ({
        key,
        text: round % 5 === 0 ? '一模一样' : '轮' + round + ' ' + key + ' ' + n,
      });
      const first = make(other, 1),
        second = make(active, 1),
        third = make(active, 2),
        fourth = make(other, 2);
      const inputs = [first, second, third, fourth];
      observation = observeNativeBatch(round);
      const turn = performance.now();
      await fixture({ op: 'in_batch', messages: [first, second, third], duringOpen: fourth });
      let rows;
      for (;;) {
        rows = inspect();
        assert.ok(rows.length <= 4 && events.length <= 4, 'Extra inbound message');
        const at = performance.now();
        const replies = actionReplies(wire);
        assert.ok(replies.length <= 4, 'Extra OneBot action result');
        observation.sample(Math.ceil(at - turn), rows, events.length, replies.length);
        const elapsed = checkedElapsed(turn, at);
        if (replies.length === 4 && rows.length === 4 && rows.every((m) => m.state === 'sent')) break;
        assert.ok(
          rows.every((m) => m.state !== 'failed'),
          'Definite send failure',
        );
        await sleep(Math.min(240, nativeDeadlineMs - elapsed));
      }
      const responseTime = checkedElapsed(turn, performance.now());
      if (responseTime > 18000) report.slowRounds++;
      roundTimes.push(responseTime);
      current = await fixture({ op: 'state' });
      assert.equal(current.received, 4 * round);
      assert.equal(current.sent, 4 * round);
      assert.equal(current.invocations, 4 * round);
      assert.ok(current.switches > priorSwitches, 'No switch to background contact');
      assert.equal(events.length, 4);
      for (const row of rows) {
        assert.ok(['A', 'B'].includes(row.sender));
        assert.ok(!seen.has(row.id), 'Replayed inbound ID');
        seen.add(row.id);
        const matching = events.filter((e) => e.message_id === row.id);
        assert.equal(matching.length, 1);
        const event = matching[0];
        assert.equal(event.user_id, row.uid);
        assert.equal(event.message[0].data.text, row.input);
        if (!uids.has(row.sender)) uids.set(row.sender, row.uid);
        assert.equal(row.uid, uids.get(row.sender), 'Route identity changed');
        assert.equal(row.sameChat, 1);
        assert.equal(row.answer, reply(row.id, row.input));
        assert.equal(row.output, row.answer);
      }
      assert.equal(new Set(uids.values()).size, 2);
      for (const sender of ['A', 'B']) {
        const source = inputs.filter((m) => m.key === sender).map((m) => m.text);
        const owned = rows.filter((row) => row.sender === sender);
        assert.deepEqual(
          owned.map((row) => row.input),
          source,
          'Incoming order or recipient changed',
        );
        const chat = current.chats[sender];
        assert.deepEqual(
          chat
            .filter((m) => !m.out)
            .slice(-2)
            .map((m) => m.body),
          source,
        );
        assert.deepEqual(
          chat
            .filter((m) => m.out)
            .slice(-2)
            .map((m) => m.body),
          owned.map((row) => row.answer),
          'Actual window misdelivery',
        );
        assert.ok(chat.length <= 20, 'Window transcript was not bounded');
      }
      checkReceiptIds(rows, current.chats, wire);
      const health = await readState();
      assert.equal(health.pending + health.working + health.unknown, 0);
      if (round === 1 || round % 10 === 0) {
        report.samples.push({
          round,
          elapsedSeconds: Math.floor((Date.now() - start) / 1000),
          workerMB: health.workerMemoryMB,
          coreMB: health.serviceMemoryMB,
          roundMs: responseTime,
        });
        if (report.samples.length > 240) report.samples.splice(1, 1);
      }
      recorded.push(...rows);
      report.checkedReceiptIds = recorded.length;
      lastId = rows.at(-1).id;
      if (!report.slowestBatch || responseTime > report.slowestBatch.durationMs) {
        report.slowestBatch = { ...observation.times, durationMs: responseTime };
      }
      observation = undefined;
      report.completed = round;
      report.received = seen.size;
      report.confirmed += 4;
      report.clicks = current.invocations;
      report.ignoredEditorInput = current.ignoredEditorInput;
      report.activations = current.activations;
      report.switches = current.switches;
      events.length = 0;
      wire.length = 0;
      await save();
      if (round % 100 === 0) console.log('verified native rounds', round, 'sent', report.confirmed);
      const wait = Math.min(start + o.seconds * 1000, started + o.interval * 1000) - Date.now();
      if (wait > 0) await sleep(wait);
    }
    assert.ok(report.completed > 0);
    const db = open();
    try {
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM messages WHERE direction='in'").get().n,
        report.received,
      );
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM messages WHERE direction='out'").get().n,
        report.confirmed,
      );
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state='sent'").get().n,
        report.confirmed,
      );
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE state<>'sent'").get().n, 0);
    } finally {
      db.close();
    }
    report.switches = (await checkTranscript()).switches;
    assert.equal(events.length, 0);
    report.finalReceiptReads = recheckLedger();
    assert.equal(report.finalReceiptReads, report.confirmed);
    assert.equal(report.restartsVerified, report.trayRestarts);
    const agent = new DatabaseSync(join(home, 'agent.sqlite'), { readOnly: true });
    try {
      assert.equal(agent.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      assert.equal(agent.prepare('SELECT COUNT(*) AS n FROM attempts').get().n, report.confirmed);
      report.remainingDraftMarkers = agent.prepare('SELECT COUNT(*) AS n FROM drafts').get().n;
      assert.equal(report.remainingDraftMarkers, 0);
    } finally {
      agent.close();
    }
    report.verifiedStorage = true;
    report.result = 'pass';
  } catch (e) {
    report.errors.push(e.message.slice(0, 240));
    report.result = 'fail';
    if (observation) report.interruptedBatch = observation.times;
    try {
      const h = await readState();
      const fixtureState = await fixture({ op: 'state' });
      report.last = {
        mode: h.mode,
        detail: h.detail,
        heartbeatAgeMs: h.heartbeatAgeMs,
        working: h.working,
        unknown: h.unknown,
        switches: fixtureState.switches,
        invocations: fixtureState.invocations,
        ignoredEditorInput: fixtureState.ignoredEditorInput,
        activations: fixtureState.activations,
        received: fixtureState.received,
        sent: fixtureState.sent,
        pending: h.pending,
        trace: await fixture({ op: 'trace' }),
        incomingRows: inspect(),
        events: events.map((m) => ({ uid: m.user_id, id: m.message_id })),
        actions: wire
          .filter((m) => m.echo)
          .map((m) => ({ echo: m.echo, retcode: m.retcode, message: m.message })),
        activity: (await api('activity')).slice(0, 12).map((a) => ({ event: a.event, reason: a.reason })),
      };
    } catch {}
    throw e;
  } finally {
    await save();
    console.log(
      JSON.stringify({
        native: report.result,
        rolls: report.completed,
        sent: report.confirmed,
        errors: report.errors,
      }),
    );
  }
}
