// Exercise a real packaged Core and job object while the isolated Windows
// adapter has clicked, but its result has not yet reached the service.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

// Valid requests from a slow local program. One body completes after the
// scheduler stops, another client leaves its last chunk unwritten.
async function delayedBody(port) {
  const req = request({
    host: '127.0.0.1', port, method: 'PUT', path: '/api/settings',
    headers: { 'X-DSL-Local': '1', 'Content-Type': 'application/json', Expect: '100-continue' },
    signal: AbortSignal.timeout(7500),
  });
  const ready = once(req, 'continue');
  const done = new Promise((resolve) => {
    req.on('error', (err) => resolve(err.code));
    req.on('response', (reply) => { reply.resume(); resolve(reply.statusCode); });
  });
  req.flushHeaders();
  await ready;
  req.write('{');
  return { req, done };
}

export async function checkExitRace({ home, port, start, shutdown, api, raw, command, incoming, until, ok, summary }) {
  assert.equal(await readFile(join(home, 'synthetic-window.flag'), 'utf8'), 'synthetic only');
  Object.assign(summary, {
    suite: 'Windows tray exit after click, result delivery and reconciliation',
    editor: 'Hidden WinForms, real oleacc and simulated keyboard',
    restarts: 0, clicks: 0, inputs: 0, exits: [],
  });
  const names = ['Alice', 'Bob', 'Cara'];
  const token = randomBytes(32).toString('hex');
  const bridge = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(bridge, 'listening');
  const events = [], results = [];
  let client;
  const log = join(home, 'logs/core.log');
  const rows = async () => (await api('inbox?after=0')).items;
  bridge.on('connection', (ws, req) => {
    if (req.headers.authorization !== 'Bearer ' + token) return ws.terminate();
    client = ws;
    ws.on('message', (wire) => {
      const frame = JSON.parse(wire);
      if (frame.post_type === 'message') events.push(frame);
      if (frame.echo) results.push(frame);
    });
  });
  const state = () => {
    const db = new DatabaseSync(join(home, 'messages.sqlite'), { readOnly: true });
    try {
      return db.prepare(`
        SELECT o.id,o.source,o.state,o.attempts,o.outgoing,w.uid AS held
        FROM outbox o LEFT JOIN websocket_turns w ON w.job=o.id ORDER BY o.id`).all();
    } finally {
      db.close();
    }
  };
  async function send(uid, gate) {
    await until('connected to loopback bot', async () => (await api('health')).network.events);
    await incoming([names[uid - 1], '相同内容']);
    await until('single inbound ' + uid, () => events.length >= uid);
    const event = events.at(-1);
    assert.deepEqual([events.length, event.user_id, event.raw_message], [uid, uid, '相同内容']);
    if (gate) await command('cut', { stage: uid === 1 ? 'core-clicked' : 'tray-clicked', sequence: uid });
    client.send(JSON.stringify({
      action: 'send_private_msg', echo: 'exit-' + uid,
      params: {
        user_id: uid, message: [
          { type: 'reply', data: { id: event.message_id } },
          { type: 'text', data: { text: '已收到 ' + uid } },
        ],
      },
    }));
    return event;
  }
  async function verifySaved(uid) {
    const items = await until('restored receipts', async () => {
      const list = await rows();
      return list.length === uid && list.every((row) => row.state === 'sent') && list;
    });
    const desktop = await command('state');
    const saved = state();
    assert.equal(saved.length, uid);
    for (let i = 0; i < names.length; i++) {
      assert.deepEqual(desktop.replies[names[i]], i < uid ? ['已收到 ' + (i + 1)] : []);
      if (i >= uid) continue;
      const r = await api('outbox/' + items[i].jobId);
      assert.deepEqual([items[i].id, r.uid, r.sourceId, r.state, r.outgoingId, r.attempts],
        [events[i].message_id, i + 1, events[i].message_id, 'sent', saved[i].outgoing, 1]);
      assert.ok(r.outgoingId);
    }
    assert.equal(new Set(saved.map((r) => r.outgoing)).size, uid);
    return desktop;
  }
  try {
    await start();
    const snapshot = await api('test');
    summary.version = snapshot.version;
    assert.deepEqual(snapshot.contacts.map((r) => r.name), names);
    const settings = await api('settings');
    await api('settings', {
      rules: { ...settings.rules, enabled: true, perMinute: 60 },
      network: { mode: 'reverse', url: 'ws://127.0.0.1:' + bridge.address().port + '/ws', token },
    }, 'PUT');
    for (const uid of [1, 2]) {
      const timely = uid === 1;
      const marker = join(home, 'fixture-cut-' + uid);
      const event = await send(uid, true);
      await until('clicked but not acknowledged', () => existsSync(marker));
      const boundary = JSON.parse(await readFile(marker, 'utf8'));
      assert.deepEqual(boundary, {
        stage: timely ? 'core-clicked' : 'tray-clicked',
        clicks: 1, inputs: 1, target: names[uid - 1], text: '已收到 ' + uid,
      });
      summary.clicks += boundary.clicks;
      summary.inputs += boundary.inputs;
      const before = state().at(-1);
      assert.deepEqual([before.source, before.state, before.attempts, before.held],
        [event.message_id, 'working', 1, uid]);
      // Use the production dashboard change stream as a barrier. It closes
      // only after the scheduler is stopped. The later reply cannot race ahead.
      const slow = timely ? await delayedBody(port) : undefined;
      const stream = await raw('changes');
      assert.equal(stream.status, 200);
      const closed = stream.text();
      const release = () => writeFile(marker + '.continue', 'release', { flag: 'wx' });
      const exit = shutdown(timely ? undefined : async (worker) => {
        const ended = once(worker, 'exit', { signal: AbortSignal.timeout(5000) });
        await release();
        const [code] = await ended;
        assert.equal(code, 73);
        summary.workerInterruptedAfterClick = true;
      });
      // The release is ordered after the dashboard closes, so an early
      // supervisor failure must also be observed here and awaited below.
      exit.catch(() => {});
      let refused;
      try {
        assert.match(await closed, /event: ready/);
        if (timely) {
          refused = (await raw('health')).status;
          slow.req.end('}');
          summary.lateBodyStatus = await slow.done;
          assert.equal(summary.lateBodyStatus, 503);
          await delay(200);
        }
      } finally {
        if (timely) await release();
        await exit;
      }
      const after = state().at(-1);
      const lifetime = summary.cleanCoreExits.at(-1);
      assert.equal(after.id, before.id);
      assert.equal(after.attempts, 1);
      summary.exits.push({
        uid, state: after.state, held: after.held === uid, elapsedMs: lifetime.elapsedMs,
        resultCount: results.length, refused,
      });
      if (timely) {
        assert.equal(refused, 503);
        assert.deepEqual([after.state, after.held], ['sent', null]);
        assert.equal(results.length, 1);
        assert.deepEqual([results[0].echo, results[0].status, results[0].data.message_id],
          ['exit-1', 'ok', after.outgoing]);
      } else {
        assert.deepEqual([after.state, after.held, results.length], ['working', 2, 1]);
        assert.ok(lifetime.elapsedMs >= 1800 && lifetime.elapsedMs < 3500);
      }
      await start();
      summary.restarts++;
      const replay = await verifySaved(uid);
      assert.deepEqual([replay.inputs, replay.clicks.length], [0, 0]);
      assert.equal(state().at(-1).held, timely ? null : 2);
      assert.equal(events.length, uid);
      ok(timely ? 'Reply completed after exit request and reached its original socket exactly once'
        : 'Timed-out reply reconciled without typing again or clearing the sender protection');
    }
    await send(3, false);
    await until('third contact response', () => results.length >= 2);
    const desktop = await verifySaved(3);
    assert.deepEqual([desktop.inputs, desktop.clicks.length], [1, 1]);
    summary.clicks += desktop.clicks.length;
    summary.inputs += desktop.inputs;
    assert.deepEqual([summary.clicks, summary.inputs], [3, 3]);
    assert.deepEqual(results.map((x) => x.echo), ['exit-1', 'exit-3']);
    assert.deepEqual([results.at(-1).status, results.at(-1).data.message_id], ['ok', state()[2].outgoing]);
    const proof = await api('reliability');
    assert.equal(proof.pending + proof.working + proof.unknown, 0);
    const logs = await readFile(log, 'utf8');
    assert.equal((logs.match(/shutdown_settle_timeout/g) ?? []).length, 1);
    assert.ok(!logs.includes('shutdown_settle_failed'));
    const stalled = await delayedBody(port);
    await shutdown();
    assert.equal(await stalled.done, 'ECONNRESET');
    summary.unfinishedBodyClosed = true;
    const saved = state();
    assert.deepEqual(saved.map((row) => row.held), [null, 2, null]);
    assert.deepEqual(saved.map((row) => row.attempts), [1, 1, 1]);
    assert.deepEqual([events.length, results.length, summary.cleanCoreExits.length], [3, 2, 3]);
    Object.assign(summary, {
      received: events.length, resultFrames: results.length, pending: proof.pending,
      working: proof.working, unknown: proof.unknown, uniqueReceipts: new Set(saved.map((row) => row.outgoing)).size,
      attempts: saved.map((row) => row.attempts), held: saved.map((row) => row.held),
      confirmed: saved.filter((row) => row.state === 'sent').length,
    });
    ok('A third sender received a single response while the interrupted turn stayed isolated');
  } finally {
    for (const socket of bridge.clients) socket.terminate();
    bridge.close();
  }
}
