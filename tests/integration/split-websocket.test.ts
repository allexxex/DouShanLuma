import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Store } from '../../packages/core/store.ts';
import { Gateway, Protocol } from '../../packages/onebot-v11/onebot.ts';
import { defaults } from '../../packages/shared/contracts.ts';

test('正向分离 API 与 Event，单一事件消费者，echo 原样返回', async (t) => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((done) => server.close(() => done()));
  const store = new Store(':memory:');
  store.setPolicy({ ...defaults, enabled: true });
  const gateway = new Gateway(
    new Protocol(
      store,
      () => true,
      async (id) => id + 12,
    ),
    () => true,
  );
  t.after(() => {
    gateway.stop();
    store.close();
  });
  gateway.start({ mode: 'forward', forwardPort: port, token: 'abc', url: '' });
  await sleep(50);
  const url = 'ws://127.0.0.1:' + port;
  const api = new WebSocket(url + '/api/?access_token=abc'),
    event = new WebSocket(url + '/event', { headers: { Authorization: 'Token abc' } });
  const eventFrames: Array<Record<string, unknown>> = [],
    apiFrames: Array<Record<string, unknown>> = [];
  event.on('message', (m) => eventFrames.push(JSON.parse(String(m))));
  api.on('message', (m) => apiFrames.push(JSON.parse(String(m))));
  await Promise.all([once(api, 'open'), once(event, 'open')]);
  const other = new WebSocket(url + '/?access_token=abc');
  const [err] = await once(other, 'error');
  assert.match(err.message, /409/);
  store.ingest({
    account: 'bot',
    contact: 'a',
    conversation: 'thread-a',
    nativeId: 'native',
    name: 'A',
    direction: 'in',
    kind: 'private_text',
    text: 'hello',
    time: 10,
  });
  gateway.push();
  const echo = { id: 7 };
  api.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: 1, message: 'reply' }, echo }));
  for (let i = 0; i < 40 && apiFrames.length < 1; i++) await sleep(20);
  assert.equal(eventFrames.filter((m) => m.post_type === 'message').length, 1);
  assert.deepEqual(apiFrames, [{ status: 'ok', retcode: 0, data: { message_id: 13 }, echo }]);
  assert.ok(eventFrames.every((m) => !m.status || m.post_type === 'meta_event'));
  const duplicate = once(api, 'message');
  api.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: 1, message: 'reply' }, echo }));
  assert.deepEqual(JSON.parse(String((await duplicate)[0])),
    { status: 'ok', retcode: 0, data: { message_id: 13 }, echo });
  assert.equal(store.all('SELECT id FROM outbox').length, 1);

  // AstrBot resets its request sequence after a restart. Echo belongs to its API connection.
  const disconnected = once(api, 'close');
  api.terminate();
  await disconnected;
  const reconnected = new WebSocket(url + '/api/?access_token=abc');
  t.after(() => reconnected.terminate());
  await once(reconnected, 'open');
  store.ingest({
    account: 'bot', contact: 'a', conversation: 'thread-a', nativeId: 'native-2',
    name: 'A', direction: 'in', kind: 'private_text', text: 'second', time: 11,
  });
  gateway.push();
  const response = once(reconnected, 'message');
  reconnected.send(JSON.stringify({
    action: 'send_private_msg', params: { user_id: 1, message: 'second reply' }, echo,
  }));
  assert.deepEqual(JSON.parse(String((await response)[0])),
    { status: 'ok', retcode: 0, data: { message_id: 14 }, echo });
  assert.equal(store.all('SELECT id FROM outbox').length, 2);
  event.terminate();
});
