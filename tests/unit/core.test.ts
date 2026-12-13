import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../../packages/core/store.ts';
import { defaults, type Incoming } from '../../packages/shared/contracts.ts';
import { Protocol, textOnly } from '../../packages/onebot-v11/onebot.ts';
const e = (contact = 'A', nativeId = 'one', text = '你好'): Incoming => ({
  contact,
  conversation: 'thread-' + contact,
  nativeId,
  text,
  account: 'own',
  name: '同名',
  time: 1800000000,
  kind: 'private_text',
  direction: 'in',
});
function make(t: test.TestContext, now?: () => number) {
  const s = new Store(':memory:', now);
  t.after(() => s.close());
  s.setPolicy({ ...defaults, enabled: true });
  return s;
}
test('空闲轮询不获取写锁，来信、超时、发送与回执都能唤醒队列', (t) => {
  let now = 1800000000000;
  const s = make(t, () => now);
  const writer = t.mock.method(s, 'transaction');
  const idle = () => {
    const before = writer.mock.callCount();
    for (let n = 0; n < 100; n++) {
      assert.deepEqual(s.claimEvents(), []);
      assert.equal(s.take(true), undefined);
      assert.equal(s.take(false), undefined);
    }
    assert.equal(writer.mock.callCount(), before);
  };
  idle();
  const first = s.ingest(e());
  assert.equal(s.claimEvents()[0].id, first.id);
  idle();
  now += 120001;
  assert.deepEqual(s.claimEvents(), []);
  assert.equal(s.message(first.id)?.flow, 'expired');
  const second = s.ingest(e('B', 'two'));
  const [issued] = s.claimEvents();
  assert.equal(issued.id, second.id);
  const id = s.reserve(issued.uid, 'receipt', null);
  assert.equal(s.take(false)?.id, id);
  s.finish(id, { state: 'unknown', reason: 'receipt_missing' });
  now += 16000;
  assert.equal(s.take(true)?.id, id);
  s.finish(id, { state: 'sent', nativeId: 'confirmed' });
  idle();
});

