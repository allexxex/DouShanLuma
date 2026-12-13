import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../packages/core/store.ts';
import { Protocol, textOnly } from '../../packages/onebot-v11/onebot.ts';
import { defaults, singleLine } from '../../packages/shared/contracts.ts';

const segment = (text: string) => ({ type: 'text', data: { text } });

test('手动回复和机器人共用 Windows 字数边界，同时保留手动回复的单行限制', () => {
  const full = '🙂'.repeat(2048);
  assert.equal(singleLine.parse(full), full);
  for (const invalid of [full + '字', '\ud83d', '开头\udc01'])
    assert.throws(() => textOnly(invalid, true));
  for (const invalid of [full + '字', '\ud83d', '一\n二', '一\t二', '一\u2028二', '一\u2029二'])
    assert.equal(singleLine.safeParse(invalid).success, false);
});

function granted(t: test.TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.setPolicy({ ...defaults, enabled: true });
  for (const contact of ['A', 'B']) {
    store.ingest({
      account: 'test',
      contact,
      conversation: 'chat-' + contact,
      nativeId: 'in-' + contact,
      name: contact,
      text: '同一条问题',
      time: Math.floor(Date.now() / 1000),
      kind: 'private_text',
      direction: 'in',
    });
  }
  const [a, b] = store.claimEvents();
  const protocol = new Protocol(
    store,
    () => true,
    async (id) => id,
  );
  return { store, protocol, a, b };
}

test('OneBot 多段文字只折叠换行和制表符，普通单行与 CQ 解码保持原样', () => {
  const original = '  开头  中间　🙂  ';
  assert.equal(textOnly(original, false), original);
  assert.equal(textOnly('一\r\n二\r三\n\n四\t五\u2028六\u2029七', false), '一 二 三 四 五 六 七');
  assert.equal(textOnly([segment('第一段\r'), segment('\n\t第二'), segment('段')], false), '第一段 第二段');
  assert.equal(textOnly('&#91;第一行&#93;\n&amp;', false), '[第一行] &');
  assert.equal(textOnly('[CQ:image,file=x]\n正文', true), '[CQ:image,file=x] 正文');
  assert.equal(textOnly([segment('&amp;\n段落')], false), '&amp; 段落');
  assert.equal(textOnly('🙂'.repeat(2047) + '\n末', false).length, 4096);
  assert.throws(() => textOnly('🙂'.repeat(2047) + '\r\n末', false));
});

test('OneBot HTTP 与 WebSocket 来自不同会话的多行回复分别排队一次，重试沿用任务', async (t) => {
  const { store, protocol, a, b } = granted(t);
  const ws = {
    action: 'send_private_msg',
    params: {
      user_id: b.uid,
      message: [{ type: 'reply', data: { id: String(b.id) } }, segment('乙一\n'), segment('乙二')],
    },
    echo: 'b',
  };
  const jobs: number[] = [];
  const send = () => protocol.respond(ws, 'socket', (id) => jobs.push(id));
  assert.equal((await send()).retcode, 0);
  assert.equal((await send()).retcode, 0);
  assert.deepEqual(jobs, [1, 1]);
  const http = {
    action: 'send_msg',
    params: { user_id: a.uid, message: '[CQ:reply,id=' + a.id + ']甲一\r\n甲二' },
  };
  assert.equal((await protocol.respond(http)).retcode, 0);
  assert.equal((await protocol.respond(http)).retcode, 1403);
  assert.equal(store.job(1)?.source, b.id);
  assert.equal(store.job(1)?.text, '乙一 乙二');
  assert.equal(store.job(2)?.source, a.id);
  assert.equal(store.job(2)?.text, '甲一 甲二');
  assert.equal(store.job(3), undefined);
});

test('OneBot 拒绝控制字符、非文字、纯空白和超长回复时不占用任务或回复机会', async (t) => {
  const { store, protocol, a, b } = granted(t);
  const invalid = [
    '甲\n乙\u0000',
    '甲\u000b乙',
    '文字\u001b',
    '\u007f文字',
    '甲\u0085乙',
    '  \t\r\n　',
    [segment('\r'), segment('\n  ')],
    '甲\n[CQ:image,file=x]',
    [segment('文字\n'), { type: 'image', data: {} }],
    [segment('甲'.repeat(4096)), segment('乙')],
    '🙂'.repeat(2048) + '末',
  ];
  for (const message of invalid) {
    const rejected = await protocol.respond({
      action: 'send_private_msg',
      params: { user_id: a.uid, message },
      echo: 'same',
    });
    assert.equal(rejected.retcode, 1400);
    assert.throws(() => protocol.quickReply(b, { reply: message }));
  }
  assert.equal(store.job(1), undefined);
  assert.equal(store.message(a.id)?.flow, 'issued');
  assert.equal(store.message(b.id)?.flow, 'issued');
  protocol.quickReply(b, { reply: [segment('乙\t'), segment('回复')] });
  assert.throws(() => protocol.quickReply(b, { reply: '重复' }), /no_pending/);
  const ok = await protocol.respond({
    action: 'send_private_msg',
    params: { user_id: a.uid, message: '甲\n回复' },
    echo: 'same',
  });
  assert.equal(ok.retcode, 0);
  assert.equal(store.job(1)?.text, '乙 回复');
  assert.equal(store.job(2)?.text, '甲 回复');
  assert.equal(store.job(3), undefined);
});

test('HTTP 上报的快速回复被拒绝后，原消息还能手动回复一次', (t) => {
  const { store, protocol, a } = granted(t);
  assert.throws(() => protocol.quickReply(a, { reply: '甲\n乙\u0000' }));
  store.finishReport(a.id, true);
  assert.equal(store.message(a.id)?.flow, 'reported');
  const job = store.manualReply(a.id, a.uid, '有效回复');
  assert.equal(store.manualReply(a.id, a.uid, '有效回复'), job);
  assert.equal(store.job(job)?.source, a.id);
  assert.equal(store.job(job + 1), undefined);
});
