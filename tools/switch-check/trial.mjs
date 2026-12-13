import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { testHome } from './test-home.mjs';

const names = ['Alice', 'Bob', 'Cara'];
const ids = [1, 2, 3];
const key = ({ uid, round, sourceId, jobId, outgoingId }) => ({ uid, round, sourceId, jobId, outgoingId });
const order = (a, b) => a.round - b.round || a.uid - b.uid;
const sent = (session) =>
  session.items
    .filter((i) => i.state === 'sent')
    .map(key)
    .sort(order);

async function bounded(p, ms, what) {
  let timer;
  try {
    return await Promise.race([
      p,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(what)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function poll(fn, timeout, reason) {
  let start = performance.now();
  do {
    const good = await fn();
    if (good) return good;
    await delay(160);
  } while (performance.now() - start < timeout);
  throw Error(reason);
}

async function sparePort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  assert.ok(port >= 1024 && port !== 17631 && port !== 17632);
  return port;
}

function databaseChecks(dir, receipts) {
  function inspect(file, check) {
    const db = new DatabaseSync(join(dir, file), { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
      check(db);
    } finally {
      db.close();
    }
  }
  inspect('messages.sqlite', (db) => {
    const rows = db
      .prepare(
        `SELECT o.id jobId, o.source sourceId, o.outgoing outgoingId, c.uid uid, o.state, i.cid, a.cid destination
      FROM outbox o JOIN messages i ON o.source=i.id JOIN conversations c ON c.id=i.cid
      JOIN messages a ON o.outgoing=a.id ORDER BY o.id`,
      )
      .all();
    assert.equal(rows.length, 6);
    assert.equal(db.prepare('SELECT count(*) n FROM outbox').get().n, 6);
    for (const row of rows) {
      assert.equal(row.state, 'sent');
      assert.equal(row.cid, row.destination);
      const match = receipts.find((i) => i.jobId === row.jobId);
      assert.deepEqual(
        [row.uid, row.sourceId, row.outgoingId],
        [match.uid, match.sourceId, match.outgoingId],
      );
    }
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE direction='in'").get().n, 8);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE direction='out'").get().n, 6);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE flow='test_ignored'").get().n, 2);
  });
  inspect('agent.sqlite', (db) => {
    assert.equal(db.prepare('SELECT count(*) n FROM attempts').get().n, 6);
    assert.equal(db.prepare('SELECT count(*) n FROM inbox').get().n, 8);
    assert.equal(db.prepare('SELECT count(*) n FROM drafts').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM rejected').get().n, 0);
  });
}

export async function runTrial(version, update, withDelay, bundled = false) {
  await using home = await testHome('e2e');
  const dir = home.path;
  await writeFile(join(dir, 'synthetic-window.flag'), 'synthetic only', { flag: 'wx' });
  const bin = join(import.meta.dirname, '..', 'DouShanLuma.Check.exe');
  const isolated = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^DSL_|^NODE_/i.test(k)));
  const common = {
    ...isolated,
    DSL_HOME: dir,
    DSL_WEB: join(dir, 'no-public-assets'),
    DSL_SWITCH_CHECK: '1',
    DSL_SWITCH_BUNDLED: bundled ? '1' : '0',
    DSL_SYNTHETIC_MSAA: '1',
    DSL_SYNTHETIC_SIX: '0',
  };
  let worker, core, lines, base, coreError, processError, closed;
  let switches = 0,
    clicks = 0,
    typed = 0,
    captures = 0;
  const check = () => {
    if (coreError || processError) throw coreError || processError;
  };
  const line = async () => {
    const l = await bounded(lines.next(), 15000, 'fixture did not respond');
    check();
    if (l.done) throw Error('fixture exited');
    return JSON.parse(l.value);
  };
  const command = async (op, data = {}) => {
    check();
    worker.stdin.write(JSON.stringify({ op, ...data }) + '\n');
    return line();
  };
  const api = async (route, body) => {
    check();
    const res = await fetch(base + route, {
      headers: { 'X-DSL-Local': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw Error('local API ' + res.status);
    return res.json();
  };
  async function start(restart) {
    update({ stage: restart ? 'restart' : 'prepare' });
    const port = await sparePort();
    base = 'http://127.0.0.1:' + port + '/api/';
    const env = { ...common, DSL_PORT: String(port), DSL_SYNTHETIC_EMPTY_HOME: restart ? '1' : '0' };
    worker = spawn(bin, ['--pipe-fixture'], {
      cwd: dir,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    worker.on('error', (err) => {
      processError = err;
    });
    worker.stdin.on('error', (err) => {
      processError = err;
    });
    lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
    assert.equal((await line()).ready, true);
    core = new Worker(new URL('./core-host.cjs', import.meta.url), { env, stdout: true, stderr: true });
    core.on('error', (err) => {
      coreError = err;
    });
    core.stdout.resume();
    core.stderr.resume();
    closed = new Promise((resolve) => core.once('exit', resolve));
    const snapshot = await poll(
      async () => {
        check();
        const state = await api('test').catch(() => null);
        if (!state || state.contacts.length !== 3) return false;
        const valid = restart
          ? !state.online && state.contacts.every((c) => !c.writable && c.detail === 'target_row_missing')
          : state.online && state.contacts.every((c) => c.writable);
        return valid && state;
      },
      22000,
      'desktop not ready',
    );
    assert.equal(snapshot.version, version);
    assert.deepEqual(
      snapshot.contacts.map((c) => [c.uid, c.name]),
      names.map((name, i) => [i + 1, name]),
    );
    assert.equal((await api('health')).enabled, false);
    return snapshot;
  }
  async function stop(record = false) {
    try {
      if (core) {
        const runner = core;
        core = undefined;
        runner.postMessage('finish');
        const exit = await bounded(closed, 12000, 'core close timeout').catch(async (err) => {
          // Only this private in-process thread is eligible for cleanup.
          await runner.terminate();
          throw err;
        });
        assert.equal(exit, 0);
      }
    } finally {
      if (worker) {
        const child = worker;
        try {
          if (child.exitCode === null && child.signalCode === null) {
            const exited = once(child, 'exit');
            if (record) {
              const frames = await command('historyFrames');
              assert.ok(frames.captures > 0 && frames.flat > 0 && frames.wrapped > 0);
              captures += frames.captures;
              const end = await command('quit');
              switches += end.switches;
              typed += end.inputs;
              clicks += end.clicks.length;
            }
            child.stdin.end();
            const [code] = await bounded(exited, 12000, 'fixture close timeout');
            if (record) assert.equal(code, 0);
          } else if (record) throw Error('fixture prematurely exited');
        } finally {
          child.stdin.end();
          worker = undefined;
          lines = undefined;
        }
      }
    }
  }
  try {
    const initial = await start(false);
    assert.equal(initial.session, null);
    assert.equal((await api('inbox?after=0')).items.length, 0);
    const session = await api('test', { uids: ids, rounds: 2 });
    assert.equal(session.items.length, 6);
    const slot = (uid, round) => session.items.find((x) => x.uid === uid && x.round === round);
    const message = (uid, round, from = uid) => ({ title: names[from - 1], text: slot(uid, round).code });
    const inspect = () => api('test/' + session.id);
    const readInbox = async () => (await api('inbox?after=0')).items;
    const observe = async (n) =>
      poll(
        async () => {
          const state = await api('test');
          const r = state.session;
          assert.equal(r.id, session.id);
          assert.ok(!r.items.some((i) => ['failed', 'unknown', 'expired', 'cancelled'].includes(i.state)));
          assert.ok(r.confirmed <= n);
          update({
            confirmed: r.confirmed,
            received: r.received,
            receipts: sent(r),
            inFlight: r.items
              .filter((i) => i.sourceId !== null && i.state !== 'sent')
              .map(({ uid, round, sourceId, state }) => ({ uid, round, sourceId, state })),
            switches: switches + state.contacts.reduce((t, c) => t + c.switches, 0),
            active: state.contacts.find((c) => c.selected)?.uid || 0,
          });
          return r.confirmed === n && r;
        },
        45000,
        'waiting for accepted replies',
      );

    update({ stage: 'first' });
    await command('open', { title: names[2] });
    await command('in', { messages: ids.map((uid) => message(uid, 1)) });
    const first = await observe(3);
    const before = sent(first);
    const beforeRows = (await readInbox()).map((r) => [r.id, r.uid, r.jobId]);
    assert.equal(before.length, 3);
    assert.equal(beforeRows.length, 3);
    assert.deepEqual(
      before.map((i) => [i.uid, i.round]),
      [
        [1, 1],
        [2, 1],
        [3, 1],
      ],
    );
    const firstView = await command('state');
    assert.equal(firstView.clicks.length, 3);
    assert.equal(firstView.inputs, 3);
    for (const uid of ids) assert.deepEqual(firstView.replies[names[uid - 1]], [slot(uid, 1).reply]);
    update({ stage: 'restart', active: 0 });
    await stop(true);
    assert.equal(clicks, 3);
    const after = await start(true);
    assert.ok(after.contacts.every((c) => !c.writable));
    assert.deepEqual(sent(await inspect()), before);
    const resumedView = await command('state');
    assert.ok(resumedView.emptyPane);
    assert.deepEqual(resumedView.replies, firstView.replies);
    assert.equal(resumedView.inputs + resumedView.clicks.length, 0);
    assert.deepEqual(
      (await readInbox()).map((r) => [r.id, r.uid, r.jobId]),
      beforeRows,
    );

    update({ stage: 'hidden', restarted: true, switches });
    await command('in', { messages: [message(1, 2), message(3, 2), message(2, 2)] });
    await command('showRows', { hidden: names[0] });
    const held = await observe(5);
    assert.equal(held.items.find((i) => i.uid === 1 && i.round === 2).state, 'waiting');
    assert.deepEqual((await command('state')).replies.Alice, firstView.replies.Alice);

    update({ stage: 'duplicate' });
    // A repeated valid code and a code belonging to another sender must be ignored.
    await command('in', { messages: [message(2, 1), message(1, 2, 3)] });
    await poll(
      async () => {
        const seen = await readInbox();
        assert.ok(seen.length <= 7);
        return seen.length === 7 && seen.filter((r) => r.flow === 'test_ignored').length === 2;
      },
      25000,
      'ignore duplicate and wrong sender',
    );
    assert.equal((await inspect()).confirmed, 5);
    assert.equal((await command('state')).clicks.length, 2);

    update({ stage: 'recover', ignored: 2 });
    if (withDelay) await command('historyLag', { frames: 5, delayMs: 220 });
    await command('showRows');
    const final = await observe(6);
    const receipts = sent(final);
    const allRows = await readInbox();
    assert.equal(allRows.length, 8);
    assert.ok(!final.active && final.received === 6);
    assert.deepEqual(
      receipts.filter((r) => r.round === 1),
      before,
    );
    for (const prop of ['jobId', 'sourceId', 'outgoingId']) {
      const keys = receipts.map((i) => i[prop]);
      assert.ok(keys.every((i) => Number.isSafeInteger(i) && i > 0));
      assert.equal(new Set(keys).size, 6);
    }
    assert.equal(new Set(receipts.flatMap((r) => [r.sourceId, r.outgoingId])).size, 12);
    for (const item of receipts) {
      const source = allRows.find((row) => row.id === item.sourceId);
      assert.deepEqual(
        [source.uid, source.jobId, source.text, source.state],
        [item.uid, item.jobId, slot(item.uid, item.round).code, 'sent'],
      );
    }
    update({ stage: 'verify' });
    const actual = await command('state');
    assert.equal(actual.clicks.length, 3);
    for (const uid of ids)
      assert.deepEqual(actual.replies[names[uid - 1]], [slot(uid, 1).reply, slot(uid, 2).reply]);
    const counts = await api('reliability');
    assert.equal(counts.pending + counts.working + counts.unknown, 0);
    await stop(true);
    assert.equal(clicks, 6);
    assert.equal(typed, 6);
    assert.ok(switches >= 3 && captures > 0);
    databaseChecks(dir, receipts);
    return { switches, clicks, typed, captures, active: 0, verifiedStorage: true };
  } finally {
    await stop();
  }
}
