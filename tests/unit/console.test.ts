import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { Store } from '../../packages/core/store.ts';
import { Engine } from '../../packages/core/engine.ts';
import { Protocol, localInspector } from '../../packages/onebot-v11/onebot.ts';
import {
  defaults,
  agentStatus,
  chatCommand,
  type ChatStatus,
  type Incoming,
  type AgentStatus,
} from '../../packages/shared/contracts.ts';

const account = 'visible:local';
const profile = (contact: string, allowReplies = true): ChatStatus => ({
  contact,
  conversation: 'thread-' + contact,
  title: '用户' + contact,
  allowReplies,
  enabled: true,
  bound: true,
  followBackground: true,
  detail: allowReplies ? 'visible_chat_ready' : 'visible_receive_only',
});
const event = (contact: string, nativeId: string, text = '你好'): Incoming => ({
  account,
  contact,
  conversation: 'thread-' + contact,
  nativeId,
  text,
  name: '用户' + contact,
  kind: 'private_text',
  direction: 'in',
  time: 1800000000,
});
function create(t: test.TestContext, chats: ChatStatus[], enabled = false) {
  let time = 1800000000000;
  const store = new Store(':memory:', () => time);
  t.after(() => store.close());
  store.syncChats(account, chats);
  store.setPolicy({ ...defaults, enabled });
  const status: AgentStatus = {
    state: 'ready',
    detail: 'visible_multi_ready',
    account,
    version: '1.1.36.0',
    chats,
    revision: 'C'.repeat(64),
    canSend: true,
  };
  const sent: string[] = [];
  const engine = new Engine(store, {
    status,
    execute: async (job) => {
      sent.push(job.text);
      return { state: 'sent', nativeId: 'receipt-' + job.id };
    },
  });
  const delivery = engine.delivery.bind(engine);
  const protocol = new Protocol(
    store,
    () => engine.online,
    async (id) => {
      await engine.tick();
      return engine.wait(id, 1000);
    },
    () => true,
    delivery,
  );
  return { store, engine, status, delivery, protocol, sent, advance: (ms: number) => (time += ms) };
}

test('首次绑定即有通讯录 ID，无历史入站。状态更新不改变身份或抢占其他账号', (t) => {
  const a = profile('A');
  const { store } = create(t, [a, { ...profile('B'), bound: false }]);
  const uid = store.uid(a.contact, a.conversation);
  assert.ok(uid);
  assert.equal(store.contacts().length, 1);
  assert.deepEqual(store.logs(), []);
  store.syncChats(account, [{ ...a, title: '新名称' }]);
  assert.equal(store.contacts()[0].name, '新名称');
  store.syncChats('visible:other', [profile('D')]);
  store.syncChats(account, [{ ...a, conversation: 'wrong' }]);
  assert.equal(store.contacts().length, 1);
  assert.equal(store.uid(a.contact, a.conversation), uid);
  assert.equal(store.activity().filter((x) => x.event === 'chat_bound').length, 1);
});

test('混合会话按联系人独立授权，只收信可持续转发，历史断档等待恢复', async (t) => {
  const chats = [profile('A'), profile('B', false), { ...profile('C'), detail: 'visible_history_gap' }];
  const { store, protocol, delivery, sent } = create(t, chats, true);
  for (const c of chats) for (const id of ['1', '2']) store.ingest(event(c.contact, id));
  const claimed = store.claimEvents(16, delivery);
  assert.deepEqual(
    claimed.map((x) => x.uid),
    [1, 2, 2],
  );
  assert.deepEqual(store.claimEvents(16, delivery), []);
  assert.equal(
    (await protocol.respond({ action: 'send_private_msg', params: { user_id: 2, message: '错误目标' } }))
      .message,
    'chat_not_writable',
  );
  assert.equal(
    (
      await protocol.respond({
        action: 'send_msg',
        params: {
          user_id: 1,
          message: [
            { type: 'reply', data: { id: claimed[1].id } },
            { type: 'text', data: { text: '错误引用' } },
          ],
        },
      })
    ).message,
    'reply_source_mismatch',
  );
  const ok = await protocol.respond({
    action: 'send_msg',
    params: {
      message_type: 'private',
      user_id: 1,
      message: [
        { type: 'reply', data: { id: String(claimed[0].id) } },
        { type: 'text', data: { text: '正确引用' } },
      ],
    },
  });
  assert.equal(ok.retcode, 0);
  assert.deepEqual(sent, ['正确引用']);
  chats[2].detail = 'visible_waiting_for_conversation';
  const next = store.claimEvents(16, delivery);
  assert.deepEqual(
    next.map((x) => x.uid),
    [1, 3],
  );
  assert.equal(
    (
      await protocol.respond({
        action: 'send_private_msg',
        params: { user_id: 3, message: '[CQ:reply,id=' + next[1].id + ']收到' },
      })
    ).retcode,
    0,
  );
  assert.deepEqual(sent, ['正确引用', '收到']);
  assert.equal(store.logs({ state: 'relay_attempted' }).length, 2);
});

