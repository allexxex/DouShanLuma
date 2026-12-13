import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { request as httpRequest, Agent } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

export const names = Object.freeze(['Alice', 'Bob', 'Cara']);
export const engine = join(import.meta.dirname, '..', 'engine');
export const runtime = join(engine, 'runtime');

async function deadline(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('desktop_timeout')), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function privatePort() {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((done) => reservation.close(done));
  assert.ok(port >= 1024 && ![17631, 17632, 17633].includes(port));
  return port;
}

// One disposable desktop and a real, packaged Core. The caller serializes
// fixture commands. No command or proxy destination is taken from a URL.
export async function boot(home, version) {
  const port = await privatePort();
  const base = 'http://127.0.0.1:' + port + '/api/';
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(NODE_|DSL_)/i.test(k))),
    DSL_HOME: home,
    DSL_PORT: String(port),
    DSL_WEB: join(home, 'no-assets'),
    DSL_SWITCH_CHECK: '1',
    DSL_SWITCH_BUNDLED: '0',
    DSL_SYNTHETIC_MSAA: '1',
    DSL_SYNTHETIC_SIX: '0',
    DSL_SYNTHETIC_EMPTY_HOME: '0',
  };
  const child = spawn(join(engine, 'DouShanLuma.Check.exe'), ['--pipe-fixture'], {
    env, cwd: home, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let failure, closing = false, core, exited;
  const broken = (err) => { if (!closing) failure = err; };
  child.on('error', broken);
  child.stdin.on('error', broken);
  const closed = new Promise((done) => child.once('close', (code) => {
    broken(Error('fixture_exit'));
    done(code);
  }));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const active = new AbortController();
  // Own every private socket, including a cancelled inbox read. A global
  // fetch pool can re-open an idle socket while the old server is closing.
  const pool = new Agent({ keepAlive: true, maxFreeSockets: 4 });
  const line = async () => {
    try {
      const msg = await deadline(lines.next(), 15000);
      if (msg.done) throw Error('fixture_closed');
      return JSON.parse(msg.value);
    } catch (e) { broken(e); throw e; }
  };
  const command = async (op, data = {}) => {
    if (failure || (closing && op !== 'quit')) throw Error('fixture_unavailable');
    child.stdin.write(JSON.stringify({ ...data, op }) + '\n');
    return line();
  };
  const request = async (path, data, signal) => {
    if (closing || failure || !core || core.threadId < 0) throw Error('core_unavailable');
    assert.match(path, /^[a-z]+(?:\/[a-z0-9]+)*(?:\?[a-zA-Z0-9&=._%-]+)?$/);
    const signals = [active.signal, AbortSignal.timeout(24000)];
    if (signal) signals.push(signal);
    const body = data === undefined ? null : Buffer.from(JSON.stringify(data));
    return new Promise((resolve, reject) => {
      const req = httpRequest(base + path, {
        method: body ? 'POST' : 'GET', agent: pool, signal: AbortSignal.any(signals),
        headers: { 'X-DSL-Local': '1', ...(body ? {
          'Content-Type': 'application/json', 'Content-Length': body.length,
        } : {}) },
      }, (res) => {
        const bytes = [];
        res.on('error', reject);
        res.on('data', b => bytes.push(b));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(bytes).toString('utf8')) });
          } catch (e) { reject(e); }
        });
      });
      req.once('error', reject);
      req.end(body);
    });
  };
  const api = async (path, data) => {
    const { status, body } = await request(path, data);
    if (status >= 400) throw Error('internal_api_' + status);
    return body;
  };
  const stop = async (save = true) => {
    if (closing) return;
    closing = true;
    active.abort();
    pool.destroy();
    try {
      if (core) {
        core.postMessage('finish');
        const code = await deadline(exited, 12000).catch(async (e) => {
          // Only this in-process, private worker thread is eligible for cleanup.
          await core.terminate();
          throw e;
        });
        if (save) assert.equal(code, 0);
      }
    } finally {
      try {
        if (save && !failure && child.exitCode === null) await command('quit');
      } finally {
        child.stdin.end();
        const result = await deadline(closed, 12000);
        if (save) assert.equal(result, 0);
      }
    }
  };
  try {
    assert.equal((await line()).ready, true);
    core = new Worker(join(runtime, 'core-host.cjs'), { env, stdout: true, stderr: true });
    core.on('error', broken);
    core.stdout.resume();
    core.stderr.resume();
    exited = new Promise((done) => core.once('exit', (code) => {
      broken(Error('core_exit'));
      done(code);
    }));
    const start = performance.now();
    for (;;) {
      if (failure || performance.now() - start > 22000) throw Error('startup_failed');
      const state = await api('test').catch(() => null);
      if (state?.online && state.contacts?.length === names.length && state.contacts.every(c => c.writable)) {
        assert.deepEqual(state.contacts.map(c => [c.uid, c.name]), names.map((n, i) => [i + 1, n]));
        assert.equal(state.version, version);
        assert.equal((await api('health')).enabled, false);
        break;
      }
      await pause(120);
    }
    await command('historyLag', { frames: 2, delayMs: 80 });
    return { command, request, api, stop };
  } catch (e) { await stop(false); throw e; }
}
