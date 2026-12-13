// A local model and a real AstrBot reply through the packaged Core to the
// visible adapter. Only generated contacts in the hidden Windows fixture exist.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { startLocalBot } from './local-astrbot.mjs';

async function port() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const value = server.address().port;
  await new Promise((done) => server.close(done));
  return value;
}

export async function checkVisibleBot({ home, env, start, shutdown, api, command, incoming, until, ok, summary, report }) {
  assert.equal(await readFile(join(home, 'synthetic-window.flag'), 'utf8'), 'synthetic only');
  const burst = process.argv.includes('--model-burst');
  const soak = process.argv.includes('--model-soak');
  const children = [];
  const launch = (file, args, extra = {}) => {
    const child = spawn(file, args, {
      env: {
        ...env, ...extra,
        DSL_HOLD_TEST_RESPONSES: burst && extra.ASTRBOT_ROOT ? '1' : '0',
        DSL_SOAK_TEST_MODEL: soak && extra.ASTRBOT_ROOT ? '1' : '0',
      },
      cwd: home, windowsHide: true, stdio: 'ignore',
    });
    child.once('error', (e) => { summary.launchError = e.code; });
    children.push(child);
    return child;
  };
  const senders = ['Alice', 'Bob', 'Cara'];
  const prompts = [
    ['Alice', '青竹'], ['Bob', '白鹭'], ['Cara', '山茶'],
    ['Alice', '云杉'], ['Bob', '玉兰'], ['Cara', '星河'],
  ];
  if (burst || soak) prompts.push(
    ['Alice', '冬青'], ['Bob', '清泉'], ['Cara', '海棠'],
    ['Alice', '松柏'], ['Bob', '枫叶'], ['Cara', '晨曦'],
    ['Alice', '桂花'], ['Bob', '流萤'], ['Cara', '秋月'],
  );
  const message = (word) => burst ? word : '请复述词语：' + word;
  const inbox = async () => (await api('inbox?after=0')).items;
  const identity = (rows) => rows.map((r) => [r.id, r.uid, r.jobId, r.state]);
  const state = () => command('state');
  async function connected() {
    let last = 'waiting';
    try {
      await until('local AstrBot reverse WSS', async () => {
        for (const child of children) {
          if (child.exitCode !== null || child.signalCode !== null)
            throw Error(child === children.at(-1) ? 'local AstrBot exited' : 'local model exited');
        }
        const { enabled, network } = await api('health');
        if (['authentication_failed', 'endpoint_not_found', 'connection_refused', 'dns_failed',
          'certificate_failed', 'connection_timeout', 'connection_failed'].includes(network.detail))
          last = network.detail;
        return enabled && network.state === 'connected';
      }, 120000);
    } catch (error) {
      // Keep network errors useful without copying URLs or credentials into reports.
      summary.reconnectFailure = { restarts: summary.restarts, reason: last };
      throw error;
    }
  }
  const complete = (count) => until('confirmed model replies ' + count, async () => {
    const rows = await inbox();
    assert.ok(rows.length <= count, 'duplicate or premature inbound');
    assert.ok(rows.every((row) => !['failed', 'unknown'].includes(row.state)), 'unconfirmed bot reply');
    if (burst && count === 12) {
      const phases = rows.filter((r) => r.uid === 1).map((r) => r.state ?? r.flow).join(',');
      const trace = summary.afterRestart ??= [];
      if (trace.at(-1)?.phases !== phases && trace.length < 32)
        trace.push({ time: new Date().toISOString(), phases });
      assert.ok(!phases.includes('expired') && !phases.includes('unconfirmed'), 'a grant was lost');
    }
    return rows.length === count && rows.every((r) => r.state === 'sent') && rows;
  }, burst && count === 12 ? 260000 : 150000);
  Object.assign(summary, {
    suite: 'Windows visible private chats, real local AstrBot, hidden MSAA and persisted receipts',
    senders: senders.length, editor: 'Isolated WinForms HWND, native oleacc capture and simulated keyboard',
    restarts: 0, inputs: 0, clicks: 0, switches: 0, nativeCaptures: 0, flat: 0, wrapped: 0,
  });
  async function checkpoint(accumulate = (frames) => frames) {
    const desktop = await state();
    const { flat, wrapped, captures } = accumulate(await command('historyFrames'));
    assert.ok(flat > 0 && wrapped > 0 && captures >= flat + wrapped, 'both layouts must reach oleacc, received ' + [flat, wrapped, captures].join('/'));
    summary.inputs += desktop.inputs;
    summary.clicks += desktop.clicks.length;
    summary.switches += desktop.switches;
    summary.nativeCaptures += captures;
    summary.flat += flat;
    summary.wrapped += wrapped;
    return desktop;
  }
  async function restart(rows) {
    const previous = await checkpoint();
    const waiting = () => {
      const probe = new DatabaseSync(join(home, 'messages.sqlite'), { readOnly: true });
      try {
        return probe.prepare(`
          SELECT count(*) AS n FROM websocket_turns t JOIN outbox o ON o.id=t.job
          WHERE o.state='sent'`).get().n;
      } finally {
        probe.close();
      }
    };
    if (burst) {
      // The abrupt-restart test targets only the deliberately deferred
      // action. Its other, previously completed actions must already be clear.
      await until('earlier actions written before interruption', async () => waiting() === 0, 5000);
      await shutdown();
    } else {
      // No test-side wait for WSS. Observe completed jobs at exit request,
      // then read durable state again after both processes have stopped.
      const inFlight = waiting();
      await shutdown();
      const remaining = waiting();
      (summary.writesBeforeRestart ??= []).push({
        confirmed: rows.filter((r) => r.state === 'sent').length,
        inFlight, remaining, waitMs: 0,
      });
      assert.equal(remaining, 0, 'undelivered action result after normal exit');
    }
    await start(true);
    summary.restarts++;
    const after = await state();
    assert.ok(after.emptyPane);
    assert.equal(after.inputs + after.clicks.length, 0);
    assert.deepEqual(after.replies, previous.replies);
    assert.deepEqual(identity(await inbox()), identity(rows));
    assert.equal((await api('reliability')).writable, 0);
  }
  try {
    const token = randomBytes(32).toString('hex');
    let wsPort = await port();
    while (wsPort === Number(env.DSL_PORT)) wsPort = await port();
    const evidencePath = await startLocalBot({ launch, port, home, env, token, wsPort, until, summary });
    await start();
    const snap = await api('test');
    assert.deepEqual(snap.contacts.map((p) => p.name), senders);
    assert.equal((await api('health')).enabled, false);
    assert.deepEqual(await inbox(), []);
    summary.version = snap.version;
    const settings = await api('settings');
    await api('settings', {
      rules: { ...settings.rules, enabled: true, perMinute: 60 },
      network: { mode: 'reverse', url: 'wss://127.0.0.1:' + wsPort + '/ws', token },
    }, 'PUT');
    await connected();
    ok('Authenticated real AstrBot on loopback WSS with three isolated visible chats');
    await command('lag', { frames: 1 });
    if (soak) {
      const { runModelSoak } = await import('./desktop-astrbot-soak.mjs');
      await runModelSoak({
        home, env, report, evidencePath, senders, prompts, api, command, incoming, state, checkpoint,
        connected, start, shutdown, until, ok, summary,
      });
      return;
    }
    let allRows;
    if (burst) {
      const { checkDelayedModel } = await import('./desktop-astrbot-burst.mjs');
      allRows = await checkDelayedModel({
        home, port: Number(env.DSL_PORT), prompts, message, identity, inbox, complete, restart, connected,
        api, command, incoming, state, until, ok, summary,
      });
    } else {
      await incoming(...prompts.slice(0, 3).reverse().map(([title, word]) => [title, message(word)]));
      const first = await complete(3);
      assert.deepEqual(Object.values((await state()).replies).map((r) => r.length), [1, 1, 1]);
      ok('Three simultaneous messages produced one visible model reply each');
      await restart(first);
      // The first attached window is empty. Even an unseen incoming must
      // survive while the other two senders regain their visible rows first.
      await incoming(...prompts.slice(3).map(([title, word]) => [title, message(word)]));
      await command('showRows', { hidden: 'Alice' });
      await connected();
      const five = await complete(5);
      assert.deepEqual(new Set(five.slice(3).map((r) => r.name)), new Set(['Bob', 'Cara']));
      const midway = await state();
      assert.deepEqual([midway.inputs, midway.clicks.length, midway.replies.Alice.length], [2, 2, 1]);
      ok('Cold restart preserved receipts and let two visible senders continue before the missing row');
      await command('showRows');
      const six = await complete(6);
      assert.deepEqual(identity(six.slice(0, 3)), identity(first));
      assert.equal(six[5].name, 'Alice');
      const final = await state();
      assert.deepEqual([final.inputs, final.clicks.length], [3, 3]);
      ok('Restored the last sender and answered its waiting message once');
      allRows = six;
    }
    await restart(allRows);
    await command('showRows');
    await connected();
    await until('healthy restored routing', async () => (await api('reliability')).writable === 3);
    for (const title of ['Cara', 'Bob', 'Alice']) {
      await command('open', { title });
      await until('re-read stored history for ' + title, async () =>
        (await api('test')).contacts.some((p) => p.name === title && p.selected && p.writable));
    }
    const tail = await api('inbox?waitMs=2800&after=' + allRows.at(-1).id);
    assert.deepEqual(tail.items, []);
    assert.deepEqual(identity(await inbox()), identity(allRows));
    const latest = await checkpoint();
    assert.equal(latest.clicks.length + latest.inputs + latest.pending, 0);
    assert.deepEqual([summary.inputs, summary.clicks], [prompts.length, prompts.length]);
    assert.ok(summary.switches >= 3);
    const health = await api('reliability');
    assert.equal(health.pending + health.working + health.unknown, 0);
    ok('Second reconnect produced no extra input, click, inbound or queued task');
    const evidence = JSON.parse(await readFile(evidencePath, 'utf8'));
    const logs = await api('messages');
    assert.equal(evidence.length, prompts.length, 'the model must be called exactly once per input');
    const outputs = new Set();
    if (burst) {
      summary.distinctOutputs = new Set(evidence.map((entry) => entry.content.trim())).size;
      assert.equal(summary.distinctOutputs, prompts.length, 'all model replies need to be distinguishable');
    }
    for (const [name, marker] of prompts) {
      const entry = evidence.find((trace) => trace.marker === marker);
      assert.ok(entry && entry.tokens > 0 && entry.content.trim().length, 'missing completion marker');
      if (burst) assert.ok(entry.content.includes(marker), 'missing marker in local model response for ' + marker);
      const own = prompts.filter(([sender]) => sender === name).map(([, key]) => key);
      assert.ok(entry.history_markers.includes(marker) && entry.history_markers.every((key) => own.includes(key)),
        'foreign sender marker in model request');
      const row = allRows.find((r) => r.text === message(marker));
      assert.deepEqual([row.name, row.uid], [name, senders.indexOf(name) + 1]);
      const receipt = await api('outbox/' + row.jobId);
      assert.deepEqual([receipt.uid, receipt.sourceId, receipt.state], [row.uid, row.id, 'sent']);
      assert.ok(receipt.outgoingId && !outputs.has(receipt.outgoingId));
      outputs.add(receipt.outgoingId);
      const saved = logs.find((r) => r.text === message(marker));
      assert.deepEqual([saved.name, saved.state, saved.reply], [name, 'sent', entry.content.trim()]);
      assert.equal(latest.replies[name][own.indexOf(marker)], saved.reply);
    }
    Object.assign(summary, {
      received: allRows.length, uniqueReceipts: outputs.size, modelCalls: evidence.length,
      completionTokens: evidence.reduce((n, x) => n + x.tokens, 0),
      pending: health.pending, working: health.working, unknown: health.unknown,
      repliesPerSender: senders.map((name) => latest.replies[name].length),
    });
    assert.deepEqual(summary.repliesPerSender, senders.map(() => prompts.length / senders.length));
    ok('Matched ' + prompts.length + ' unique receipts and per-contact conversation traces against the real model outputs');
  } catch (error) {
    // Count stages before shutdown. Record no prompts, names or raw IDs.
    if (!soak) {
      try {
        const rows = await inbox();
        const health = await api('reliability');
        summary.failedStage = {
          received: rows.length, confirmed: rows.filter((r) => r.state === 'sent').length,
          queued: rows.filter((r) => r.flow === 'queued').length,
          blocked: health.botRecovery?.queued, pending: health.pending,
          working: health.working, unknown: health.unknown,
        };
      } catch { /* Original error takes precedence. */ }
    }
    throw error;
  } finally {
    try { await shutdown(); }
    finally {
      for (const child of children.reverse()) {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          const closed = once(child, 'close');
          child.kill();
          await closed;
        }
      }
    }
  }
}
