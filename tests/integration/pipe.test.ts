import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createHmac, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentPipe } from '../../apps/server/pipe.ts';
import { Store } from '../../packages/core/store.ts';

test('管道隔离归属冲突，同一连接仍能持久化下一条入站', { timeout: 5000 }, async (t) => {
  const id = 'dsl-test-' + randomBytes(8).toString('hex');
  const pipe = process.platform === 'win32' ? id : join(tmpdir(), id + '.sock');
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + pipe : pipe;
  const secret = randomBytes(32).toString('hex'),
    nonce = randomBytes(32).toString('hex');
  const mac = (s: string) => createHmac('sha256', secret).update(s).digest('hex');
  const store = new Store(':memory:'),
    server = createServer(),
    agent = new AgentPipe(pipe, secret, (e) => store.ingest(e));
  server.listen(path);
  await once(server, 'listening');
  const connection = once(server, 'connection');
  agent.start();
  const [socket] = await connection;
  t.after(() => {
    agent.stop();
    socket.destroy();
    server.close();
    store.close();
  });
  const it = createInterface({ input: socket })[Symbol.asyncIterator]();
  const send = (v: unknown) => socket.write(JSON.stringify(v) + '\n');
  const read = async () => JSON.parse((await it.next()).value!);
  send({ type: 'hello', nonce });
  const auth = await read();
  assert.equal(auth.proof, mac('core|' + nonce + '|' + auth.challenge));
  send({ type: 'ready', proof: mac('agent|' + nonce + '|' + auth.challenge) });
  const first = {
    account: 'bot',
    contact: 'A',
    conversation: 'thread',
    nativeId: '1',
    name: '同名',
    text: '你好',
    time: 1,
    kind: 'private_text',
    direction: 'in',
  };
  for (const [contact, nativeId] of [
    ['A', '1'],
    ['B', '2'],
    ['A', '3'],
  ])
    send({ type: 'incoming', data: { ...first, contact, nativeId } });
  assert.equal((await read()).type, 'ack');
  const reject = await read();
  assert.equal(reject.type, 'reject');
  assert.equal(reject.reason, 'conversation_mismatch');
  assert.equal((await read()).nativeId, '3');
  assert.equal(store.logs().length, 2);
});
