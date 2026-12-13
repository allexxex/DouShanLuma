import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { Store } from '../../packages/core/store.ts';
import { defaults, selfId } from '../../packages/shared/contracts.ts';
import { Gateway, Protocol } from '../../packages/onebot-v11/onebot.ts';

async function waitFor(fn: () => boolean) {
  for (let i = 0; i < 80 && !fn(); i++) await sleep(25);
  assert.ok(fn());
}
async function setup(t: test.TestContext) {
  const available = createServer();
  available.listen(0, '127.0.0.1');
  await once(available, 'listening');
  const port = (available.address() as AddressInfo).port;
  await new Promise<void>((r) => available.close(() => r()));
  const s = new Store(':memory:');
  s.setPolicy({ ...defaults, enabled: true });
  const g = new Gateway(
    new Protocol(
      s,
      () => true,
      async (id) => {
        assert.equal(s.take(false)?.id, id);
        s.finish(id, { state: 'sent', nativeId: 'sent-' + id });
        return s.job(id)!.outgoing!;
      },
    ),
    () => false,
  );
  const token = 'local-http-test';
  g.start({ mode: 'forward', forwardPort: port, url: '', token });
  t.after(() => {
    g.stop();
    s.close();
  });
  await waitFor(() => g.state.state === 'listening');
  const address = '127.0.0.1:' + port;
  const root = 'http://' + address + '/';
  const headers = { Authorization: 'Bearer ' + token };
  const get = (action: string) => fetch(root + action, { headers });
  const post = (action: string, body: string, type = 'application/json') =>
    fetch(root + action, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': type },
      body,
    });
  const add = (id: string, text = '你好') =>
    s.ingest({
      account: 'bot',
      contact: 'A',
      conversation: 'A1',
      name: '甲',
      kind: 'private_text',
      direction: 'in',
      time: 123,
      nativeId: id,
      text,
    });
  return { root, address, token, headers, s, g, add, get, post };
}

test('已认证的 HTTP 查询不能读取仅保存在本机的消息，也不能越过名单规则', async (t) => {
  const { s, add, get } = await setup(t);
  s.setPolicy({ ...defaults });
  const hidden = add('private', '不可外传');
  s.setPolicy({ ...defaults, enabled: true });
  const shared = add('delivered', '可查询');
  s.claimEvents();
  const lookup = async (id: number) =>
    (await get('get_msg?message_id=' + id + '&connectionId=local-inspector')).json();
  assert.equal((await lookup(hidden.id)).retcode, 1404);
  assert.equal((await lookup(shared.id)).retcode, 0);
  const history = await (await get('get_friend_msg_history?user_id=1')).json();
  assert.deepEqual(
    history.data.messages.map((m: { message_id: number }) => m.message_id),
    [shared.id],
  );
  s.setPolicy({ ...defaults, enabled: true, block: [1] });
  assert.deepEqual((await (await get('get_friend_list')).json()).data, []);
  assert.equal((await lookup(shared.id)).retcode, 1404);
  assert.equal((await (await get('get_friend_msg_history?user_id=1')).json()).retcode, 1404);
});

test('OneBot 正向 HTTP 验证令牌、方法、正文类型与大小，只有接口本身可访问', async (t) => {
  const { root, headers, get, post, token } = await setup(t);
  assert.equal((await fetch(root + 'get_status')).status, 401);
  assert.equal((await fetch(root + 'get_status?access_token=wrong')).status, 403);
  assert.equal(
    (await fetch(root + 'get_status?access_token=' + token, { headers: { Authorization: 'Token wrong' } }))
      .status,
    403,
  );
  assert.equal((await fetch(root + 'get_status?access_token=' + token)).status, 200);
  assert.equal(
    (await fetch(root + 'get_status', { headers: { Authorization: 'Token ' + token } })).status,
    200,
  );
  assert.equal((await fetch(root + 'get_status', { method: 'DELETE', headers })).status, 405);
  assert.equal((await post('get_status', '{}', 'text/plain')).status, 406);
  assert.equal((await post('get_status', '{')).status, 400);
  assert.equal((await post('get_status', '[]')).status, 400);
  assert.equal((await post('get_status', 'x'.repeat(65537))).status, 413);
  assert.equal((await get('unknown')).status, 404);
  assert.equal((await get('api/settings')).status, 404);
  const status = await get('get_status/');
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await status.json()).data, { online: true, good: true });
  assert.equal((await (await get('get_version_info')).json()).data.protocol_version, 'v11');
  for (const action of ['can_send_image', 'can_send_record'])
    assert.equal((await (await get(action)).json()).data.yes, false);
});