test('默认关闭，启用不会补发已过滤的历史', (t) => {
  const s = new Store(':memory:');
  t.after(() => s.close());
  assert.equal(s.policy.enabled, false);
  s.ingest(e());
  s.setPolicy({ ...defaults, enabled: true });
  assert.deepEqual(s.claimEvents(), []);
});
test('同名联系人、相同正文、重复观察按稳定身份去重', (t) => {
  const s = make(t);
  assert.ok(s.ingest(e()).inserted);
  assert.equal(s.ingest(e()).inserted, false);
  s.ingest(e('A', 'two'));
  s.ingest(e('B'));
  const a = s.claimEvents();
  assert.equal(a.length, 2);
  assert.notEqual(a[0].uid, a[1].uid);
  assert.deepEqual(s.claimEvents(), []);
  s.reserve(a[0].uid, 'R', null);
  assert.equal(s.claimEvents().length, 1);
});
test('拒绝群聊、自身消息、账号变更和会话重绑定', (t) => {
  const s = make(t);
  s.ingest(e());
  for (const change of [
    { kind: 'group' },
    { direction: 'out' },
    { account: 'other' },
    { conversation: 'thread-B' },
    { contact: 'B' },
  ])
    assert.throws(() => s.ingest({ ...e(), ...change } as Incoming));
  assert.equal(s.contacts().length, 1);
});
test('黑名单优先，策略变化撤销尚未发送的回复', (t) => {
  const s = make(t);
  s.ingest(e());
  const [m] = s.claimEvents();
  const j = s.reserve(m.uid, 'R', null);
  s.setPolicy({ ...defaults, enabled: true, allow: [m.uid], block: [m.uid] });
  assert.equal(s.job(j)?.state, 'failed');
  assert.equal(s.take(false), undefined);
});
test('相同 echo 只建一个任务，陌生目标及 echo 冲突被拒绝', (t) => {
  const s = make(t);
  s.ingest(e());
  const [m] = s.claimEvents();
  const j = s.reserve(m.uid, 'R', 'abc');
  assert.equal(s.reserve(m.uid, 'R', 'abc'), j);
  assert.throws(() => s.reserve(m.uid, 'different', 'abc'));
  assert.throws(() => s.reserve(42, 'R', null));
  assert.throws(() => s.reserve(m.uid, 'R', 'other'));
});
test('账号与消息映射跨重启，执行中断进入待核实，同会话后续发送等待', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsl-db-'));
  const path = join(dir, 'm.sqlite');
  let s = new Store(path);
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  s.setPolicy({ ...defaults, enabled: true });
  s.ingest(e());
  const [m] = s.claimEvents();
  const j = s.reserve(m.uid, 'R', 'echo');
  s.take(false);
  s.close();
  s = new Store(path);
  assert.equal(s.contacts()[0].id, m.uid);
  assert.equal(s.job(j)?.state, 'unknown');
  s.ingest(e('A', 'two'));
  s.claimEvents();
  s.reserve(m.uid, 'R2', 'two');
  assert.equal(s.take(false), undefined);
  assert.equal(s.take(true)?.id, j);
  s.finish(j, { state: 'sent', nativeId: 'receipt' });
  assert.ok(s.take(false));
  assert.equal(s.message(s.job(j)!.outgoing!)!.direction, 'out');
});
test('限速仅影响对应联系人，调用前失败按退避重试', (t) => {
  let time = 1800000000000;
  const s = make(t, () => time);
  s.setPolicy({ ...defaults, enabled: true, perMinute: 1 });
  s.ingest(e());
  const [a] = s.claimEvents();
  const j = s.reserve(a.uid, 'R', null);
  s.take(false);
  s.finish(j, { state: 'retry', reason: 'selection_unconfirmed' });
  assert.equal(s.activity()[0].reason, 'selection_unconfirmed');
  assert.equal(s.take(false), undefined);
  time += 1001;
  assert.equal(s.take(false)?.id, j);
  s.finish(j, { state: 'sent', nativeId: 'one' });
  s.ingest(e('A', 'two'));
  s.ingest(e('B'));
  for (const m of s.claimEvents()) s.reserve(m.uid, 'X', null);
  assert.equal(s.take(false)?.contact, 'B');
  time += 61000;
  assert.equal(s.take(false)?.contact, 'A');
});
test('运行记录保留每次重试原因，最后一次按实际终态记录且拒绝混入正文', (t) => {
  let time = 1800000000000;
  const s = make(t, () => time);
  s.ingest(e());
  const [a] = s.claimEvents();
  const id = s.reserve(a.uid, '私密测试', null);
  for (let attempt = 1; attempt <= 6; attempt++) {
    assert.equal(s.take(false)?.id, id);
    s.finish(id, { state: 'retry', reason: attempt === 1 ? '控件异常 私密测试' : 'uia_recheck_unavailable' });
    time += 61000;
  }
  assert.equal(s.job(id)?.state, 'failed');
  assert.equal(s.activity()[0].event, 'send_failed');
  assert.equal(s.activity()[0].reason, 'uia_recheck_unavailable');
  assert.equal(s.activity().filter((x) => x.event === 'send_retry').length, 5);
  assert.doesNotMatch(JSON.stringify(s.activity()), /私密测试/);
  assert.equal(s.take(false), undefined);
});
test('OneBot 只接受文字，CQ 实体正确解码，文字段中的符号按原样发送', () => {
  assert.equal(textOnly('a&#91;b&amp;c&#93;', false), 'a[b&c]');
  assert.equal(textOnly('[CQ:image,file=x]', true), '[CQ:image,file=x]');
  assert.throws(() => textOnly('[CQ:image,file=x]', false));
  assert.throws(() => textOnly([{ type: 'image', data: {} }], false));
  assert.equal(textOnly([{ type: 'text', data: { text: '&amp;' } }], false), '&amp;');
});
test('只收信的 Agent 能查询入站，回复动作不占用发送任务', async (t) => {
  const store = make(t);
  const first = store.ingest(e('A', 'one'));
  const second = store.ingest(e('A', 'two'));
  const relayed = store.claimEvents(16, false);
  assert.deepEqual(
    relayed.map((message) => message.id),
    [first.id, second.id],
  );
  assert.equal(store.claimEvents(16, false).length, 0);
  const [message] = relayed;
  const protocol = new Protocol(
    store,
    () => true,
    async () => -1,
    () => false,
  );
  const response = await protocol.respond({
    action: 'send_private_msg',
    params: { user_id: message.uid, message: 'R' },
  });
  assert.equal(response.message, 'adapter_receive_only');
  assert.equal(store.take(false), undefined);
  assert.equal(
    (
      await protocol.respond({
        action: 'get_msg',
        params: { message_id: message.id },
      })
    ).retcode,
    0,
  );
});
test('未确认发送无成功响应，查询和未知 Action 回显 echo', async (t) => {
  const s = make(t);
  s.ingest(e());
  const [a] = s.claimEvents();
  const p = new Protocol(
    s,
    () => true,
    async () => {
      throw Error();
    },
  );
  assert.equal(
    (await p.respond({ action: 'send_private_msg', params: { user_id: a.uid, message: 'R' } })).status,
    'failed',
  );
  const ret = await p.respond({ action: 'get_msg', params: { message_id: a.id }, echo: 0 });
  assert.equal(ret.echo, 0);
  assert.equal(ret.retcode, 0);
  assert.equal((await p.respond({ action: 'unknown', echo: false })).retcode, 1404);
});
