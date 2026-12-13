import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../packages/core/store.ts';
import { Engine } from '../../packages/core/engine.ts';
import { testSnapshot } from '../../apps/server/desktop.ts';
import { ServiceMonitor } from '../../apps/server/reliability.ts';
import type { AgentStatus } from '../../packages/shared/contracts.ts';
import { defaults, type ChatStatus, type Incoming } from '../../packages/shared/contracts.ts';

const owner = 'visible:unit';
const profile = (id: number, enabled = true, allowReplies = true): ChatStatus => ({
  contact: 'p' + id,
  conversation: 'thread-' + id,
  title: '模拟联系人 ' + id,
  enabled,
  allowReplies,
  followBackground: true,
  bound: true,
  detail: 'visible_waiting_for_conversation',
});
const writable = () => 'reply' as const;

test('高流量联系人不抢占其他人，轮转顺序在 Core 重启后继续生效', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsl-fair-'));
  const file = join(dir, 'store.sqlite');
  let db = new Store(file, () => now);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.syncChats(
    owner,
    [1, 2, 3].map((n) => profile(n)),
  );
  const send = (uid: number, n: number) => {
    const id = db.ingest(incoming(uid, 'msg-' + n, 'same')).id;
    db.manualReply(id, uid, uid + '-' + n);
  };
  for (let i = 0; i < 4; i++) send(1, i);
  const first = db.take(false, writable)!;
  assert.equal(first.text, '1-0');
  db.finish(first.id, { state: 'sent', nativeId: 'receipt-0' });
  send(2, 0);
  send(2, 1);
  send(3, 0);
  db.close();
  db = new Store(file, () => now);
  const seen: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const job = db.take(false, writable)!;
    seen.push(job.text);
    db.finish(job.id, { state: 'sent', nativeId: 'receipt-' + i });
  }
  assert.deepEqual(seen, ['2-0', '3-0', '1-1', '2-1', '1-2', '1-3']);
  assert.equal(db.take(false), undefined);
});

test('回执复核遇到焦点错误仍保持只读，只有确认未点击才能再次排队', (t) => {
  const { db, advance } = setup(t);
  const first = db.ingest(incoming(1, 'one', 'original'));
  const second = db.ingest(incoming(2, 'one', 'original'));
  db.manualReply(first.id, 1, 'first');
  db.manualReply(second.id, 2, 'second');
  const a = db.take(false)!;
  db.finish(a.id, { state: 'unknown', reason: 'agent_timeout' });
  advance(16_000);
  assert.equal(db.take(true)?.id, a.id);
  db.finish(a.id, { state: 'retry', reason: 'visible_editor_not_focused' });
  assert.equal(db.job(a.id)?.state, 'unknown');
  const b = db.take(false)!;
  assert.equal(b.uid, 2);
  db.finish(b.id, { state: 'sent', nativeId: 'B' });
  advance(16_000);
  assert.equal(db.take(false), undefined);
  assert.equal(db.take(true)?.id, a.id);
  db.finish(a.id, { state: 'retry', reason: 'no_recorded_invoke' });
  advance(2_000);
  assert.equal(db.take(false)?.id, a.id);
});

test('点击后数据库暂时无法保存时只重试落库，不再执行桌面发送', async (t) => {
  const { db } = setup(t);
  const source = db.ingest(incoming(1, 'one', 'hello')).id;
  const job = db.manualReply(source, 1, 'ack');
  let count = 0;
  const engine = new Engine(db, {
    status: { state: 'ready', version: 'fixture', account: owner, detail: 'ready' },
    async execute() {
      count++;
      return { state: 'sent', nativeId: 'receipt' };
    },
  });
  const finish = db.finish.bind(db);
  db.finish = () => {
    throw Error('disk busy');
  };
  await assert.rejects(engine.tick(), /disk busy/);
  db.finish = finish;
  await engine.tick();
  await engine.tick();
  assert.equal(count, 1);
  assert.equal(db.job(job)?.state, 'sent');
});
const now = 1_800_000_000_000;
function incoming(id: number, key: string, text: string, time = now): Incoming {
  const p = profile(id);
  return {
    account: owner,
    contact: p.contact,
    name: p.title,
    conversation: p.conversation,
    kind: 'private_text',
    direction: 'in',
    time: Math.floor(time / 1000),
    nativeId: key,
    text,
  };
}
function setup(t: test.TestContext) {
  let clock = now;
  const db = new Store(':memory:', () => clock);
  db.syncChats(
    owner,
    [1, 2, 3].map((n) => profile(n)),
  );
  t.after(() => db.close());
  return { db, advance: (ms: number) => (clock += ms) };
}

