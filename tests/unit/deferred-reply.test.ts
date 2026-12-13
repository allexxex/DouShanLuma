import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../../packages/core/engine.ts';
import { Store } from '../../packages/core/store.ts';
import { Protocol } from '../../packages/onebot-v11/onebot.ts';
import { defaults, type AgentStatus, type ChatStatus } from '../../packages/shared/contracts.ts';

const account = 'visible:fixture';

function setup(t: test.TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const chats: ChatStatus[] = ['A', 'B'].map((contact) => ({
    contact,
    title: contact,
    conversation: 'thread-' + contact,
    bound: true,
    enabled: true,
    allowReplies: true,
    followBackground: true,
    detail: 'visible_chat_ready',
  }));
  const status: AgentStatus = {
    state: 'ready',
    detail: 'visible_multi_ready',
    version: '1.1.36.0',
    account,
    chats,
    canSend: true,
  };
  store.syncChats(account, chats);
  store.setPolicy({ ...defaults, enabled: true });
  const clicks: string[] = [];
  const engine = new Engine(store, {
    status,
    execute: async (job) => {
      clicks.push(job.contact + '/' + job.text);
      return { state: 'sent', nativeId: 'sent-' + job.id };
    },
  });
  const deliver = engine.delivery.bind(engine);
  const protocol = new Protocol(
    store,
    () => engine.online,
    (id) => engine.wait(id, 2000),
    () => status.canSend !== false,
    deliver,
    (route) => engine.canDeferReply(route),
  );
  const ingest = (i: number, id: string) => {
    const chat = chats[i];
    return store.ingest({
      account,
      contact: chat.contact,
      conversation: chat.conversation,
      name: chat.title,
      nativeId: id,
      text: '相同内容',
      time: Math.floor(Date.now() / 1000),
      kind: 'private_text',
      direction: 'in',
    });
  };
  const issue = () => store.claimEvents(16, deliver);
  const action = (uid: number, source: number, text: string) =>
    protocol.respond({
      action: 'send_private_msg',
      params: {
        user_id: uid,
        message: [
          { type: 'reply', data: { id: source } },
          { type: 'text', data: { text } },
        ],
      },
      echo: 'action-' + source,
    });
  return { store, engine, status, chats, ingest, issue, action, protocol, clicks };
}

test('已发往机器人的消息在窗口最小化期间接住回复，恢复后只发一次', async (t) => {
  const { store, engine, status, chats, ingest, issue, action, clicks } = setup(t);
  const original = ingest(0, 'a1');
  const [grant] = issue();
  assert.equal(grant.id, original.id);
  status.state = 'degraded';
  status.detail = chats[0].detail = 'visible_minimized_reading';
  status.canSend = false;
  const pending = action(grant.uid, grant.id, '回答甲');
  ingest(1, 'b1');
  assert.deepEqual(issue(), [], 'Do not issue fresh grants during passive observation');
  await engine.tick();
  assert.deepEqual(clicks, []);
  assert.equal(store.job(1)?.state, 'pending');
  assert.equal(store.job(1)?.attempts, 0);
  status.state = 'ready';
  status.detail = chats[0].detail = 'visible_chat_ready';
  status.canSend = true;
  await engine.tick();
  assert.equal((await pending).retcode, 0);
  assert.equal((await action(grant.uid, grant.id, '回答甲')).retcode, 0);
  await engine.tick();
  assert.deepEqual(clicks, ['A/回答甲']);
  assert.equal(issue()[0].uid, 2);
});

test('暂时找不到甲的侧栏行时乙照常发送，甲的回调等核验后再发', async (t) => {
  const { engine, chats, ingest, issue, action, protocol, clicks } = setup(t);
  ingest(0, 'a1');
  ingest(1, 'b1');
  const [a, b] = issue();
  chats[0].detail = 'target_row_unconfirmed';
  protocol.quickReply(a, { reply: '来自回调' });
  const pending = action(b.uid, b.id, '正常回复');
  await engine.tick();
  assert.equal((await pending).retcode, 0);
  assert.deepEqual(clicks, ['B/正常回复']);
  chats[0].detail = 'visible_waiting_for_conversation';
  await engine.tick();
  await engine.tick();
  assert.deepEqual(clicks, ['B/正常回复', 'A/来自回调']);
});

test('临时等待不能越过已授权来源、已绑定账号和收信权限，撤销后不补发', async (t) => {
  const { store, engine, status, chats, ingest, issue, action, clicks } = setup(t);
  ingest(0, 'a1');
  const [a] = issue();
  chats[0].detail = 'visible_switch_retry';
  assert.equal((await action(a.uid, a.id + 123, '引用错误')).retcode, 1403);
  assert.equal((await action(2, a.id, '错误的人')).retcode, 1403);
  status.account = 'visible:another';
  assert.equal((await action(a.uid, a.id, '账号变化')).retcode, 1403);
  status.account = account;
  chats[0].bound = false;
  assert.equal((await action(a.uid, a.id, '未绑定')).retcode, 1403);
  chats[0].bound = true;
  chats[0].detail = 'visible_history_gap';
  assert.equal((await action(a.uid, a.id, '历史不连续')).retcode, 1403);
  chats[0].detail = 'visible_switch_retry';
  const pending = action(a.uid, a.id, '等待中');
  assert.equal(store.job(1)?.state, 'pending');
  chats[0].allowReplies = false;
  store.syncChats(account, chats);
  assert.equal((await pending).message, 'chat_permission_changed');
  chats[0].allowReplies = true;
  chats[0].detail = 'visible_chat_ready';
  store.syncChats(account, chats);
  await engine.tick();
  assert.deepEqual(clicks, []);
});

