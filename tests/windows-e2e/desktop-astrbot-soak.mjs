// Long-running, local-only model traffic through the real packaged service.
// The parent harness owns the generated profile, browser-free Windows fixture,
// loopback TLS, unmodified AstrBot and local model. No live client is attached.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { publishSnapshot } from './publish-snapshot.mjs';

// The total capture count is cumulative. The two layout counts are deltas.
// Never carry these counters into another worker or across a restart.
export function historyFrames() {
  let flat = 0, wrapped = 0, captures = 0;
  return (next) => {
    for (const n of [next.flat, next.wrapped, next.captures]) assert.ok(Number.isSafeInteger(n) && n >= 0);
    assert.ok(next.captures - captures >= next.flat + next.wrapped, 'invalid frame counters');
    flat += next.flat;
    wrapped += next.wrapped;
    captures = next.captures;
    return { flat, wrapped, captures };
  };
}

function bounded(env, key, fallback, cap) {
  const value = Number(env[key] ?? fallback);
  assert.ok(Number.isSafeInteger(value) && value >= 0 && value <= cap, 'bad soak parameter ' + key);
  return value;
}

export async function runModelSoak({
  home, env, report, evidencePath, senders, prompts, api, command, incoming, state, checkpoint,
  connected, start, shutdown, until, ok, summary,
}) {
  const seconds = bounded(env, 'DSL_MODEL_SOAK_SECONDS', 0, 86400);
  const rounds = bounded(env, 'DSL_MODEL_SOAK_ROUNDS', seconds ? 0 : 10, 5000);
  const interval = bounded(env, 'DSL_MODEL_SOAK_INTERVAL', seconds ? 80 : 0, 900);
  const restartEvery = bounded(env, 'DSL_MODEL_SOAK_RESTART', seconds ? 24 : 4, 5000);
  assert.ok((seconds > 0) !== (rounds > 0));
  assert.ok(!seconds || interval >= 20);
  assert.ok(!env.DSL_MODEL_URL, 'use the supervised local model for soak tests');
  const keys = new Map(senders.map((name) => [name, prompts.filter(([who]) => who === name).map(([, key]) => key)]));
  const replies = Object.fromEntries(senders.map((name) => [name, []]));
  const identities = [];
  const sent = new Set(), jobs = new Set();
  const durations = [];
  let cursor = 0, nonce = 10000;
  const begun = Date.now();
  Object.assign(summary, {
    suite: 'Three synthetic Windows chats with continuous local AstrBot and model',
    result: 'running', started: new Date(begun).toISOString(),
    requestedSeconds: seconds, requestedRounds: rounds, interval, restartEvery,
    completed: 0, modelCalls: 0, completionTokens: 0, hiddenRounds: 0, minimizedRounds: 0,
    burstRounds: 0, heldWhileMissing: 0, confirmedWhileMissing: 0, repliesContainingMarker: 0,
    maxWorkerMB: 0, maxServiceMB: 0, maxRoundMs: 0,
    normalExits: 0, maxExitMs: 0, exitChecks: 0, exitReceiptReads: 0, unwrittenTurns: 0,
  });
  async function publish() {
    const view = await state();
    const stats = await api('reliability');
    const updated = Date.now();
    const partial = {
      ...summary, checked: new Date(updated).toISOString(), wallSeconds: Math.floor((updated - begun) / 1000),
      received: identities.length, uniqueReceipts: sent.size, distinctJobs: jobs.size,
      inputs: summary.inputs + view.inputs, clicks: summary.clicks + view.clicks.length,
      switches: summary.switches + view.switches, pending: stats.pending, working: stats.working, unknown: stats.unknown,
    };
    await writeFile(report + '.progress.tmp', JSON.stringify(partial, null, 2));
    await publishSnapshot(report + '.progress.tmp', report + '.progress.json');
  }
  const visible = () => until('all chats restored', async () => (await api('reliability')).writable === 3, 45000);
  const since = async () => {
    const data = await api('inbox?after=' + cursor + '&limit=100');
    assert.equal(data.more, false);
    return data.items;
  };
  const identity = (r) => [r.id, r.uid, r.jobId, r.state];
  // Read only after normal supervisor exit. No test-side response delay.
  // The final restart and the last shutdown each check all prior receipts.
  async function closeAndCheck() {
    await shutdown();
    const db = new DatabaseSync(join(home, 'messages.sqlite'), { readOnly: true });
    try {
      const pending = db.prepare('SELECT count(*) AS n FROM websocket_turns').get().n;
      const completed = db.prepare(`
        SELECT count(*) AS n FROM outbox WHERE state='sent' AND outgoing IS NOT NULL`).get().n;
      summary.unwrittenTurns += pending;
      assert.equal(pending, 0, 'unwritten WebSocket action after normal exit');
      assert.equal(completed, sent.size);
      summary.exitReceiptReads += completed;
      summary.exitChecks++;
      assert.equal(summary.normalExits, summary.exitChecks);
    } finally {
      db.close();
    }
  }
  async function restart() {
    const saved = await checkpoint();
    assert.deepEqual(saved.replies, replies);
    assert.deepEqual([summary.inputs, summary.clicks], [sent.size, sent.size]);
    await closeAndCheck();
    await start(true);
    summary.restarts++;
    const empty = await state();
    assert.ok(empty.emptyPane && empty.inputs + empty.clicks.length === 0);
    assert.deepEqual(empty.replies, saved.replies);
    assert.deepEqual(await since(), []);
    const previous = identities.at(-1);
    if (previous) assert.deepEqual((await api('inbox?after=' + (previous[0] - 1))).items.map(identity), [previous]);
    await command('showRows');
    await connected();
    await visible();
    await command('lag', { frames: 1 });
  }
  async function settle(expected) {
    return until('complete batch of ' + expected, async () => {
      const rows = await since();
      assert.ok(rows.length <= expected && rows.every((r) => !['unknown', 'failed'].includes(r.state) &&
        !['expired', 'unconfirmed', 'filtered'].includes(r.flow)), 'unexpected duplicate, loss or send failure');
      return rows.length === expected && rows.every((r) => r.state === 'sent') && rows;
    }, 105000);
  }
  async function checkBatch(rows, events) {
    const traces = JSON.parse(await readFile(evidencePath, 'utf8'));
    const newTraces = traces.slice(summary.modelCalls);
    assert.equal(newTraces.length, events.length, 'missing or extra model call');
    const logs = await api('messages');
    for (const name of senders) {
      const wanted = events.filter((m) => m.name === name).map((m) => m.text);
      assert.deepEqual(rows.filter((m) => m.name === name).map((m) => m.text), wanted);
    }
    for (const r of rows) {
      const event = events.find((m) => m.text === r.text);
      assert.ok(event && r.uid === senders.indexOf(event.name) + 1 && r.name === event.name);
      const trace = newTraces.find((m) => m.inputNumber === event.nonce);
      assert.ok(trace && trace.marker === event.word && trace.tokens > 0 && trace.content.trim().length);
      assert.ok(trace.history_markers.includes(event.word) &&
        trace.history_markers.every((marker) => keys.get(r.name).includes(marker)), 'foreign context');
      const receipt = await api('outbox/' + r.jobId);
      assert.deepEqual([receipt.uid, receipt.sourceId, receipt.state], [r.uid, r.id, 'sent']);
      const saved = logs.find((m) => m.text === event.text);
      assert.deepEqual([saved.name, saved.state, saved.reply], [r.name, 'sent', trace.content.trim()]);
      assert.ok(saved.reply && receipt.outgoingId && !sent.has(receipt.outgoingId) && !jobs.has(r.jobId));
      assert.ok(r.id > cursor);
      cursor = r.id;
      identities.push(identity(r));
      jobs.add(r.jobId);
      sent.add(receipt.outgoingId);
      replies[r.name].push(saved.reply);
      summary.modelCalls++;
      summary.completionTokens += trace.tokens;
      summary.repliesContainingMarker += Number(saved.reply.includes(event.word));
    }
    const current = await state();
    assert.deepEqual(current.replies, replies);
    assert.equal(summary.inputs + current.inputs, sent.size);
    assert.equal(summary.clicks + current.clicks.length, sent.size);
    const health = await api('reliability');
    assert.equal(health.pending + health.working + health.unknown + health.botRecovery.queued, 0);
    summary.maxWorkerMB = Math.max(summary.maxWorkerMB, health.workerMemoryMB || 0);
    summary.maxServiceMB = Math.max(summary.maxServiceMB, health.serviceMemoryMB);
  }
  await publish();
  while (rounds ? summary.completed < rounds : Date.now() - begun < seconds * 1000) {
    const i = summary.completed;
    if (restartEvery && i && i % restartEvery === 0) {
      await restart();
    }
    await visible();
    const started = Date.now();
    const order = [...senders.slice(i % 3), ...senders.slice(0, i % 3)];
    const extras = i % 4 === 1;
    const events = [...order, ...(extras ? [...order].reverse() : [])].map((name, index) => {
      const word = keys.get(name)[(i + Math.floor(index / 3)) % keys.get(name).length];
      nonce++;
      return { name, word, nonce, text: word + nonce };
    });
    const missing = i % 6 === 2;
    const minimized = i % 6 === 4;
    const target = senders[Math.floor(i / 6) % 3];
    if (missing) {
      await command('open', { title: senders.find((n) => n !== target) });
      await command('hide', { title: target });
      await until('one temporarily hidden', async () => (await api('reliability')).writable === 2);
    } else if (minimized) {
      await command('minimize');
      await until('window unavailable', async () => !(await api('health')).online);
    }
    await incoming(...events.map((m) => [m.name, m.text]));
    if (missing) {
      const others = await settle(events.filter((m) => m.name !== target).length);
      assert.ok(others.every((r) => r.name !== target));
      assert.deepEqual((await state()).replies[target], replies[target]);
      summary.heldWhileMissing += events.length - others.length;
      summary.confirmedWhileMissing += others.length;
      summary.hiddenRounds++;
      await command('hide', { title: '' });
    } else if (minimized) {
      await pause(1800);
      const resting = await state();
      assert.deepEqual(resting.replies, replies);
      assert.equal(summary.inputs + resting.inputs, identities.length);
      assert.equal(summary.clicks + resting.clicks.length, identities.length);
      await command('restore');
      summary.minimizedRounds++;
    }
    const rows = await settle(events.length);
    await checkBatch(rows, events);
    if (extras) summary.burstRounds++;
    summary.completed++;
    durations.push(Date.now() - started);
    summary.maxRoundMs = Math.max(summary.maxRoundMs, durations.at(-1));
    await publish();
    if (summary.completed % 25 === 0) console.log('Verified local model batches', summary.completed, sent.size);
    if (interval > 0 && (seconds || summary.completed < rounds)) {
      const end = Math.min(seconds ? begun + seconds * 1000 : Infinity, started + interval * 1000);
      while (Date.now() < end) {
        await pause(Math.min(30000, Math.max(0, end - Date.now())));
        assert.deepEqual(await since(), []);
        const health = await api('health');
        assert.ok(health.enabled && health.online && health.network.state === 'connected');
      }
    }
  }
  await restart();
  // Empty startup exposes the rows before a transcript has been selected.
  // Select every restored contact, then require fresh captures of both layouts.
  for (const title of [...senders].reverse()) {
    await command('open', { title });
    await until('stored history for ' + title, async () =>
      (await api('test')).contacts.some((c) => c.name === title && c.selected && c.writable));
  }
  // historyFrames drains per-layout counters. Keep all observations from
  // this final process for its one checkpoint, including the initial pair.
  const restored = historyFrames();
  await until('native transcript captures after restart', async () => {
    const frames = restored(await command('historyFrames'));
    return frames.flat > 0 && frames.wrapped > 0;
  });
  const tail = await api('inbox?after=' + cursor + '&waitMs=2900');
  assert.deepEqual(tail.items, []);
  const persisted = [];
  do {
    const page = await api('inbox?limit=100&after=' + (persisted.at(-1)?.[0] || 0));
    persisted.push(...page.items.map(identity));
    if (!page.more) break;
    assert.ok(page.items.length && persisted.length <= identities.length);
  } while (true);
  assert.deepEqual(persisted, identities);
  const end = await checkpoint(restored);
  assert.deepEqual(end.replies, replies);
  assert.equal(end.inputs + end.clicks.length + end.pending, 0);
  assert.equal(JSON.parse(await readFile(evidencePath, 'utf8')).length, sent.size);
  assert.deepEqual([summary.inputs, summary.clicks, jobs.size, summary.modelCalls], Array(4).fill(identities.length));
  const health = await api('reliability');
  assert.equal(health.pending + health.working + health.unknown + health.botRecovery.queued, 0);
  assert.ok(summary.flat > 0 && summary.wrapped > 0);
  await closeAndCheck();
  assert.equal(summary.normalExits, summary.restarts + 1);
  durations.sort((a, b) => a - b);
  Object.assign(summary, {
    result: 'pass', checked: new Date().toISOString(), wallSeconds: Math.floor((Date.now() - begun) / 1000),
    received: identities.length, uniqueReceipts: sent.size, distinctJobs: jobs.size,
    repliesPerSender: senders.map((name) => replies[name].length),
    pending: health.pending, working: health.working, unknown: health.unknown,
    medianRoundMs: durations[Math.floor(durations.length / 2)],
    p95RoundMs: durations[Math.floor((durations.length - 1) * 0.95)],
    verifiedHistory: true,
  });
  ok('Every locally generated reply matched its sender, trace, saved input and single desktop output through restart');
}