function simultaneous(t: test.TestContext) {
  const context = setup(t);
  const { db } = context;
  const chats = [profile(1), profile(2), { ...profile(3), selected: true, detail: 'visible_chat_ready' }];
  const status: AgentStatus = {
    state: 'ready',
    account: owner,
    version: 'fixture',
    detail: 'visible_multi_ready',
    chats,
  };
  const sent: string[] = [];
  const engine = new Engine(db, {
    status,
    async execute(job, inspect) {
      assert.equal(inspect, false);
      assert.equal(job.contact, 'p' + job.text[0]);
      assert.equal(job.conversation, 'thread-' + job.text[0]);
      sent.push(job.text);
      return { state: 'sent', nativeId: 'receipt-' + job.id };
    },
  });
  const add = (uid: number, label: string) => {
    const id = db.ingest(incoming(uid, 'msg-' + label, 'same')).id;
    return db.manualReply(id, uid, uid + '-' + label);
  };
  return { ...context, engine, chats, sent, add };
}

test('空队列后第一批多联系人请求先回已打开的会话，持续连发仍按人轮转', async (t) => {
  const { engine, add, sent } = simultaneous(t);
  await engine.tick();
  for (const uid of [1, 2, 3]) add(uid, 'initial');
  for (let i = 0; i < 3; i++) {
    add(3, 'more-' + i);
    await engine.tick();
  }
  assert.deepEqual(sent, ['3-initial', '1-initial', '2-initial']);
  for (let i = 0; i < 4; i++) await engine.tick();
  assert.deepEqual(sent.slice(3), ['3-more-0', '3-more-1', '3-more-2']);
  for (const uid of [1, 3]) add(uid, 'next');
  await engine.tick();
  await engine.tick();
  assert.deepEqual(sent.slice(-2), ['3-next', '1-next']);
});

test('新进程首次读取队列不插队，已经等待的来信也保持原顺序', async (t) => {
  const { engine, add, sent, advance } = simultaneous(t);
  for (const uid of [1, 3]) add(uid, 'existing');
  await engine.tick();
  await engine.tick();
  await engine.tick();
  add(1, 'wait');
  advance(1001);
  add(3, 'new');
  await engine.tick();
  assert.deepEqual(sent, ['1-existing', '3-existing', '1-wait']);
});

test('多个会话显示选中或联系人与会话编号不符时只按既有顺序处理', async (t) => {
  const { engine, add, sent, chats } = simultaneous(t);
  chats[1].selected = true;
  await engine.tick();
  for (const uid of [1, 2, 3]) add(uid, 'ambiguous');
  for (let i = 0; i < 4; i++) await engine.tick();
  assert.deepEqual(sent, ['1-ambiguous', '2-ambiguous', '3-ambiguous']);
  chats[1].selected = false;
  chats[2].conversation = chats[0].conversation;
  for (const uid of [1, 3]) add(uid, 'changed');
  await engine.tick();
  await engine.tick();
  assert.deepEqual(sent.slice(3), ['1-changed']);
});

