// The integration suite checks the same branches by raising the socket's
// timeout event. Set DSL_REAL_PIPE_CLOCK=1 to reproduce the timing on a real
// private pipe without any clock or timeout overrides.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentPipe } from '../../apps/server/pipe.ts';

const real = process.env.DSL_REAL_PIPE_CLOCK === '1';
const job = { id: 7, account: 'bot', contact: 'A', conversation: 'a', sourceNativeId: '1', text: '已收到' };
const status = { account: 'bot', state: 'ready', detail: '', version: 'test', canSend: true };

async function withPipe(fn: (p: {
  agent: AgentPipe;
  write: (o: unknown) => void;
  next: () => Promise<{ type: string; request: string; proof: string; challenge: string }>;
  closed: Promise<unknown>;
  connected: () => boolean;
}) => Promise<void>) {
  const id = 'dsl-quiet-' + randomBytes(16).toString('hex');
  const pipe = process.platform === 'win32' ? id : join(tmpdir(), id + '.sock');
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + pipe : pipe;
  const secret = randomBytes(32).toString('hex');
  const nonce = randomBytes(32).toString('hex');
  const mac = (s: string) => createHmac('sha256', secret).update(s).digest('hex');
  const server = createServer();
  let ready!: () => void;
  const online = new Promise<void>((resolve) => { ready = resolve; });
  const agent = new AgentPipe(pipe, secret, () => assert.fail('unexpected incoming'), ready);
  server.listen(path);
  await once(server, 'listening');
  const accepted = once(server, 'connection');
  agent.start();
  const [socket] = await accepted;
  const closed = once(socket, 'close');
  const read = createInterface({ input: socket })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await read.next()).value!);
  const write = (o: unknown) => { socket.write(JSON.stringify(o) + '\n'); };
  try {
    write({ type: 'hello', nonce });
    const auth = await next();
    assert.equal(auth.proof, mac('core|' + nonce + '|' + auth.challenge));
    write({ type: 'ready', proof: mac('agent|' + nonce + '|' + auth.challenge) });
    write({ type: 'status', data: status });
    await online;
    assert.equal(agent.status?.state, 'ready');
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        fn({ agent, write, next, closed, connected: () => !socket.destroyed }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('completion or idle disconnect missing')), real ? 30000 : 3500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    agent.stop();
    socket.destroy();
    server.close();
  }
}
async function idle(agent: AgentPipe) {
  if (real) await delay(21100);
  else {
    assert.ok(agent['socket']);
    agent['socket'].emit('timeout');
    await delay(25);
  }
}
test('桌面操作与空闲连接的时限互不影响', { timeout: real ? 36000 : 6000 }, async (t) => {
  const cases = [false, true].map((inspect) => withPipe(async ({ agent, next, write, connected, closed }) => {
    const result = agent.execute(job, inspect);
    const request = await next();
    assert.equal(request.type, inspect ? 'inspect' : 'send');
    await idle(agent);
    if (real) {
      assert.equal(agent.status, null, 'an overdue status must not become fresh during a slow call');
      assert.ok((agent.heartbeatAgeMs ?? 0) >= 20000);
      assert.deepEqual(await agent.execute({ ...job, id: 8 }, false),
        { state: 'retry', reason: 'agent_offline' });
      assert.equal(agent['pending'].size, 1);
    }
    assert.ok(connected(), 'an in-flight desktop result was abandoned at the idle deadline');
    write({ type: 'result', request: request.request, data: { state: 'sent', nativeId: '2' } });
    assert.deepEqual(await result, { state: 'sent', nativeId: '2' });
    assert.equal(agent['pending'].size, 0);
    // The brief exception for an in-flight receipt ends as soon as it returns.
    agent['socket']!.emit('timeout');
    await closed;
  }));
  cases.push(withPipe(async ({ agent, closed }) => {
    if (!real) agent['socket']!.emit('timeout');
    await closed;
    assert.equal(agent.status, null);
  }));
  cases.push(withPipe(async ({ agent, next, closed }) => {
    const result = agent.execute(job, false);
    await next();
    if (!real) agent['socket']!.destroy();
    assert.deepEqual(await result, { state: 'unknown', reason: real ? 'agent_timeout' : 'ipc_disconnected' });
    await closed;
    assert.equal(agent['pending'].size, 0);
  }));
  const results = await Promise.allSettled(cases);
  t.diagnostic('send / inspect / idle / no receipt = ' + results.map((r) => r.status).join(' / '));
  for (const r of results) if (r.status === 'rejected') throw r.reason;
});
