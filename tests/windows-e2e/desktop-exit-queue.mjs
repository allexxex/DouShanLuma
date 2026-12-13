// A normal tray exit with three independently granted actions in flight.
// This uses a real local WebSocket and the production recovery clock. It
// cannot attach to an existing service or a real chat account.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

export async function checkExitQueue({ home, start, shutdown, api, raw, command, incoming, until, ok, summary }) {
  assert.equal(await readFile(join(home, 'synthetic-window.flag'), 'utf8'), 'synthetic only');
  const lead = Number(process.env.DSL_QUEUE_LEAD ?? 1);
  assert.ok([1, 2, 3].includes(lead));
  const hidden = lead % 3 + 1, other = hidden % 3 + 1;
  const names = ['Alice', 'Bob', 'Cara'];
  const title = (id) => names[id - 1];
  const message = '三人同文';
  const order = [lead, hidden, other];
  const token = randomBytes(32).toString('hex');
  const bridge = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(bridge, 'listening');
  Object.assign(summary, {
    suite: 'Three pending WebSocket actions across a normal Windows tray exit',
    editor: 'Hidden WinForms, real oleacc and simulated keyboard',
    lead, hidden, restarts: 0, clicks: 0, inputs: 0, switches: 0,
  });
  const events = [], answers = [];
  const now = () => Date.now();
  const inbox = async () => (await api('inbox?after=0')).items;
  const state = () => command('state');
  const ready = () => until('authenticated local socket', async () => (await api('health')).network.events);
  const rowsFor = (rows, uid) => rows.filter((r) => r.uid === uid);
  const action = (event, n) => ({
    action: 'send_private_msg', echo: event.message_id.toString(),
    params: {
      user_id: event.user_id,
      message: [
        { type: 'reply', data: { id: event.message_id } },
        { type: 'text', data: { text: '回复-' + event.user_id + '-' + n } },
      ],
    },
  });
  let socket;
  let auto = false;
  let generation = 0;
  bridge.on('connection', (ws, req) => {
    if (req.headers.authorization !== 'Bearer ' + token) return ws.terminate();
    socket = ws;
    const epoch = ++generation;
    ws.on('message', (wire) => {
      const frame = JSON.parse(wire);
      if (frame.post_type === 'message') {
        events.push({ ...frame, epoch, at: now() });
        if (auto) {
          const n = events.filter((m) => m.user_id === frame.user_id).length;
          ws.send(JSON.stringify(action(frame, n)));
        }
      }
      if (frame.echo) answers.push({ ...frame, epoch });
    });
  });
  function readLedger() {
    const db = new DatabaseSync(join(home, 'messages.sqlite'), { readOnly: true });
    try {
      return db.prepare(`
        SELECT o.id,o.source,o.state,o.attempts,o.outgoing,w.uid AS held,w.resume,c.uid
        FROM outbox o JOIN messages m ON m.id=o.source JOIN conversations c ON c.id=m.cid
        LEFT JOIN websocket_turns w ON w.job=o.id ORDER BY o.id`).all();
    } finally {
      db.close();
    }
  }
  const done = (n) => until('verified ' + n + ' responses', async () => {
    const rows = await inbox();
    assert.ok(rows.length <= n && !rows.some((r) => ['unknown', 'failed'].includes(r.state)));
    return rows.length === n && rows.every((r) => r.state === 'sent') && rows;
  }, 35000);
  const preserve = (records) => records.map((r) => [r.id, r.uid, r.jobId, r.state]);
  const enter = (...ids) => incoming(...ids.map((uid) => [title(uid), message]));
  try {
    await start();
    const snap = await api('test');
    summary.version = snap.version;
    assert.deepEqual(snap.contacts.map((r) => r.name), names);
    const settings = await api('settings');
    await api('settings', {
      rules: { ...settings.rules, enabled: true, perMinute: 60 },
      network: { mode: 'reverse', url: 'ws://127.0.0.1:' + bridge.address().port + '/ws', token },
    }, 'PUT');
    await ready();
    await enter(other, hidden, lead);
    await until('three independent reply grants', () => events.length === 3);
    const held = (uid) => events.find((m) => m.user_id === uid);
    for (const uid of order) assert.equal(held(uid).raw_message, message);
    const marker = join(home, 'fixture-cut-1');
    await command('cut', { stage: 'core-clicked', sequence: 1 });
    socket.send(JSON.stringify(action(held(lead), 1)));
    await until('first action at click', () => existsSync(marker));
    const first = JSON.parse(await readFile(marker, 'utf8'));
    assert.deepEqual(first, {
      stage: 'core-clicked', inputs: 1, clicks: 1, target: title(lead), text: '回复-' + lead + '-1',
    });
    for (const uid of [hidden, other]) socket.send(JSON.stringify(action(held(uid), 1)));
    await until('one working and two pending', async () => {
      const s = await api('reliability');
      return s.working === 1 && s.pending === 2;
    }, 3000);
    const originals = readLedger();
    assert.deepEqual(originals.map((r) => r.uid), order);
    assert.deepEqual(originals.map((r) => r.attempts), [1, 0, 0]);
    assert.deepEqual(originals.map((r) => r.held), order);
    const stream = await raw('changes');
    assert.equal(stream.status, 200);
    const closed = stream.text();
    const exit = shutdown();
    exit.catch(() => {});
    try {
      assert.match(await closed, /event: ready/);
    } finally {
      await writeFile(marker + '.continue', 'release', { flag: 'wx' });
      await exit;
    }
    const saved = readLedger();
    assert.deepEqual(saved.map((r) => [r.id, r.source]), originals.map((r) => [r.id, r.source]));
    assert.deepEqual(saved.map((r) => r.state), ['sent', 'pending', 'pending']);
    assert.deepEqual(saved.map((r) => r.attempts), [1, 0, 0]);
    assert.deepEqual(saved.map((r) => r.held), [null, hidden, other]);
    assert.equal(answers.length, 1);
    assert.deepEqual([answers[0].echo, answers[0].epoch, answers[0].data.message_id],
      [String(held(lead).message_id), 1, saved[0].outgoing]);
    summary.inputs = first.inputs;
    summary.clicks = first.clicks;
    summary.deferredAtExit = 2;
    ok('Active action reached its original socket, both other actions stayed unattempted');
    await start(true);
    summary.restarts++;
    await ready();
    assert.equal(generation, 2);
    assert.ok((await state()).emptyPane);
    assert.deepEqual((await state()).replies[title(lead)], ['回复-' + lead + '-1']);
    await command('showRows', { hidden: title(hidden) });
    await until('independent pending sender first', async () => {
      const list = readLedger();
      return list[2].state === 'sent' && list[1].state === 'pending';
    });
    const partial = await state();
    assert.equal(partial.clicks.length, 1);
    assert.equal(partial.inputs, 1);
    assert.equal(partial.clicks[0].title, title(other));
    assert.equal(readLedger()[1].attempts, 0);
    await command('showRows');
    const three = await done(3);
    for (const row of three) {
      const old = originals.find((j) => j.uid === row.uid);
      assert.deepEqual([row.id, row.jobId], [old.source, old.id]);
    }
    assert.equal(answers.length, 1);
    assert.equal(events.length, 3);
    summary.reservedJobsRestored = 2;
    ok('The missing sender waited, the other queued action ran, then the original remaining job completed');
    auto = true;
    await enter(hidden, lead, other);
    await until('only the uninterrupted sender progresses', async () => {
      const rows = await inbox();
      const health = await api('reliability');
      return rows.length === 6 && rowsFor(rows, lead).at(-1).state === 'sent'
        && health.botRecovery.contacts === 2 && health.botRecovery.queued === 2;
    });
    assert.deepEqual(events.slice(3).map((e) => e.user_id), [lead]);
    await enter(other, hidden, lead);
    const countdown = await until('queued follow-up messages', async () => {
      const rows = await inbox();
      const service = await api('reliability');
      return rows.length === 9 && rowsFor(rows, lead).at(-1).state === 'sent' &&
        service.botRecovery.contacts === 2 && service.botRecovery.queued === 4 && service;
    });
    summary.remainingMs = countdown.botRecovery.nextAt - countdown.now;
    assert.ok(summary.remainingMs > 0 && summary.remainingMs <= 190000);
    summary.queued = countdown.botRecovery.queued;
    summary.otherReplies = events.length - 3;
    assert.equal(summary.otherReplies, 2);
    assert.deepEqual((await state()).replies[title(lead)], [1, 2, 3].map((k) => '回复-' + lead + '-' + k));
    const deadline = Math.min(saved[1].resume, saved[2].resume);
    assert.equal(countdown.botRecovery.nextAt, deadline);
    summary.samples = 0;
    while (now() < deadline - 1200) {
      const health = await api('reliability');
      assert.equal(health.botRecovery.contacts, 2);
      assert.equal(health.botRecovery.queued, 4);
      assert.equal(health.botRecovery.nextAt, deadline);
      assert.equal(health.pending + health.working + health.unknown, 0);
      assert.equal(events.length, 5);
      summary.samples++;
      await pause(1000);
    }
    const final = await done(9);
    await until('all results and no replay', () => answers.length === 7);
    assert.equal(events.length, 9);
    assert.equal(new Set(events.map((e) => e.message_id)).size, 9);
    assert.equal(new Set(answers.map((a) => a.echo)).size, 7);
    assert.ok(answers.slice(1).every((a) => a.epoch === 2 && a.status === 'ok'));
    const last = await state();
    for (const j of saved) {
      const bySender = events.filter((m) => m.user_id === j.uid);
      assert.deepEqual(rowsFor(final, j.uid).map((r) => r.id), bySender.map((e) => e.message_id));
      assert.deepEqual(last.replies[title(j.uid)], [1, 2, 3].map((k) => '回复-' + j.uid + '-' + k));
      if (j.held) assert.ok(bySender[1].at >= j.resume, 'protected sender released early');
    }
    for (const a of answers) {
      const j = readLedger().find((j) => String(j.source) === a.echo);
      assert.equal(a.data.message_id, j.outgoing);
    }
    summary.inputs += last.inputs;
    summary.clicks += last.clicks.length;
    summary.switches += last.switches;
    assert.deepEqual([summary.inputs, summary.clicks], [9, 9]);
    await shutdown();
    await start();
    summary.restarts++;
    await ready();
    assert.equal(generation, 3);
    const tail = await api('inbox?after=' + final.at(-1).id + '&waitMs=2100');
    assert.deepEqual(tail.items, []);
    assert.deepEqual(preserve(await inbox()), preserve(final));
    const restored = await state();
    assert.deepEqual(restored.replies, last.replies);
    assert.equal(restored.inputs + restored.clicks.length + restored.pending, 0);
    assert.equal(events.length, 9);
    assert.equal(answers.length, 7);
    await shutdown();
    const checked = readLedger();
    assert.equal(checked.length, 9);
    assert.equal(new Set(checked.map((r) => r.outgoing)).size, 9);
    assert.ok(checked.every((j) => j.state === 'sent' && j.attempts === 1 && j.outgoing && j.held === null));
    Object.assign(summary, {
      received: final.length, confirmed: checked.length, attempts: checked.reduce((count, j) => count + j.attempts, 0),
      responses: answers.length, postRestartClicks: 0, remainingTurns: 0,
    });
    ok('Four new messages waited only on the two affected channels and all nine receipts survived a final restart');
  } finally {
    for (const client of bridge.clients) client.terminate();
    bridge.close();
  }
}