test('选中会话仍须通过权限与限速检查，受阻时其他会话继续', async (t) => {
  const { engine, add, sent, chats, db } = simultaneous(t);
  await engine.tick();
  add(1, 'free');
  const locked = add(3, 'locked');
  chats[2].allowReplies = false;
  await engine.tick();
  assert.deepEqual(sent, ['1-free']);
  assert.equal(db.job(locked)?.reason, 'policy_changed');
  chats[2].allowReplies = true;
  await engine.tick();
  db.setPolicy({ ...db.policy, perMinute: 1 });
  add(3, 'limit');
  await engine.tick();
  await engine.tick();
  add(2, 'run');
  const throttled = add(3, 'later');
  await engine.tick();
  assert.equal(db.job(throttled)?.reason, 'rate_limited');
  assert.deepEqual(sent, ['1-free', '3-limit', '2-run']);
});

test('测试前逐人核实账号、权限、定位和未确认回执，受阻会话不影响其他人', (t) => {
  const { db } = setup(t);
  const chats = [profile(1), profile(2), profile(3)];
  const status: AgentStatus = {
    account: owner,
    state: 'ready',
    detail: 'visible_multi_ready',
    version: 'fixture',
    chats,
  };
  const engine = new Engine(db, {
    status,
    async execute() {
      throw Error('preflight must be read-only');
    },
  });
  const read = () => testSnapshot(db, engine);
  assert.ok(read().contacts.every((c) => c.writable));
  const item = db.ingest(incoming(1, 'pending-receipt', 'one'));
  const job = db.manualReply(item.id, 1, 'one');
  assert.equal(db.take(false)!.id, job);
  db.finish(job, { state: 'unknown', reason: 'receipt_missing' });
  chats[1].detail = 'target_row_ambiguous';
  assert.deepEqual(
    read().contacts.map((c) => [c.writable, c.detail]),
    [
      [false, 'test_blocked_by_receipt'],
      [false, 'target_row_ambiguous'],
      [true, 'visible_waiting_for_conversation'],
    ],
  );
  assert.throws(() => db.checks.start([1], 1, writable), /test_blocked_by_receipt/);
  db.finish(job, { state: 'sent', nativeId: 'receipt' });
  chats[1].allowReplies = false;
  chats[2].enabled = false;
  assert.deepEqual(
    read().contacts.map((c) => c.detail),
    ['visible_waiting_for_conversation', 'test_reply_required', 'visible_paused'],
  );
  status.chats = chats.slice(0, 1);
  assert.equal(read().contacts[1].detail, 'test_route_missing');
  status.account = 'visible:other';
  assert.ok(read().contacts.every((c) => !c.writable && c.detail === 'account_mismatch'));
  assert.equal(read().detail, 'account_mismatch');
  assert.equal(read().session, null);
  assert.equal(db.job(job)?.state, 'sent');
});

test('诊断只记录实际状态变化，进程重连保留计数，敏感消息不出现在状态接口', (t) => {
  const { db, advance } = setup(t);
  const monitor = new ServiceMonitor(db);
  const chats = [profile(1), profile(2), profile(3, true, false)];
  const status: AgentStatus = {
    account: owner,
    state: 'ready',
    detail: 'visible_multi_ready',
    version: 'fixture',
    chats,
    workerRestarts: 0,
  };
  const engine = new Engine(db, {
    status,
    async execute() {
      throw Error('unexpected action');
    },
  });
  const log = () =>
    db.all<{ event: string; ref: number | null; reason: string | null }>(
      "SELECT event,ref,reason FROM audit_logs WHERE event LIKE 'worker_%' OR event LIKE 'agent_%' OR event IN ('chat_blocked','chat_restored') ORDER BY id",
    );
  monitor.observe(status);
  const source = db.ingest(incoming(1, 'private-sender-id', 'private-incoming')).id;
  const id = db.manualReply(source, 1, 'private-outgoing');
  advance(1234);
  const initial = monitor.snapshot(engine, 18);
  assert.equal(initial.mode, 'ready');
  assert.equal(initial.ready, 3);
  assert.equal(initial.writable, 2);
  assert.equal(initial.oldestAgeMs, 1234);
  assert.equal(initial.pending, 1);
  assert.equal(initial.lastReceivedAt, now);
  assert.equal(initial.lastConfirmedAt, null);
  assert.doesNotMatch(JSON.stringify(initial), /private-|模拟联系人|thread-|visible:unit/);
  chats[0].detail = 'visible_switching_conversation';
  for (let i = 0; i < 200; i++) monitor.observe(status);
  assert.equal(log().length, 1);
  assert.equal(db.take(false)?.id, id);
  assert.equal(monitor.snapshot(engine, 45).working, 1);
  db.finish(id, { state: 'sent', nativeId: 'receipt' });
  assert.equal(monitor.snapshot(engine, 11).lastConfirmedAt, now + 1000);
  chats[0].detail = 'target_row_ambiguous_or_missing';
  status.detail = 'visible_partial';
  monitor.observe(status);
  monitor.observe(status);
  assert.equal(monitor.snapshot(engine, 120).mode, 'partial');
  assert.equal(monitor.snapshot(engine, 120).writable, 1);
  assert.equal(log().filter((r) => r.event === 'chat_blocked' && r.ref === 1).length, 1);
  chats[0].detail = 'visible_chat_ready';
  status.detail = 'visible_multi_ready';
  status.workerRestarts = 1;
  monitor.observe(status);
  monitor.observe(null);
  monitor.observe(status);
  assert.equal(log().filter((r) => r.event === 'chat_restored' && r.ref === 1).length, 1);
  assert.equal(log().filter((r) => r.event === 'worker_restarted' && r.ref === 1).length, 1);
  assert.doesNotMatch(JSON.stringify(log()), /private-|模拟联系人|thread-|visible:unit/);
});

