import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { Engine } from '../../packages/core/engine.ts';
import { Store } from '../../packages/core/store.ts';
import { Gateway, Protocol } from '../../packages/onebot-v11/onebot.ts';
import { defaults, type Outcome } from '../../packages/shared/contracts.ts';
import { settleBeforeExit } from '../../apps/server/settle.ts';

async function until(what: string, condition: () => boolean) {
  const end = performance.now() + 5000;
  while (!condition()) {
    if (performance.now() >= end) throw Error('Timed out: ' + what);
    await delay(5);
  }
}

async function setup(t: test.TestContext) {
  const listener = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(listener, 'listening');
  const store = new Store(':memory:');
  store.setPolicy({ ...defaults, enabled: true });
  let finish!: (r: Outcome) => void;
  let clicks = 0;
  const engine = new Engine(store, {
    status: { state: 'ready', account: 'local', version: '1.0.0', detail: 'ready' },
    async execute() {
      clicks++;
      return new Promise((resolve) => finish = resolve);
    },
  });
  const gateway = new Gateway(new Protocol(store, () => true, (id) => engine.wait(id)), () => false);
  t.after(() => {
    gateway.stop();
    engine.stop();
    listener.close();
    store.close();
  });
  const next = once(listener, 'connection');
  gateway.start({
    mode: 'reverse', token: 'test', forwardPort: 6871,
    url: 'ws://127.0.0.1:' + (listener.address() as AddressInfo).port + '/ws',
  });
  const [socket] = await next as [WebSocket, unknown];
  const events: number[] = [];
  const results: { status: string; retcode: number; data: { message_id: number }; echo: string }[] = [];
  socket.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.post_type === 'message') events.push(msg.message_id);
    if (msg.echo) results.push(msg);
  });
  await until('connection', () => gateway.connected);
  const deliver = (contact: string, nativeId: string) => store.ingest({
    account: 'local', contact, conversation: 'thread-' + contact, nativeId,
    name: contact, text: '同文', time: 1800000000, kind: 'private_text', direction: 'in',
  });
  const first = deliver('A', 'a1');
  const second = deliver('A', 'a2');
  gateway.push();
  await until('first event', () => events.length > 0);
  assert.deepEqual(events, [first.id]);
  const action = JSON.stringify({ action: 'send_private_msg', echo: 'action', params: {
    user_id: store.message(first.id)!.uid, message: [{ type: 'text', data: { text: 'reply' } }],
  } });
  socket.send(action);
  await until('submitted action', () => !!store.job(1));
  const work = engine.tick();
  assert.equal(clicks, 1);
  return { socket, engine, gateway, store, work, events, results, first, second, deliver, action,
    clicks: () => clicks, complete: () => finish({ state: 'sent', nativeId: 'one' }) };
}

test('正常退出先写回原连接，不在退出期间发送新的事件', async (t) => {
  const s = await setup(t);
  const settling = settleBeforeExit(s.engine, s.gateway);
  s.deliver('B', 'b1');
  s.gateway.push();
  s.socket.send(s.action);
  s.complete();
  await s.work;
  assert.equal(await settling, true);
  assert.equal(s.gateway.settling, false);
  await until('result frame', () => s.results.length === 1);
  s.gateway.push();
  assert.equal(s.clicks(), 1);
  assert.deepEqual(s.events, [s.first.id]);
  assert.equal(s.results[0].status, 'ok');
  assert.equal(s.results[0].data.message_id, s.store.job(1)!.outgoing);
  assert.equal(s.store.botRecovery().queued, 0);
  s.gateway.stop();
  assert.deepEqual(s.store.claimEvents().map((e) => e.id), [s.second.id, s.second.id + 1]);
});

test('正常退出期间原连接断开，只保留断线人的保护期', async (t) => {
  const s = await setup(t);
  const settling = settleBeforeExit(s.engine, s.gateway);
  const other = s.deliver('B', 'b1');
  s.socket.terminate();
  await until('disconnect', () => !s.gateway.connected);
  s.complete();
  await s.work;
  assert.equal(await settling, true);
  assert.equal(s.store.job(1)?.state, 'sent');
  assert.deepEqual(s.results, []);
  assert.equal(s.store.botRecovery().contacts, 1);
  assert.equal(s.store.botRecovery().queued, 1);
  assert.deepEqual(s.store.claimEvents().map((e) => e.id), [other.id]);
});

test('超时关闭不会把迟到的成功响应交给原会话或清除保护记录', async (t) => {
  const s = await setup(t);
  assert.equal(await settleBeforeExit(s.engine, s.gateway, 20), false);
  s.gateway.stop();
  s.engine.stop();
  s.complete();
  await s.work;
  await delay(20);
  assert.deepEqual(s.results, []);
  assert.equal(s.store.job(1)?.state, 'working');
  assert.equal(s.clicks(), 1);
  assert.deepEqual(s.store.claimEvents(), []);
});

test('正向 OneBot 退出时拒绝迟到请求，清理未传完的请求体', async (t) => {
  const available = createServer().listen(0, '127.0.0.1');
  await once(available, 'listening');
  const port = (available.address() as AddressInfo).port;
  await new Promise<void>((resolve) => available.close(() => resolve()));
  const store = new Store(':memory:');
  const gateway = new Gateway(new Protocol(store, () => true, async () => 0), () => false);
  t.after(() => {
    gateway.stop();
    store.close();
  });
  gateway.start({ mode: 'forward', forwardPort: port, token: 'local-test', url: '' });
  await until('forward server', () => gateway.state.state === 'listening');
  async function begin() {
    const req = request({
      host: '127.0.0.1', port, method: 'POST', path: '/get_status',
      headers: { Authorization: 'Bearer local-test', Expect: '100-continue', 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    const ready = once(req, 'continue');
    const replied = new Promise<number | string | undefined>((resolve) => {
      req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code));
      req.on('response', (reply) => { reply.resume(); resolve(reply.statusCode); });
    });
    req.flushHeaders();
    await ready;
    req.write('{');
    return { req, replied };
  }
  const a = await begin();
  const b = await begin();
  gateway.beginShutdown();
  a.req.end('}');
  assert.equal(await a.replied, 503);
  gateway.stop();
  assert.equal(await b.replied, 'ECONNRESET');
});