test('一个端口同时接受 WS 事件与 HTTP 动作，引用只能指向对应入站，历史按本地游标分页', async (t) => {
  const { g, s, address, headers, add, get, post } = await setup(t);
  const ws = new WebSocket('ws://' + address + '/event', { headers });
  t.after(() => ws.terminate());
  const ids: number[] = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.post_type === 'message') ids.push(msg.message_id);
  });
  await once(ws, 'open');
  assert.ok(g.state.events);
  assert.equal(g.state.api, false);
  const first = add('1', '你好[测试]');
  const second = add('2', '哈喽');
  g.push();
  await waitFor(() => ids.length === 1);
  assert.equal(ids[0], first.id);
  const send = async (body: unknown) => (await post('send_msg', JSON.stringify(body))).json();
  assert.equal((await send({ message_type: 'group', group_id: 3, user_id: 1, message: 'x' })).retcode, 1400);
  assert.equal((await send({ user_id: 1, message: [{ type: 'image', data: {} }] })).retcode, 1400);
  assert.equal((await send({ user_id: 1, message: '[CQ:reply,id=' + second.id + ']错' })).retcode, 1403);
  const out = await send({
    message_type: 'private',
    user_id: 1,
    message: '[CQ:reply,id=' + first.id + ']确认',
  });
  assert.equal(out.retcode, 0);
  assert.equal((await send({ user_id: 1, message: '再回' })).retcode, 1403);
  g.push();
  await waitFor(() => ids.length === 2);
  assert.equal(ids[1], second.id);
  const form = new URLSearchParams({ user_id: '1', message: '[CQ:face,id=1]', auto_escape: 'true' });
  const response = await post(
    'send_private_msg',
    form.toString(),
    'application/x-www-form-urlencoded; charset=utf-8',
  );
  const result = await response.json();
  assert.equal(result.retcode, 0);
  assert.equal(s.logs()[0].reply, '[CQ:face,id=1]');
  assert.equal((await (await get('get_friend_list')).json()).data[0].nickname, '甲');
  assert.equal((await (await get('get_stranger_info?user_id=1')).json()).data.user_id, 1);
  assert.equal((await (await get('get_stranger_info?user_id=91')).json()).retcode, 1404);
  const msg = (await (await get('get_msg?message_id=' + out.data.message_id)).json()).data;
  assert.equal(msg.sender.user_id, selfId);
  assert.equal(msg.message[0].data.text, '确认');
  const history = async (q: string) => (await get('get_friend_msg_history?user_id=1&' + q)).json();
  const page1 = (await history('count=2')).data.messages;
  assert.deepEqual(
    page1.map((m: { message_id: number }) => m.message_id),
    [out.data.message_id, result.data.message_id],
  );
  const page2 = (await history('count=2&message_seq=' + page1[0].message_seq)).data.messages;
  assert.deepEqual(
    page2.map((m: { message_id: number }) => m.message_id),
    [first.id, second.id],
  );
  assert.equal((await history('count=101')).retcode, 1400);
  assert.equal(s.counts()?.failed, 0);
});

test('反向连接将对端 401 归类为认证错误，状态不包含令牌', async (t) => {
  const listener = httpServer((_, res) => {
    res.writeHead(401);
    res.end();
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const s = new Store(':memory:');
  const gateway = new Gateway(
    new Protocol(
      s,
      () => true,
      async () => 1,
    ),
    () => false,
  );
  t.after(() => {
    gateway.stop();
    s.close();
    listener.close();
  });
  const url = 'ws://127.0.0.1:' + (listener.address() as AddressInfo).port + '/ws';
  gateway.start({ mode: 'reverse', url, token: 'local-auth-sentinel', forwardPort: 6700 });
  await waitFor(() => gateway.state.detail === 'authentication_failed');
  assert.equal(gateway.state.events, false);
  assert.doesNotMatch(JSON.stringify(gateway.state), /local-auth-sentinel/);
});