test('只读最小化、权限关闭和账号不一致时，不能显示可发送', (t) => {
  const { db } = setup(t);
  const monitor = new ServiceMonitor(db, 2);
  const status: AgentStatus = {
    account: owner,
    state: 'degraded',
    detail: 'visible_minimized_reading',
    canSend: false,
    version: 'fixture',
    chats: [profile(1)],
    workerRestarts: 3,
  };
  const adapter = {
    status: status as AgentStatus | null,
    async execute() {
      throw Error('unexpected action');
    },
  };
  const engine = new Engine(db, adapter);
  monitor.observe(status);
  const passive = monitor.snapshot(engine, 50);
  assert.equal(passive.mode, 'passive');
  assert.equal(passive.writable, 0);
  assert.equal(passive.coreRestarts, 2);
  status.account = 'visible:unconfirmed';
  const mismatch = monitor.snapshot(engine, 50);
  assert.equal(mismatch.mode, 'blocked');
  assert.equal(mismatch.detail, 'account_mismatch');
  status.account = owner;
  status.state = 'ready';
  status.detail = 'visible_receive_only';
  assert.equal(monitor.snapshot(engine, 50).mode, 'receive_only');
  assert.equal(monitor.snapshot(engine, 50).writable, 0);
  assert.equal(engine.delivery(db.route(1)!), 'relay');
  adapter.status = { account: owner, state: 'ready', detail: '', version: 'fixture', canSend: true };
  assert.equal(monitor.snapshot(engine, 4).detail, 'ready');
  adapter.status = null;
  const offline = monitor.snapshot(engine, null);
  assert.equal(offline.mode, 'offline');
  assert.equal(offline.workerRestarts, 3);
});