test('本机回复在已核验会话暂时等待时可排队，另一人先发送，恢复后原任务只执行一次', async (t) => {
  const { store, engine, chats, ingest, clicks } = setup(t);
  store.setPolicy({ ...defaults, enabled: false });
  const a = ingest(0, 'local-a');
  const b = ingest(1, 'local-b');
  const route = store.route(1)!;
  assert.equal(engine.manualAvailability(route), 'ready');
  chats[0].detail = 'visible_switch_retry';
  assert.equal(engine.manualAvailability(route), 'deferred');
  const waiting = store.manualReply(a.id, 1, '甲');
  const other = store.manualReply(b.id, 2, '乙');
  assert.throws(() => store.manualReply(a.id, 2, '甲'), /reply_source_mismatch/);
  assert.equal(store.manualReply(a.id, 1, '甲'), waiting);
  assert.throws(() => store.manualReply(a.id, 1, '另一条'), /reply_already_reserved/);
  await engine.tick();
  assert.deepEqual(clicks, ['B/乙']);
  assert.equal(store.job(other)?.state, 'sent');
  assert.equal(store.job(waiting)?.attempts, 0);
  assert.equal(store.job(waiting)?.state, 'pending');
  chats[0].detail = 'visible_chat_ready';
  await engine.tick();
  assert.equal(store.manualReply(a.id, 1, '甲'), waiting);
  await engine.tick();
  assert.deepEqual(clicks, ['B/乙', 'A/甲']);
});

test('本机延迟回复只适用于原账号、已授权且能自动切回的会话', (t) => {
  const { store, engine, chats, status, ingest } = setup(t);
  const source = ingest(0, 'wait-for-a');
  const route = store.route(1)!;
  const chat = chats[0];
  const allowed = () => engine.manualAvailability(route);
  for (const detail of [
    'target_row_changed',
    'visible_switch_retry',
    'target_row_ambiguous_or_missing',
    'target_row_missing',
    'visible_history_changed',
  ]) {
    chat.detail = detail;
    assert.equal(allowed(), 'deferred');
  }
  chat.followBackground = false;
  assert.equal(allowed(), 'blocked');
  chat.followBackground = true;
  for (const detail of [
    'visible_history_gap',
    'visible_history_ambiguous',
    'desktop_inactive',
    'target_row_ambiguous',
    'unknown',
  ]) {
    chat.detail = detail;
    assert.equal(allowed(), 'blocked');
  }
  chat.detail = 'visible_switch_retry';
  for (const key of ['bound', 'enabled', 'allowReplies'] as const) {
    chat[key] = false;
    assert.equal(allowed(), 'blocked');
    chat[key] = true;
  }
  status.account = 'visible:other';
  assert.equal(allowed(), 'blocked');
  status.account = account;
  assert.equal(engine.manualAvailability({ ...route, conversation: 'other' }), 'blocked');
  status.state = 'degraded';
  status.canSend = false;
  status.detail = chat.detail = 'visible_minimized_reading';
  assert.equal(allowed(), 'deferred');
  store.setPolicy({ ...defaults, block: [1] });
  assert.throws(() => store.manualReply(source.id, 1, '被拦截'), /reply_disabled_or_filtered/);
  store.setPolicy(defaults);
  const id = store.manualReply(source.id, 1, '等恢复');
  chat.enabled = false;
  store.syncChats(account, chats);
  assert.equal(store.job(id)?.reason, 'chat_permission_changed');
  assert.equal(store.job(id)?.state, 'failed');
});

test('收件箱与消息日志一致地标记暂缓，已处理来信不会重新开放回复', (t) => {
  const { store, engine, chats, ingest } = setup(t);
  store.setPolicy({ ...defaults, enabled: false });
  const a = ingest(0, 'shown-a');
  ingest(1, 'shown-b');
  chats[0].detail = 'visible_switch_retry';
  const inbox = () => engine.annotateReplies(store.inbox(0).items);
  const logs = () => engine.annotateReplies(store.logs({})).sort((x, y) => x.id - y.id);
  for (const rows of [inbox(), logs()]) {
    assert.deepEqual(
      rows.map((m) => [m.canReply, !!m.replyDeferred]),
      [
        [true, true],
        [true, false],
      ],
    );
  }
  const job = store.manualReply(a.id, 1, '排队一次');
  for (const rows of [inbox(), logs()]) {
    assert.equal(rows[0].canReply, false);
    assert.equal(rows[0].replyDeferred, true);
  }
  store.finish(job, { state: 'failed', reason: 'policy_changed' });
  const [done] = inbox();
  assert.ok(!done.canReply && !done.replyDeferred);
  const forbidden = ['later_outgoing', 'issued', 'unconfirmed', 'handled', 'test'];
  const special = engine.annotateReplies(forbidden.map((flow) => ({ uid: 1, flow, state: null })));
  assert.ok(special.every((r) => !r.canReply && !r.replyDeferred));
  store.setPolicy({ ...defaults, block: [2] });
  assert.equal(inbox()[1].canReply, false);
});
