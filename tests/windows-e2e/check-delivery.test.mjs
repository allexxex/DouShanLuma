// Deterministic checks for the read-only operator tool. No real service needed.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { observe, preflight, reader } from '../../scripts/check-delivery.mjs';

const runId = 'b'.repeat(32);
function fixture(order = [1, 2, 1, 2]) {
  const rounds = new Map();
  const items = order.map((uid, i) => {
    const round = (rounds.get(uid) ?? 0) + 1;
    rounds.set(uid, round);
    const code = 'DSL-' + String(i).padStart(12, '0');
    return { code, uid, round, state: 'sent', sourceId: i * 2 + 1, jobId: 15 + i, outgoingId: i * 2 + 2,
      reply: '已收到 ' + code, receivedAt: 330 + i * 20, sentAt: 340 + i * 20 };
  });
  const test = { version: '0.4.9', online: true, now: 480,
    contacts: [1, 2, 3].map((uid) => ({ uid, name: 'private', writable: true, background: uid < 3, switches: 3 })),
    session: { id: runId, active: false, items, received: items.length, confirmed: items.length, startedAt: 300, expiresAt: 300300 } };
  const inbox = items.map((i) => ({ id: i.sourceId, uid: i.uid, text: i.code, name: 'private',
    flow: 'handled', state: 'sent', jobId: i.jobId }));
  const jobs = items.map((i) => ({ id: i.jobId, uid: i.uid, sourceId: i.sourceId, outgoingId: i.outgoingId,
    state: 'sent', origin: 'test', attempts: 1 }));
  return { test, inbox, jobs, reliability: { startedAt: 80, workerRestarts: 0, pending: 0, working: 0, unknown: 0 } };
}
function active(done) {
  const f = structuredClone(done);
  const s = f.test.session;
  s.active = true;
  s.received = s.confirmed = 0;
  for (const i of s.items) {
    Object.assign(i, { state: 'waiting', sourceId: null, jobId: null, outgoingId: null, receivedAt: null, sentAt: null });
  }
  f.test.now = 300;
  for (const c of f.test.contacts) c.switches = 1;
  return f;
}
async function exercise(frames, options = { multi: true }) {
  let n = 0;
  const seen = [];
  const get = async (path) => {
    const f = frames[Math.min(frames.length - 1, n)];
    if (['reliability', 'test'].includes(path)) return f[path];
    if (path.startsWith('test/')) return f.test.session;
    if (path.startsWith('outbox/')) return f.jobs[Number(path.split('/')[1]) - 15];
    const q = new URLSearchParams(path.split('?')[1]);
    assert.equal(q.get('limit'), '1');
    const i = Number(q.get('after')) / 2;
    return { items: f.inbox.slice(i, i + 1) };
  };
  const result = await observe(get, { timeout: 5, ...options }, (e) => seen.push(e), {
    now: () => n * 1000, sleep: async () => { n++; },
  });
  assert.doesNotMatch(JSON.stringify([seen, result]), /private|DSL-|uid|sourceId|jobId|outgoingId|bbbbbbbb/);
  return result.result;
}

test('active and new tests, old completions ignored, optional restart evidence', async () => {
  const done = fixture();
  const earlier = fixture();
  earlier.test.now = 280;
  earlier.test.session.id = 'c'.repeat(32);
  const later = structuredClone(done);
  later.reliability.startedAt = 700;
  assert.equal(await exercise([done]), 'timeout');
  assert.equal(await exercise([earlier, active(done), done]), 'verified');
  assert.equal(await exercise([active(done), done], { restart: true }), 'restart_timeout');
  assert.equal(await exercise([active(done), done, later], { restart: true, multi: true }), 'restored');
  const alone = fixture([1]);
  assert.equal(await exercise([active(alone), alone], {}), 'verified');
  assert.equal(await exercise([active(alone), alone]), 'sequence');
});
test('switches have to belong to the participants and be observed within a worker lifetime', async () => {
  const done = fixture();
  const grouped = fixture([1, 1, 2, 2]);
  assert.equal(await exercise([active(grouped), grouped]), 'sequence');
  const noB = structuredClone(done);
  noB.test.contacts[1].switches = 1;
  assert.equal(await exercise([active(noB), noB]), 'switches');
  const newWorker = structuredClone(done);
  newWorker.reliability.workerRestarts++;
  assert.equal(await exercise([active(done), newWorker]), 'switches');
  assert.equal(await exercise([active(done), noB], {}), 'verified');
});
test('do not follow another run, or accept a stopped, missing or partially completed one', async () => {
  const good = fixture();
  const bad = fixture();
  bad.test.session.id = 'd'.repeat(32);
  assert.equal(await exercise([active(good), bad]), 'mismatch');
  const stopped = active(good);
  stopped.test.session.active = false;
  assert.equal(await exercise([active(good), stopped]), 'incomplete');
  const stale = fixture();
  stale.test.session.id = 'e'.repeat(32);
  assert.equal(await exercise([good, stale]), 'missing');
});

test('an offline or single fleeting post-restart sample cannot complete the check', async () => {
  const done = fixture();
  const later = fixture();
  later.reliability.startedAt = 600;
  const off = structuredClone(later);
  off.test.online = false;
  assert.equal(await exercise([active(done), done, off, off, off, later], { restart: true }), 'restart_timeout');
  assert.equal(await exercise([active(done), done, later, off, off, later], { restart: true }), 'restart_timeout');
});
test('diagnose missing sidebar and short history, never print unknown server details', async () => {
  const f = fixture();
  f.test.online = false;
  f.test.detail = 'sidebar_unconfirmed';
  for (const c of f.test.contacts) {
    c.writable = false;
    c.detail = c.uid === 3 ? 'visible_history_too_short' : 'private';
  }
  f.health = { version: f.test.version, online: false };
  const snapshot = await preflight(async (path) => f[path]);
  assert.deepEqual(snapshot.suggestions, ['visible_history_too_short', 'sidebar_unconfirmed']);
  assert.doesNotMatch(JSON.stringify(snapshot), /private/);
});
async function diagnostic(botRecovery) {
  const f = fixture();
  f.reliability.now = 30000;
  f.reliability.botRecovery = botRecovery;
  f.health = { version: f.test.version, online: true };
  return preflight(async (key) => f[key]);
}

