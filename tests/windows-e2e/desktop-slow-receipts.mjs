// The tray, Core, private pipe and OneBot peer all run with production timers.
// Only a hidden synthetic worker accepts 'receipt-held', immediately after a click.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

export async function checkSlowReceipts({ home, start, shutdown, api, command, incoming, until, ok, summary }) {
  assert.equal(await readFile(join(home, 'synthetic-window.flag'), 'utf8'), 'synthetic only');
  assert.ok(summary.packaged);
  const names = ['Alice', 'Bob', 'Cara'];
  const token = randomBytes(32).toString('hex');
  const bridge = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(bridge, 'listening');
  const events = [], answers = [];
  let client, connections = 0;
  bridge.on('connection', (ws, req) => {
    if (req.headers.authorization !== 'Bearer ' + token) return ws.terminate();
    client = ws;
    connections++;
    ws.on('message', (wire) => {
      const frame = JSON.parse(wire);
      if (frame.post_type === 'message') events.push(frame);
      if (frame.echo) answers.push({ ...frame, at: performance.now() });
    });
  });
  Object.assign(summary, {
    suite: 'Packaged slow desktop results, original operation deadline and persistent IDs',
    editor: 'Hidden WinForms, real oleacc, local WebSocket and simulated keyboard',
    restarts: 0, stages: [],
  });
  const ready = () => until('ready worker and authenticated OneBot', async () => {
    const s = await api('reliability');
    return s.mode === 'ready' && s.writable === 3 && (await api('health')).network.events;
  });
  const inbox = async () => (await api('inbox?after=0')).items;
  const forEvent = async (e) => (await inbox()).find((row) => row.id === e.message_id);
  const action = async (uid) => {
    await incoming([names[uid - 1], '同文消息']);
    const event = await until('new message ' + uid, () => events[uid - 1]);
    assert.deepEqual([events.length, event.user_id, event.raw_message], [uid, uid, '同文消息']);
    const gate = uid !== 3;
    const marker = join(home, 'fixture-cut-' + uid);
    if (gate) await command('cut', { stage: 'receipt-held', sequence: uid });
    const started = performance.now();
    client.send(JSON.stringify({
      action: 'send_private_msg', echo: 'slow-' + uid, params: {
        user_id: uid, message: [
          { type: 'reply', data: { id: event.message_id } },
          { type: 'text', data: { text: '回执 ' + uid } },
        ],
      },
    }));
    const trace = { uid };
    summary.stages.push(trace);
    if (gate) {
      await until('one click before holding receipt', () => existsSync(marker));
      const clicked = performance.now();
      try {
        assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), {
          stage: 'receipt-held', target: names[uid - 1], inputs: uid, clicks: uid, text: '回执 ' + uid,
        });
        trace.toClickMs = Math.round(clicked - started);
        await delay(20350);
        const status = await api('reliability');
        trace.heartbeatAgeMs = status.heartbeatAgeMs;
        trace.mode = status.mode;
        assert.ok(status.heartbeatAgeMs >= 20000 && status.mode === 'offline' && status.writable === 0,
          'stale status was reused or the receipt connection was closed');
        assert.equal(status.working, 1);
        assert.equal(answers.length, uid - 1);
        if (uid === 2) {
          await until('operation timeout', () => answers[1], 8500);
          const held = await forEvent(event);
          assert.equal(held.state, 'unknown');
          const j = await api('outbox/' + held.jobId);
          assert.equal(j.reason, 'agent_timeout');
          trace.preReconcile = j.state;
          trace.attemptsBefore = j.attempts;
        }
      } finally {
        trace.heldMs = Math.round(performance.now() - clicked);
        await writeFile(marker + '.continue', 'release', { flag: 'wx' });
      }
    }
    const reply = await until('one OneBot action result', () => answers[uid - 1]);
    trace.toResultMs = Math.round(reply.at - started);
    trace.retcode = reply.retcode;
    assert.equal(reply.echo, 'slow-' + uid);
    assert.equal(reply.retcode, uid === 2 ? 1502 : 0);
    if (uid === 1) assert.ok(trace.toResultMs > 20000 && trace.toResultMs < 25000);
    if (uid === 2) assert.ok(trace.toResultMs >= 24900 && !reply.data);
    return event;
  };
  try {
    await start();
    const config = await api('settings');
    const snap = await api('test');
    summary.version = snap.version;
    assert.deepEqual(snap.contacts.map((r) => r.name), names);
    await api('settings', {
      rules: { ...config.rules, enabled: true, perMinute: 60 },
      network: { mode: 'reverse', url: 'ws://127.0.0.1:' + bridge.address().port + '/ws', token },
    }, 'PUT');
    await ready();
    const a = await action(1);
    assert.equal((await forEvent(a)).state, 'sent');
    ok('Late result between the idle and operation deadlines reached the original WebSocket once');
    await ready();
    const b = await action(2);
    await ready();
    const c = await action(3);
    assert.equal((await forEvent(c)).state, 'sent');
    await until('late job reconciled without another click', async () => (await forEvent(b)).state === 'sent', 35000);
    assert.equal(connections, 1);
    assert.equal(answers.length, 3);
    ok('An actual operation timeout remained unknown until read-only reconciliation, while a third sender continued');
    const snapshot = async () => {
      const items = await inbox();
      assert.equal(items.length, 3);
      const ids = [];
      for (const [i, row] of items.entries()) {
        const j = await api('outbox/' + row.jobId);
        assert.deepEqual([row.id, row.uid, j.sourceId, j.uid, j.state, j.attempts],
          [events[i].message_id, i + 1, row.id, i + 1, 'sent', 1]);
        assert.ok(j.outgoingId);
        if (i !== 1) assert.equal(j.outgoingId, answers[i].data.message_id);
        ids.push([row.id, row.jobId, j.outgoingId]);
      }
      assert.equal(new Set(ids.map((r) => r[2])).size, 3);
      return ids;
    };
    const seen = await snapshot();
    const box = await command('state');
    assert.deepEqual([box.inputs, box.clicks.length], [3, 3]);
    for (const [i, name] of names.entries()) assert.deepEqual(box.replies[name], ['回执 ' + (i + 1)]);
    Object.assign(summary, { inputs: box.inputs, clicks: box.clicks.length, switches: box.switches });
    await shutdown();
    await start();
    summary.restarts++;
    await ready();
    await api('inbox?after=' + seen.at(-1)[0] + '&waitMs=2300');
    assert.deepEqual(await snapshot(), seen);
    const restored = await command('state');
    assert.deepEqual(box.replies, restored.replies);
    assert.deepEqual([events.length, answers.length, restored.inputs, restored.clicks.length], [3, 3, 0, 0]);
    const health = await api('reliability');
    assert.equal(health.unknown + health.working + health.pending, 0);
    await shutdown();
    const db = new DatabaseSync(join(home, 'messages.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      assert.equal(db.prepare('SELECT COUNT(*) n FROM websocket_turns').get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM outbox WHERE state='sent' AND attempts=1").get().n, 3);
    } finally { db.close(); }
    Object.assign(summary, {
      received: 3, confirmed: 3, uniqueReceipts: 3, attempts: 3, frames: 3,
      successes: 2, unconfirmedAtDeadline: 1, unconfirmedAfterReconciliation: 0,
      postRestartClicks: 0, verifiedStorage: true,
    });
    ok('A restart preserved the three incoming, job and outgoing IDs, with no further event or click');
  } finally {
    for (const ws of bridge.clients) ws.terminate();
    bridge.close();
  }
}