test('本地测试不依赖 OneBot，三个联系人交替发码，每个码只产生一次正确出站', (t) => {
  const { db, advance } = setup(t);
  assert.equal(db.policy.enabled, false);
  const run = db.checks.start([2, 1, 3], 2, writable);
  assert.equal(new Set(run.items.map((i) => i.code)).size, 6);
  assert.throws(() => db.checks.start([2], 1, writable), /test_in_progress/);
  for (const item of run.items) {
    const m = incoming(item.uid, 'item-' + item.round, item.code);
    assert.equal(db.ingest(m).inserted, true);
    assert.equal(db.ingest(m).inserted, false);
    db.ingest({ ...m, nativeId: 'again-' + item.round });
  }
  assert.deepEqual(db.claimEvents(), []);
  for (const item of run.items) {
    const job = db.take(false, writable)!;
    assert.equal(job.uid, item.uid);
    assert.equal(job.origin, 'test');
    assert.equal(job.text, item.reply);
    assert.equal(job.contact, 'p' + item.uid);
    assert.equal(job.sourceNativeId, 'item-' + item.round);
    assert.throws(() => db.manualReply(job.source, job.uid, '重复'), /reply_already_reserved/);
    advance(123);
    db.finish(job.id, { state: 'sent', nativeId: 'receipt-' + job.id });
  }
  assert.ok(!db.take(false));
  const done = db.checks.status()!;
  assert.equal(done.confirmed, 6);
  assert.equal(done.received, 6);
  assert.ok(done.items.every((i) => i.state === 'sent' && i.sourceId && i.jobId && i.outgoingId));
  assert.equal(done.active, false);
  assert.equal(done.items[0].sentAt, now + 123);
  advance(300000);
  db.checks.stop(done.id);
  assert.deepEqual(db.checks.status(), done);
  assert.equal(db.logs().filter((m) => m.flow === 'test_ignored').length, 6);
});

test('错误联系人、历史旧码、已回答、只收信与取消不能触发测试，也不外发到 OneBot', (t) => {
  const { db } = setup(t);
  db.setPolicy({ ...defaults, enabled: true });
  const run = db.checks.start([1, 2, 3], 1, writable);
  const [one, two, three] = run.items;
  db.ingest(incoming(2, 'x', one.code));
  db.ingest(incoming(1, 'old', one.code, now - 10000));
  db.ingest({ ...incoming(2, 'b', two.code), laterOutgoingVisible: true });
  db.ingest({ ...incoming(3, 'c', three.code), receiveOnly: true });
  assert.deepEqual(
    db.checks.status()?.items.map((i) => i.state),
    ['waiting', 'blocked', 'blocked'],
  );
  db.checks.stop(run.id);
  db.ingest(incoming(1, 'new', one.code));
  assert.deepEqual(db.claimEvents(), []);
  assert.equal(db.take(false), undefined);
  assert.equal(db.history(1, 20, undefined, true).length, 0);
  const normal = db.ingest(incoming(1, 'regular', '普通私聊'));
  assert.equal(db.claimEvents()[0].id, normal.id);
});

test('测试期间日常权限、封锁、取消、超时与待核实回执都按原队列处理', (t) => {
  const { db, advance } = setup(t);
  assert.throws(() => db.checks.start([], 1, writable), /invalid_test_request/);
  assert.throws(() => db.checks.start([1, 1], 1, writable), /invalid_test_request/);
  assert.throws(() => db.checks.start([1, 7], 1, writable), /chat_not_writable/);
  assert.equal(db.checks.status(), null);
  const first = db.checks.start([1, 2], 1, writable);
  db.ingest(incoming(1, 'n1', first.items[0].code));
  db.setPolicy({ ...defaults, block: [2] });
  assert.equal(db.checks.status()!.items[1].state, 'blocked');
  db.setPolicy(defaults);
  assert.equal(db.checks.status()!.items[0].state, 'pending');
  db.checks.stop(first.id);
  assert.equal(db.take(false), undefined);
  assert.equal(db.checks.status()!.items[0].state, 'cancelled');
  const second = db.checks.start([1, 2], 1, writable);
  db.ingest(incoming(1, 'n2', second.items[0].code));
  advance(300_001);
  assert.equal(db.checks.status()?.active, false);
  assert.equal(db.checks.status()?.items[0].state, 'expired');
  db.ingest(incoming(2, 'n3', second.items[1].code, now + 300_001));
  assert.equal(db.take(false), undefined);
  assert.ok(db.checks.status()!.items.every((i) => i.state === 'expired'));
  const third = db.checks.start([1], 1, writable);
  db.syncChats(owner, [profile(1, false)]);
  db.syncChats(owner, [profile(1)]);
  db.ingest(incoming(1, 'n4', third.items[0].code, now + 300_001));
  assert.equal(db.take(false), undefined);
  const last = db.checks.start([1], 1, writable);
  db.ingest(incoming(1, 'n5', last.items[0].code, now + 300_001));
  const j = db.take(false)!;
  db.finish(j.id, { state: 'unknown', reason: 'receipt_missing' });
  assert.throws(() => db.checks.start([1], 1, writable), /test_blocked_by_receipt/);
  assert.ok(db.checks.start([2], 1, writable).active);
  assert.equal(db.take(false), undefined);
});