test('手动回复仅占用原入站一次，拒绝串号、重复提交不同内容及再次自动回复', async (t) => {
  const { store, engine, sent } = create(t, [profile('A'), profile('B')]);
  const { id } = store.ingest(event('A', 'in'));
  assert.throws(() => store.manualReply(id, 2, '错人'), /reply_source_mismatch/);
  const job = store.manualReply(id, 1, '手动文字');
  assert.equal(store.canRecover(1), false);
  assert.equal(store.canRecover(2), true);
  assert.equal(store.manualReply(id, 1, '手动文字'), job);
  assert.throws(() => store.manualReply(id, 1, '第二条'), /reply_already_reserved/);
  store.setPolicy({ ...defaults, perMinute: 2 });
  await engine.tick();
  await engine.tick();
  assert.deepEqual(sent, ['手动文字']);
  assert.equal(store.canRecover(1), true);
  assert.equal(store.logs()[0].origin, 'manual');
  assert.equal(store.logs()[0].state, 'sent');
  assert.equal(store.manualReply(id, 1, '手动文字'), job);
  assert.throws(() => store.manualReply(store.job(job)!.outgoing!, 1, '发给自己'), /reply_source_mismatch/);
  store.setPolicy({ ...defaults, enabled: true });
  assert.deepEqual(store.claimEvents(), []);
  assert.throws(() => store.reserve(1, '自动重复', null), /no_pending/);
  const second = store.ingest(event('B', 'in'));
  store.claimEvents();
  assert.throws(() => store.manualReply(second.id, 2, '抢先回复'), /reply_in_progress/);
  store.reserve(2, '自动', null);
  assert.throws(() => store.manualReply(second.id, 2, '再试'), /reply_already_reserved/);
});

test('手动回复与自动回复共享限速，暂停、撤销和黑名单取消未执行任务', async (t) => {
  const chats = [profile('A'), profile('B')];
  const { store, engine, advance, sent } = create(t, chats, true);
  store.setPolicy({ ...defaults, enabled: true, perMinute: 1 });
  store.ingest(event('A', 'one'));
  store.claimEvents();
  store.reserve(1, '自动', null);
  await engine.tick();
  const second = store.ingest(event('A', 'two'));
  const job = store.manualReply(second.id, 1, '手动');
  await engine.tick();
  assert.equal(store.job(job)?.reason, 'rate_limited');
  advance(61000);
  await engine.tick();
  assert.deepEqual(sent, ['自动', '手动']);
  const three = store.manualReply(store.ingest(event('A', '3')).id, 1, '撤销');
  const other = store.manualReply(store.ingest(event('B', '1')).id, 2, '被拒绝');
  store.syncChats(account, [profile('A', false)]);
  store.syncChats(account, chats);
  store.setPolicy({ ...defaults, enabled: true, block: [2] });
  assert.equal(store.job(three)?.reason, 'chat_permission_changed');
  assert.equal(store.job(other)?.state, 'failed');
  assert.throws(() => store.manualReply(store.ingest(event('B', '2')).id, 2, '拦截'), /reply_disabled/);
  store.ingest(event('A', '4'));
  store.ingest(event('A', '5'));
  store.claimEvents();
  store.syncChats(account, [{ ...chats[0], enabled: false }]);
  store.syncChats(account, chats);
  assert.deepEqual(store.claimEvents(), []);
  assert.equal(store.logs({ state: 'unconfirmed' }).length, 1);
  assert.equal(store.take(false), undefined);
});

