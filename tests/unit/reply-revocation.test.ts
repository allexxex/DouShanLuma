import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../../packages/core/store.ts';
import { defaults, type ChatStatus } from '../../packages/shared/contracts.ts';

const account = 'visible:revocation';
const enabled = { ...defaults, enabled: true };

function setup(t: test.TestContext, restartable = false) {
  const dir = restartable ? mkdtempSync(join(tmpdir(), 'dsl-revoke-')) : null;
  const file = dir ? join(dir, 'queue.sqlite') : ':memory:';
  let now = Date.now();
  let db = new Store(file, () => now);
  t.after(() => {
    db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const chats: ChatStatus[] = ['A', 'B'].map((contact) => ({
    contact, title: contact, conversation: 'thread-' + contact, enabled: true,
    bound: true, followBackground: true, allowReplies: true, detail: 'visible_chat_ready',
  }));
  db.syncChats(account, chats);
  db.setPolicy(enabled);
  let sequence = 0;
  const queue = (origin: 'onebot' | 'manual' | 'test', uid = 1) => {
    const chat = chats[uid - 1];
    const session = origin === 'test' ? db.checks.start([uid], 1, () => 'reply') : null;
    const { id } = db.ingest({
      account, contact: chat.contact, conversation: chat.conversation, name: chat.title,
      nativeId: 'msg-' + ++sequence, text: session?.items[0].code ?? '同一条文字',
      time: Math.floor(now / 1000), direction: 'in', kind: 'private_text',
    });
    if (session) return db.checks.status(session.id)!.items[0].jobId!;
    if (origin === 'manual') return db.manualReply(id, uid, '收到');
    assert.equal(db.claimEvents()[0].id, id);
    return db.reserve(uid, '收到', null, id);
  };
  return {
    get db() { return db; },
    queue,
    advance: (ms: number) => (now += ms),
    change: (options: Partial<ChatStatus>) => db.syncChats(account, [{ ...chats[0], ...options }, chats[1]]),
    restart() {
      assert.ok(dir);
      db.close();
      db = new Store(file, () => now);
    },
  };
}

test('执行中关闭再开启转发，未点击的机器人任务不复活，同一人的新来信仍可回复', (t) => {
  const { db, queue, advance } = setup(t);
  const old = queue('onebot');
  assert.equal(db.take(false)?.id, old);
  db.setPolicy(defaults);
  db.setPolicy(enabled);
  assert.equal(db.job(old)?.state, 'working');
  db.finish(old, { state: 'retry', reason: 'visible_window_minimized' });
  advance(2000);
  assert.equal(db.take(false), undefined);
  assert.equal(db.job(old)?.reason, 'policy_changed');
  assert.equal(db.job(old)?.state, 'failed');
  const fresh = queue('onebot');
  assert.equal(db.take(false)?.id, fresh);
  db.finish(fresh, { state: 'sent', nativeId: 'new-receipt' });
  assert.equal(db.counts().sent, 1);
});

test('执行时联系人被暂停，重开队列后只查回执，无点击凭证也不补发旧手工任务', (t) => {
  const f = setup(t, true);
  const old = f.queue('manual');
  assert.equal(f.db.take(false)?.id, old);
  f.change({ enabled: false });
  f.change({ enabled: true });
  f.restart();
  assert.equal(f.db.job(old)?.state, 'unknown');
  assert.equal(f.db.take(true)?.id, old);
  f.db.finish(old, { state: 'retry', reason: 'visible_history_changed' });
  assert.equal(f.db.job(old)?.state, 'unknown');
  const other = f.queue('manual', 2);
  assert.equal(f.db.take(false)?.id, other);
  f.db.finish(other, { state: 'sent', nativeId: 'other' });
  f.advance(31_000);
  assert.equal(f.db.take(true)?.id, old);
  f.db.finish(old, { state: 'retry', reason: 'no_recorded_invoke' });
  f.advance(2_000);
  assert.equal(f.db.take(false), undefined);
  assert.equal(f.db.job(old)?.reason, 'chat_permission_changed');
  assert.equal(f.db.job(old)?.state, 'failed');
  assert.equal(f.db.job(other)?.state, 'sent');
});

test('待核实期间撤销回复权限，恢复后仍能确认已经点击的回执', (t) => {
  const f = setup(t, true);
  const job = f.queue('onebot');
  assert.equal(f.db.take(false)?.id, job);
  f.db.finish(job, { state: 'unknown', reason: 'ipc_disconnected' });
  f.change({ allowReplies: false });
  f.change({ allowReplies: true });
  f.restart();
  f.advance(31_000);
  assert.equal(f.db.take(true)?.id, job);
  f.db.finish(job, { state: 'sent', nativeId: 'original-receipt' });
  const outgoing = f.db.job(job)?.outgoing;
  assert.ok(outgoing);
  f.restart();
  assert.equal(f.db.job(job)?.outgoing, outgoing);
  assert.equal(f.db.take(true), undefined);
  assert.equal(f.db.take(false), undefined);
  assert.equal(f.db.history(1, 10).filter((r) => r.direction === 'out').length, 1);
});

test('待核实期间临时封锁联系人，只阻止该人的重试，不波及其他会话', (t) => {
  const { db, queue, advance } = setup(t);
  const held = queue('manual');
  const other = queue('manual', 2);
  assert.equal(db.take(false)?.id, held);
  db.finish(held, { state: 'unknown', reason: 'ipc_disconnected' });
  db.setPolicy({ ...enabled, block: [1] });
  db.setPolicy(enabled);
  advance(31_000);
  assert.equal(db.take(true)?.id, held);
  db.finish(held, { state: 'retry', reason: 'no_recorded_invoke' });
  assert.equal(db.job(held)?.reason, 'policy_changed');
  assert.equal(db.job(held)?.state, 'failed');
  assert.equal(db.take(false)?.id, other);
  db.finish(other, { state: 'sent', nativeId: 'other-receipt' });
  advance(2_000);
  assert.equal(db.take(false), undefined);
});

test('只关转发不影响正在等待窗口恢复的本地回复和测试码', (t) => {
  const { db, queue, advance } = setup(t);
  for (const origin of ['manual', 'test'] as const) {
    const job = queue(origin);
    assert.equal(db.take(false)?.id, job);
    db.setPolicy(defaults);
    db.finish(job, { state: 'retry', reason: 'visible_history_changed' });
    advance(1000);
    assert.equal(db.take(false)?.id, job);
    db.finish(job, { state: 'sent', nativeId: 'receipt-' + origin });
    assert.equal(db.job(job)?.state, 'sent');
    db.setPolicy(enabled);
  }
});

test('执行时停止收发测试，原任务不能再次进入发送，迟到的真实回执仍可落账', (t) => {
  const { db, queue, advance } = setup(t);
  const first = queue('test');
  assert.equal(db.take(false)?.id, first);
  db.checks.stop(db.checks.status()!.id);
  db.finish(first, { state: 'retry', reason: 'target_row_changed' });
  assert.equal(db.checks.status()?.items[0].state, 'cancelled');
  advance(2000);
  assert.equal(db.take(false), undefined);
  const second = queue('test');
  assert.equal(db.take(false)?.id, second);
  db.checks.stop(db.checks.status()!.id);
  db.finish(second, { state: 'sent', nativeId: 'clicked-before-cancel' });
  assert.equal(db.checks.status()?.confirmed, 1);
  assert.equal(db.take(false), undefined);
});

test('测试码在等待核对期间过期，确认从未点击后立即结束任务', (t) => {
  const { db, queue, advance } = setup(t);
  const job = queue('test');
  assert.equal(db.take(false)?.id, job);
  db.finish(job, { state: 'unknown', reason: 'agent_timeout' });
  advance(300_000);
  assert.equal(db.take(true)?.id, job);
  db.finish(job, { state: 'retry', reason: 'no_recorded_invoke' });
  assert.equal(db.job(job)?.state, 'failed');
  assert.equal(db.job(job)?.reason, 'test_expired');
  assert.equal(db.checks.status()?.active, false);
  assert.equal(db.checks.status()?.items[0].state, 'expired');
  assert.equal(db.take(false), undefined);
});

test('升级旧队列保留原编号，未撤权且确认未点击的任务仍能重试一次', (t) => {
  const f = setup(t, true);
  const id = f.queue('onebot');
  const source = f.db.take(false)?.source;
  assert.ok(source);
  f.db.db.exec('ALTER TABLE outbox DROP COLUMN retry_blocked');
  f.restart();
  assert.equal(f.db.take(false), undefined);
  const inspect = f.db.take(true)!;
  assert.equal(inspect.id, id);
  assert.equal(inspect.source, source);
  f.db.finish(id, { state: 'retry', reason: 'no_recorded_invoke' });
  f.advance(2_000);
  assert.equal(f.db.take(false)?.id, id);
  f.db.finish(id, { state: 'sent', nativeId: 'migrated-receipt' });
  f.restart();
  assert.equal(f.db.job(id)?.source, source);
  assert.equal(f.db.job(id)?.state, 'sent');
  assert.equal(f.db.take(true), undefined);
  assert.equal(f.db.take(false), undefined);
});