test('不同会话不会相互堵塞，切换等待不会耗尽六次重试额度', (t) => {
  const { db, advance } = setup(t);
  const run = db.checks.start([1, 2], 1, writable);
  for (const item of run.items) db.ingest(incoming(item.uid, 'same', item.code));
  const a = db.take(false)!;
  db.finish(a.id, { state: 'retry', reason: 'visible_switching_conversation' });
  const b = db.take(false)!;
  assert.equal(b.uid, 2);
  db.finish(b.id, { state: 'sent', nativeId: 'done-B' });
  for (let i = 0; i < 10; i++) {
    advance(700);
    assert.equal(db.take(false)!.id, a.id);
    db.finish(a.id, { state: 'retry', reason: 'visible_switching_conversation' });
  }
  assert.equal(db.job(a.id)!.attempts, 0);
  assert.equal(db.activity().filter((e) => e.event === 'send_waiting').length, 1);
  advance(700);
  assert.equal(db.take(false)!.id, a.id);
  db.finish(a.id, { state: 'sent', nativeId: 'done-A' });
  assert.equal(db.checks.status()?.confirmed, 2);
  assert.equal(db.job(a.id)!.attempts, 1);
});

test('重启恢复未完成测试，已发送的测试码、IPC 重投及待核实回复都不会重发', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsl-db-'));
  const file = join(dir, 'store.sqlite');
  let db = new Store(file, () => now);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.syncChats(owner, [profile(1), profile(2)]);
  const run = db.checks.start([1, 2], 1, writable);
  const m = incoming(1, 'first', run.items[0].code);
  db.ingest(m);
  const one = db.take(false)!;
  db.close();
  db = new Store(file, () => now + 2000);
  assert.equal(db.take(false), undefined);
  assert.equal(db.take(true)!.id, one.id);
  db.finish(one.id, { state: 'sent', nativeId: 'sent-A' });
  db.ingest(m);
  db.ingest({ ...m, nativeId: 'duplicate-code' });
  db.ingest(incoming(2, 'second', run.items[1].code));
  const two = db.take(false)!;
  assert.equal(two.uid, 2);
  db.finish(two.id, { state: 'sent', nativeId: 'sent-B' });
  db.close();
  db = new Store(file, () => now + 3000);
  assert.equal(db.checks.status(run.id)?.confirmed, 2);
  assert.equal(db.take(true), undefined);
  assert.equal(db.take(false), undefined);
  assert.equal(db.inbox(0).items.length, 3);
});

test('收信游标只取更新的入站，分页、UID 过滤和关闭回复后均可继续接收', (t) => {
  const { db } = setup(t);
  db.ingest(incoming(3, 'old', '旧消息'));
  const head = db.inbox();
  assert.deepEqual(head, { cursor: 1, items: [], more: false });
  const a = db.ingest(incoming(1, 'a', 'A'));
  const reply = db.manualReply(a.id, 1, 'ok');
  db.finish(reply, { state: 'sent', nativeId: 'sent-a' });
  const b = db.ingest(incoming(2, 'b', 'B'));
  const c = db.ingest(incoming(1, 'c', 'C'));
  const part = db.inbox(head.cursor, undefined, 2);
  assert.deepEqual(
    part.items.map((i) => i.id),
    [a.id, b.id],
  );
  assert.equal(part.more, true);
  assert.equal(db.inbox(part.cursor).items[0].id, c.id);
  assert.equal(db.inbox(c.id).cursor, c.id);
  assert.deepEqual(
    db.inbox(head.cursor, 1).items.map((i) => i.text),
    ['A', 'C'],
  );
});