test('按本地消息 ID 翻页，精确搜索通配字符和回复，运行日志不包含正文', async (t) => {
  const { store, engine } = create(t, [profile('A'), profile('B')]);
  for (let i = 0; i < 173; i++)
    store.ingest(event(i % 2 ? 'A' : 'B', String(i), i === 3 ? '专属_%' : '一般'));
  const first = store.logs({ limit: 15 });
  const second = store.logs({ limit: 15, before: first.at(-1)!.id });
  assert.equal(first.length, 15);
  assert.ok(first.at(-1)!.id > second[0].id);
  assert.equal(store.logs({ q: '_%' }).length, 1);
  assert.equal(store.logs({ q: "' OR 1=1 --" }).length, 0);
  store.manualReply(store.logs({ q: '_%' })[0].id, 1, 'OnlyThisReply');
  await engine.tick();
  assert.equal(store.logs({ q: 'onlythisreply', state: 'sent', uid: 1 }).length, 1);
  assert.equal(store.logs({ q: 'onlythisreply', uid: 2 }).length, 0);
  assert.doesNotMatch(JSON.stringify(store.activity()), /OnlyThisReply|专属/);
});

test('旧版数据库自动补充来源，进程重启不重发已回复或状态未知的消息', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsl-migrate-'));
  const path = join(dir, 'm.sqlite');
  let db = new Store(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.setPolicy({ ...defaults, enabled: true });
  const first = db.ingest(event('A', 'old'));
  db.claimEvents();
  const id = db.reserve(1, '一次', null);
  db.take(false);
  db.finish(id, { state: 'sent', nativeId: 'ok' });
  db.db.exec('ALTER TABLE outbox DROP COLUMN origin');
  db.db.exec('ALTER TABLE audit_logs DROP COLUMN reason');
  db.close();
  db = new Store(path);
  assert.equal(db.job(id)?.origin, 'onebot');
  assert.equal(db.activity()[0].reason, null);
  assert.equal(db.ingest(event('A', 'old')).id, first.id);
  assert.deepEqual(db.claimEvents(), []);
  const second = db.ingest(event('A', 'new'));
  const j = db.manualReply(second.id, 1, '手动一次');
  db.take(false);
  db.close();
  db = new Store(path);
  assert.equal(db.job(j)?.state, 'unknown');
  assert.equal(db.manualReply(second.id, 1, '手动一次'), j);
  assert.equal(db.take(false), undefined);
  assert.equal(db.take(true)?.id, j);
  assert.deepEqual(db.claimEvents(), []);
});

test('离线期间已有后续出站的入站只记录，后面仍有新来信时可以正常回复', (t) => {
  const { store } = create(t, [profile('A')], true);
  const old = store.ingest({ ...event('A', '1'), laterOutgoingVisible: true });
  const latest = store.ingest(event('A', '2'));
  assert.equal(store.message(old.id)?.flow, 'later_outgoing');
  assert.throws(() => store.manualReply(old.id, 1, '不应发送'), /reply_in_progress/);
  assert.deepEqual(
    store.claimEvents().map((r) => r.id),
    [latest.id],
  );
  assert.throws(() => store.reserve(1, '不应发送', null, old.id), /reply_source_mismatch/);
  assert.ok(store.reserve(1, '正常回复', null, latest.id));
});