test('keep queued robot events separate from zero pending sends', async () => {
  const result = await diagnostic({ contacts: 2, queued: 3, nextAt: 220001, names: ['private'] });
  assert.equal(result.pending, 0);
  assert.deepEqual(result.botRecovery, { contacts: 2, queued: 3, earliestSeconds: 191 });
  assert.doesNotMatch(JSON.stringify(result), /private|nextAt|220001/);
});
test('accept an older service without a recovery counter', async () => {
  assert.equal(Object.hasOwn(await diagnostic(undefined), 'botRecovery'), false);
});
test('show zero after the last held event is released', async () => {
  const result = await diagnostic({ contacts: 0, queued: 0, nextAt: null });
  assert.deepEqual(result.botRecovery, { contacts: 0, queued: 0, earliestSeconds: 0 });
});
test('do not print negative waits on the recovery boundary', async () => {
  const result = await diagnostic({ contacts: 1, queued: 1, nextAt: 29999 });
  assert.equal(result.botRecovery.earliestSeconds, 0);
});
test('reject a wait without a valid deadline', async () => {
  await assert.rejects(() => diagnostic({ contacts: 1, queued: 1, nextAt: null }), /incompatible/);
});
test('reject impossible recovery counts', async () => {
  for (const bad of [null, { contacts: 3, queued: 2, nextAt: 40000 },
    { contacts: 0, queued: 1, nextAt: 40000 }, { contacts: 1, queued: 'private', nextAt: 40000 }])
    await assert.rejects(() => diagnostic(bad), /incompatible/);
});

const broken = {
  'wrong source': (f) => f.inbox[0].id++,
  'wrong sender': (f) => f.inbox[3].uid++,
  'different text': (f) => f.inbox[0].text = 'private',
  'wrong flow': (f) => f.inbox[0].flow = 'test_ignored',
  'manual reply': (f) => f.jobs[0].origin = 'manual',
  'different target': (f) => f.jobs[0].uid++,
  'different source in job': (f) => f.jobs[0].sourceId++,
  'changed receipt': (f) => f.jobs[0].outgoingId++,
  'lost receipt': (f) => f.jobs[0].state = 'unknown',
  'source already consumed': (f) => f.test.session.items[1].sourceId = 1,
  'two replies share receipt': (f) => f.test.session.items[0].outgoingId = 4,
  'different job in inbox': (f) => f.inbox[0].jobId++,
  'outgoing reused as input': (f) => f.test.session.items[0].outgoingId = 5,
  'missing round': (f) => f.test.session.items[2].round = 3,
  'reply predates question': (f) => f.test.session.items[0].sentAt = 300,
  'unexpected reply': (f) => f.test.session.items[0].reply = 'private',
  'wrong run count': (f) => f.test.session.received++,
  'inbox replaced': (f) => f.inbox.length = 0,
};
for (const [label, change] of Object.entries(broken)) {
  test('reject ' + label, async () => {
    const done = fixture();
    change(done);
    assert.equal(await exercise([active(fixture()), done]), 'mismatch');
  });
}
test('even an internally consistent replacement receipt or new attempt after a restart fails', async () => {
  const done = fixture();
  const changed = fixture();
  changed.reliability.startedAt = 600;
  changed.jobs[0].attempts++;
  assert.equal(await exercise([active(done), done, changed], { restart: true }), 'mismatch');
  changed.jobs[0].attempts--;
  changed.jobs[0].outgoingId = changed.test.session.items[0].outgoingId = 999;
  assert.equal(await exercise([active(done), done, changed], { restart: true }), 'mismatch');
});

test('loopback only, GET only, no redirects or user data in the summary', async () => {
  for (const value of ['file:///test', '127.0.0.1:80', 80, '17631/path', 65536, '-1', '3000?ignored']) {
    assert.throws(() => reader(value));
  }
  const requests = [];
  const f = fixture();
  const service = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers['x-dsl-local']]);
    const value = { '/api/test': f.test, '/api/reliability': f.reliability, '/api/health': {
      version: f.test.version, enabled: false, online: true, network: { events: false, api: false }, bogus: 'private',
    } }[req.url];
    if (!value) {
      res.writeHead(302, { Location: '/private' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  try {
    const read = reader(service.address().port);
    const report = await preflight(read);
    assert.equal(report.ready, 3);
    assert.equal(report.background, 2);
    assert.doesNotMatch(JSON.stringify(report), /DSL-|private|uid|name|id|bbbbbbbb/);
    for (const path of ['../../x', '//example.invalid/', 'outbox/12/stop', 'test?all=true', 'inbox?after=0', 'messages']) {
      await assert.rejects(read(path), /parameters/);
    }
    await assert.rejects(read('outbox/1'), /unavailable/);
    assert.equal(requests.length, 4);
    for (const [method, url, header] of requests) {
      assert.equal(method, 'GET');
      assert.match(url, /^\/api\/(?:test|reliability|health|outbox\/1)$/);
      assert.equal(header, '1');
    }
  } finally {
    service.closeAllConnections();
    await new Promise((resolve) => service.close(resolve));
  }
});
