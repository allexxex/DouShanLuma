import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../../packages/core/store.ts';
import { defaults, type Incoming } from '../../packages/shared/contracts.ts';

function message(contact: string, nativeId: string): Incoming {
  return {
    contact, nativeId, conversation: 'session-' + contact, account: 'one-account',
    name: '同名', text: '同文', time: 1800000000, kind: 'private_text', direction: 'in',
  };
}
function receive(db: Store, contact: string, key: string) {
  const { id } = db.ingest(message(contact, key));
  return db.message(id)!;
}
const claim = (db: Store) => db.claimEvents(16, true, 'websocket').map((row) => row.id);
const idle = { contacts: 0, queued: 0, nextAt: null };
function setup(t: test.TestContext) {
  let now = 1800000000000;
  const db = new Store(':memory:', () => now);
  t.after(() => db.close());
  db.setPolicy({ ...defaults, enabled: true });
  return { db, advance: (ms: number) => (now += ms) };
}

test('WebSocket 回复写回后立即放行同一人，乱序、重复和较早回执均不能解除新一轮等待', (t) => {
  const { db } = setup(t);
  const a = receive(db, 'A', 'a1');
  const b = receive(db, 'B', 'b1');
  const a2 = receive(db, 'A', 'a2');
  const a3 = receive(db, 'A', 'a3');
  const b2 = receive(db, 'B', 'b2');
  assert.deepEqual(claim(db), [a.id, b.id]);
  const first = db.reserve(a.uid, 'a1', 'first', a.id, true);
  const other = db.reserve(b.uid, 'b1', 'other', b.id, true);
  assert.equal(db.reserve(a.uid, 'a1', 'first', a.id, true), first);
  assert.deepEqual(claim(db), []);
  db.responseWritten(other);
  assert.deepEqual(claim(db), [b2.id]);
  db.responseWritten(first);
  assert.deepEqual(claim(db), [a2.id]);
  const next = db.reserve(a.uid, 'a2', 'second', a2.id, true);
  db.responseWritten(first);
  assert.deepEqual(claim(db), []);
  assert.equal(db.reserve(a.uid, 'a1', 'first', a.id, true), first);
  db.responseWritten(first);
  assert.deepEqual(claim(db), []);
  db.responseWritten(next);
  assert.deepEqual(claim(db), [a3.id]);
  assert.deepEqual({ ...db.botRecovery() }, idle);
});

test('重启丢失 WebSocket 结果时，后两条等原会话恢复再计时，其他人继续，等待不占写锁', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsl-ws-test-'));
  const path = join(root, 'queue.sqlite');
  let now = 1800000000000;
  let db = new Store(path, () => now);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true });
  });
  db.setPolicy({ ...defaults, enabled: true });
  const a = receive(db, 'A', 'a1');
  const a2 = receive(db, 'A', 'a2');
  const a3 = receive(db, 'A', 'a3');
  assert.deepEqual(claim(db), [a.id]);
  now += 113_000;
  const job = db.reserve(a.uid, 'answer', null, undefined, true);
  const reserved = now;
  db.close();
  db = new Store(path, () => now);
  db.retireGrants();
  assert.deepEqual(claim(db), []);
  assert.equal(db.take(false)?.id, job);
  db.finish(job, { state: 'sent', nativeId: 'confirmed' });
  const b = receive(db, 'B', 'unrelated');
  assert.deepEqual(claim(db), [b.id]);
  const jobB = db.reserve(b.uid, 'immediate', null, b.id, true);
  db.responseWritten(jobB);
  assert.deepEqual({ ...db.botRecovery() }, { contacts: 1, queued: 2, nextAt: reserved + 190_000 });
  const tx = t.mock.method(db, 'transaction');
  now += 180_000;
  for (let i = 0; i < 50; i++) assert.deepEqual(claim(db), []);
  assert.equal(tx.mock.callCount(), 0);
  assert.throws(() => db.reserve(a.uid, '上次调用超时', null, undefined, true), /no_pending_incoming/);
  assert.equal(db.message(a2.id)?.flow, 'queued');
  now += 9_999;
  assert.deepEqual(claim(db), []);
  now++;
  assert.deepEqual(claim(db), [a2.id]);
  assert.deepEqual({ ...db.botRecovery() }, idle);
  now += 119_999;
  const second = db.reserve(a.uid, 'answer2', null, a2.id, true);
  db.responseWritten(second);
  assert.deepEqual(claim(db), [a3.id]);
  assert.equal(db.job(job)?.source, a.id);
  assert.equal(db.job(second)?.source, a2.id);
  assert.equal(db.job(job)?.state, 'sent');
});

for (const retired of [true, false]) {
  test((retired ? '断线取消' : '自然过期') + '的事件不补推，迟到动作不会抢占下一条新消息', (t) => {
    const { db, advance } = setup(t);
    const a = receive(db, 'A', 'old');
    const next = receive(db, 'A', 'new');
    const start = db.now();
    assert.deepEqual(claim(db), [a.id]);
    if (retired) db.retireGrants();
    advance(120_001);
    assert.deepEqual(claim(db), []);
    assert.equal(db.message(a.id)?.flow, retired ? 'unconfirmed' : 'expired');
    assert.deepEqual({ ...db.botRecovery() }, { contacts: 1, queued: 1, nextAt: start + 190_000 });
    assert.throws(() => db.reserve(a.uid, 'late', null), /no_pending_incoming/);
    advance(69_999);
    assert.deepEqual(claim(db), [next.id]);
    assert.throws(() => db.reserve(a.uid, 'late explicit', null, a.id), /reply_source_mismatch/);
    assert.equal(db.job(db.reserve(a.uid, 'new', null, next.id, true))?.source, next.id);
  });
}

test('无回复授权的只读事件、HTTP 回复和本机收信接口不受 WebSocket 等候限制', (t) => {
  const { db } = setup(t);
  const a = receive(db, 'A', 'one');
  const b = receive(db, 'A', 'two');
  assert.deepEqual(db.claimEvents(8, false, 'websocket').map((r) => r.id), [a.id, b.id]);
  const c = receive(db, 'A', 'three');
  const d = receive(db, 'A', 'four');
  const e = receive(db, 'A', 'five');
  assert.deepEqual(claim(db), [c.id]);
  db.reserve(c.uid, 'via HTTP', null, c.id);
  assert.deepEqual(db.claimEvents().map((r) => r.id), [d.id]);
  db.reserve(d.uid, 'via HTTP', null, d.id);
  assert.deepEqual(claim(db), [e.id]);
  assert.equal(db.inbox(0).items.length, 5);
  assert.deepEqual({ ...db.botRecovery() }, idle);
});