test('仅收信时积压的消息不会在重启并允许回复后获得新授权', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsl-mode-'));
  const path = join(dir, 'mode.sqlite');
  let store = new Store(path);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.syncChats(account, [profile('A', false)]);
  store.setPolicy({ ...defaults, enabled: true });
  const old = store.ingest({ ...event('A', 'queued'), receiveOnly: true });
  assert.equal(store.message(old.id)?.flow, 'queued');
  store.close();
  store = new Store(path);
  store.syncChats(account, [profile('A')]);
  const late = store.ingest({ ...event('A', 'late-ack'), receiveOnly: true });
  store.syncChats(account, [{ ...profile('A'), enabled: false }]);
  const paused = store.ingest(event('A', 'paused'));
  for (const row of [old, late, paused]) assert.equal(store.message(row.id)?.flow, 'filtered');
  store.syncChats(account, [profile('A')]);
  const fresh = store.ingest(event('A', 'fresh'));
  assert.deepEqual(
    store.claimEvents().map((row) => row.id),
    [fresh.id],
  );
  assert.ok(store.reserve(1, '新来信', null, fresh.id));
});

test('本机诊断可查看本地记录且禁止写操作，外部查询遵循联系人权限与转发范围', async (t) => {
  const chats = [profile('A'), profile('B')];
  const { store, protocol, engine, delivery } = create(t, chats);
  const first = store.ingest(event('A', '1', '只存在本机'));
  const manual = store.manualReply(first.id, 1, '手动发送');
  await engine.tick();
  const receipt = store.job(manual)!.outgoing!;
  const lookup = (message_id: number) => ({ action: 'get_msg', params: { message_id } });
  const history = { action: 'get_friend_msg_history', params: { user_id: 1 } };
  const contacts = { action: 'get_friend_list' };
  assert.deepEqual((await protocol.respond(contacts)).data, []);
  assert.equal((await protocol.respond(lookup(first.id), localInspector)).retcode, 0);
  assert.equal(
    (await protocol.respond({ action: 'send_msg', params: { user_id: 1, message: '禁止' } }, localInspector))
      .retcode,
    1403,
  );
  store.setPolicy({ ...defaults, enabled: true, block: [2] });
  const delivered = store.ingest(event('A', '2', '已转发'));
  const hidden = store.ingest(event('B', '3', '黑名单'));
  assert.equal((await protocol.respond(lookup(delivered.id))).retcode, 1404);
  store.claimEvents(16, delivery);
  assert.equal((await protocol.respond(lookup(delivered.id))).retcode, 0);
  for (const id of [first.id, receipt, hidden.id])
    assert.equal((await protocol.respond(lookup(id), 'local-inspector')).retcode, 1404);
  assert.deepEqual((await protocol.respond(contacts)).data, [{ user_id: 1, nickname: '用户A', remark: '' }]);
  assert.equal(
    (await protocol.respond({ action: 'get_stranger_info', params: { user_id: 2 } })).retcode,
    1404,
  );
  const exposed = JSON.stringify(await protocol.respond(history));
  assert.match(exposed, /已转发/);
  assert.doesNotMatch(exposed, /只存在本机|手动发送/);
  assert.match(JSON.stringify(await protocol.respond(history, localInspector)), /手动发送/);
  chats[0].enabled = false;
  assert.equal((await protocol.respond(lookup(delivered.id))).retcode, 1404);
  assert.equal((await protocol.respond(history)).retcode, 1404);
  assert.deepEqual((await protocol.respond(contacts)).data, []);
});

test('管道消息兼容旧版，管理接口不允许浏览器选择内部会话指纹或注入标题', () => {
  const legacy = { account: null, version: '', state: 'client_closed', detail: 'starting' };
  assert.ok(agentStatus.safeParse(legacy).success);
  assert.ok(agentStatus.safeParse({ ...legacy, chats: null, revision: null }).success);
  const command = {
    operation: 'add',
    account: 'my-bot',
    contact: 'A',
    proof: 'a'.repeat(32),
    revision: 'new',
    followBackground: true,
    allowReplies: false,
  };
  assert.ok(chatCommand.safeParse(command).success);
  assert.equal(chatCommand.safeParse({ ...command, expectedConversation: 'bogus' }).success, false);
  assert.equal(chatCommand.safeParse({ ...command, title: 'bogus' }).success, false);
  assert.equal(chatCommand.safeParse({ ...command, contact: 'A\nB' }).success, false);
});
