import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { Gateway, Protocol } from '../../packages/onebot-v11/onebot.ts';
import { Store } from '../../packages/core/store.ts';
import { defaults, networkConfig, selfId } from '../../packages/shared/contracts.ts';
async function port() {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const p = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}
test('正向 WS 拒绝无 Token、接受认证，发送心跳、生命周期、事件及 Action 响应', async (t) => {
  const s = new Store(':memory:');
  s.setPolicy({ ...defaults, enabled: true });
  const p = await port(),
    g = new Gateway(
      new Protocol(
        s,
        () => true,
        async () => 1,
      ),
      () => true,
    );
  t.after(() => {
    g.stop();
    s.close();
  });
  g.start({ mode: 'forward', forwardPort: p, token: 'test-key', url: '' });
  await delay(80);
  const bad = new WebSocket('ws://127.0.0.1:' + p + '/ws');
  const [err] = await once(bad, 'error');
  assert.match(err.message, /401/);
  const ws = new WebSocket('ws://127.0.0.1:' + p + '/ws', { headers: { Authorization: 'Bearer test-key' } });
  t.after(() => ws.terminate());
  const frames: Record<string, unknown>[] = [];
  ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
  await once(ws, 'open');
  s.ingest({
    account: 'own',
    contact: 'A',
    conversation: 'c',
    nativeId: 'r',
    name: 'A',
    text: '你好',
    kind: 'private_text',
    direction: 'in',
    time: 123,
  });
  g.push();
  ws.send(JSON.stringify({ action: 'get_login_info', echo: 'x' }));
  for (let i = 0; i < 40 && frames.length < 4; i++) await delay(25);
  assert.ok(frames.some((f) => f.meta_event_type === 'lifecycle'));
  assert.ok(frames.some((f) => f.meta_event_type === 'heartbeat'));
  assert.ok(frames.some((f) => f.post_type === 'message' && f.self_id === selfId));
  assert.ok(frames.some((f) => f.echo === 'x' && f.status === 'ok'));
});
test('反向 WS 带身份与 Token，断线重连不重复推送旧事件', async (t) => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const s = new Store(':memory:');
  s.setPolicy({ ...defaults, enabled: true });
  const g = new Gateway(
    new Protocol(
      s,
      () => true,
      async () => 1,
    ),
    () => true,
  );
  t.after(() => {
    g.stop();
    wss.close();
    s.close();
  });
  const next = once(wss, 'connection');
  g.start({
    mode: 'reverse',
    forwardPort: 6700,
    url: 'ws://127.0.0.1:' + (wss.address() as AddressInfo).port + '/ws',
    token: 'test-key',
  });
  const [first, req] = await next;
  assert.equal(req.headers['x-client-role'], 'Universal');
  assert.equal(req.headers.authorization, 'Bearer test-key');
  await delay(70);
  s.ingest({
    account: 'a',
    contact: 'a1',
    conversation: 'c',
    nativeId: '1',
    text: 'X',
    time: 123,
    name: 'A',
    direction: 'in',
    kind: 'private_text',
  });
  g.push();
  const next2 = once(wss, 'connection');
  first.terminate();
  await next2;
  await delay(50);
  assert.equal(s.message(1)?.flow, 'unconfirmed');
  assert.deepEqual(s.claimEvents(), []);
});
test('远端明文连接和 URL 内嵌凭据被拒绝', () => {
  const base = { mode: 'reverse', forwardPort: 6700, token: 'x' };
  for (const url of ['ws://remote/ws', 'wss://u:p@remote/ws', 'wss://remote/ws?token=x'])
    assert.equal(networkConfig.safeParse({ ...base, url }).success, false);
});

test('WebSocket 中断后只暂停对应联系人，旧动作结果不会送入重连的新连接', { timeout: 10_000 }, async (t) => {
  let now = 1800000000000;
  const db = new Store(':memory:', () => now);
  db.setPolicy({ ...defaults, enabled: true });
  let release!: (value: number) => void;
  const deferred = new Promise<number>((resolve) => { release = resolve; });
  const g = new Gateway(
    new Protocol(db, () => true, (id) => id === 1 ? deferred : Promise.resolve(id + 50)),
    () => true,
  );
  const p = await port();
  const peers: WebSocket[] = [];
  t.after(() => {
    release(50);
    for (const peer of peers) peer.terminate();
    g.stop();
    db.close();
  });
  const waitFor = async (predicate: () => boolean) => {
    for (let i = 0; i < 240; i++) {
      if (predicate()) return;
      await delay(10);
    }
    assert.fail('Missing expected WebSocket state');
  };
  g.start({ mode: 'forward', forwardPort: p, token: 'fixture-key', url: '' });
  await waitFor(() => g.state.state === 'listening');
  const connect = async () => {
    const ws = new WebSocket('ws://127.0.0.1:' + p + '/ws', { headers: { Authorization: 'Bearer fixture-key' } });
    peers.push(ws);
    const frames: { message_id?: number; echo?: string; status?: string; post_type: string }[] = [];
    ws.on('message', (frame) => frames.push(JSON.parse(frame.toString())));
    await once(ws, 'open');
    const send = (uid: number, echo: string) => ws.send(JSON.stringify({
      action: 'send_private_msg', params: { user_id: uid, message: 'answer-' + echo }, echo,
    }));
    return { ws, send, frames };
  };
  const receive = (contact: string, nativeId: string) => db.ingest({
    contact, nativeId, account: 'desktop', conversation: 'chat-' + contact, name: contact, text: 'crossing',
    time: 100, direction: 'in', kind: 'private_text',
  }).id;
  const first = await connect();
  const a1 = receive('A', '1');
  const a2 = receive('A', '2');
  g.push();
  await waitFor(() => first.frames.some((f) => f.message_id === a1));
  first.send(1, 'old');
  await waitFor(() => db.job(1)?.source === a1);
  first.ws.terminate();
  await waitFor(() => !g.state.api && !g.connected);

  const next = await connect();
  const b1 = receive('B', '1');
  g.push();
  await waitFor(() => next.frames.some((f) => f.message_id === b1));
  assert.equal(db.message(a2)?.flow, 'queued');
  next.send(2, 'other');
  await waitFor(() => next.frames.some((f) => f.echo === 'other' && f.status === 'ok'));
  release(50);
  now += 180_001;
  g.push();
  next.send(1, 'late');
  await waitFor(() => next.frames.some((f) => f.echo === 'late' && f.status === 'failed'));
  assert.equal(db.message(a2)?.flow, 'queued');
  now += 10_000;
  g.push();
  await waitFor(() => next.frames.some((f) => f.message_id === a2));
  next.send(1, 'new');
  await waitFor(() => next.frames.some((f) => f.echo === 'new' && f.status === 'ok'));
  const a3 = receive('A', '3');
  g.push();
  await waitFor(() => next.frames.some((f) => f.message_id === a3));
  assert.deepEqual(next.frames.filter((f) => f.post_type === 'message').map((f) => f.message_id), [b1, a2, a3]);
  assert.ok(!next.frames.some((f) => f.echo === 'old'));
  assert.equal(db.job(3)?.source, a2);
});
