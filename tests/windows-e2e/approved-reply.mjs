// Explicitly authorised, one-event acceptance test only. Never part of the default suite.
// A fresh incoming marker, the exact recipient, reply and a separate local AstrBot are required.
import { DatabaseSync, backup } from 'node:sqlite';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer as tcp } from 'node:net';
import { createServer } from 'node:http';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { readFile, writeFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import assert from 'node:assert/strict';

const {
  DSL_VERIFY_TITLE: title,
  DSL_VERIFY_CONTACT: contact,
  DSL_APPROVED_INCOMING: marker,
  DSL_APPROVED_REPLY: reply,
  DSL_ASTRBOT_PYTHON: python,
} = process.env;
assert.ok(
  process.env.DSL_REAL_ACCEPTANCE === 'one-approved-reply' &&
    title &&
    contact &&
    python &&
    /^DSL-[^\s]{2,65}$/.test(marker || '') &&
    reply === '【DouShanLuma】已收到 ' + marker + '。',
  'explicit approval scope required',
);
const src = process.env.DSL_VERIFY_HOME || join(process.env.LOCALAPPDATA, 'DouShanLuma');
const read = (p) => readFile(p, 'utf8');
const original = JSON.parse((await read(join(src, 'visible-chat.json'))).replace(/^\uFEFF/, ''));
const target = (original.chats ?? [original]).filter((c) => c.title === title && c.contact === contact);
assert.ok(
  target.length === 1 && target[0].allowReplies && target[0].enabled !== false,
  'contact not approved or read-only',
);
const parent = await realpath(tmpdir());
const home = await mkdtemp(join(parent, 'dsl-one-reply-'));
const cleanup = async () => {
  const actual = await realpath(home);
  if (dirname(actual) !== parent || !/^dsl-one-reply-[a-zA-Z0-9]{6}$/.test(basename(actual)))
    throw Error('Unexpected test directory, cleanup refused');
  await rm(actual, { recursive: true, force: true, maxRetries: 4 });
};
try {
  const root = process.env.DSL_PACKAGE || process.cwd();
  const inspector = process.env.DSL_PACKAGE
    ? join(root, 'DouShanLuma.Inspector.exe')
    : resolve('tools/uia-inspector/bin/Release/net10.0-windows/DouShanLuma.Inspector.exe');
  const worker = process.env.DSL_PACKAGE
    ? join(root, 'DouShanLuma.Agent.exe')
    : resolve('apps/windows-agent/bin/Release/net10.0-windows/DouShanLuma.Agent.exe');
  const verify = async (...args) =>
    JSON.parse((await promisify(execFile)(inspector, args, { windowsHide: true, timeout: 12000 })).stdout);
  async function latest() {
    assert.equal((await verify('--check-latest-incoming', title, marker)).state, 'observed');
    assert.ok((await verify('--check-visible-composer', title)).blank, 'draft present');
  }
  await latest();
  const identity = createHash('sha256')
    .update(JSON.stringify([target[0].account, contact, marker]))
    .digest('hex');
  const onceMarker = join(tmpdir(), 'dsl-invoked-' + identity + '.lock');
  const db = new DatabaseSync(join(src, 'messages.sqlite'), { readOnly: true });
  try {
    assert.ok(
      !db.prepare('SELECT 1 FROM messages WHERE text IN (?,?)').get(marker, reply),
      'message already recorded',
    );
    assert.ok(
      !db.prepare("SELECT 1 FROM outbox WHERE state NOT IN ('sent','failed')").get(),
      'an unresolved task exists',
    );
    assert.equal(db.prepare('SELECT COUNT(*) n FROM contacts').get().n, 1);
    assert.ok(
      db
        .prepare('SELECT 1 FROM contacts WHERE native=? AND account=?')
        .get(contact, 'visible:' + target[0].account),
    );
    await backup(db, join(home, 'messages.sqlite'));
  } finally {
    db.close();
  }
  const ledger = new DatabaseSync(join(src, 'agent.sqlite'), { readOnly: true });
  try {
    assert.equal(ledger.prepare('SELECT COUNT(*) n FROM cursors').get().n, 1);
    assert.ok(!ledger.prepare('SELECT 1 FROM inbox WHERE data IS NOT NULL OR contact<>?').get(contact));
    await backup(ledger, join(home, 'agent.sqlite'));
  } finally {
    ledger.close();
  }
  const isolated = new DatabaseSync(join(home, 'messages.sqlite'));
  const uid = isolated.prepare('SELECT id FROM contacts').get().id;
  const initial = isolated.prepare('SELECT COUNT(*) n FROM messages').get().n;
  isolated
    .prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('rules',?)")
    .run(JSON.stringify({ enabled: true, allow: [uid], block: [], reconnect: true, perMinute: 1 }));
  isolated.close();
  await writeFile(join(home, 'visible-chat.json'), JSON.stringify({ ...target[0], followBackground: false }));
  async function port() {
    const server = tcp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const p = server.address().port;
    await new Promise((r) => server.close(r));
    return p;
  }
  const ui = await port(),
    wss = await port(),
    astr = await port();
  const token = randomBytes(32).toString('hex');
  const ca = join(home, 'astrbot', 'test-ca.pem');
  const children = [];
  const sockets = new Set();
  function launch(exe, args, extra = {}) {
    const proc = spawn(exe, args, {
      windowsHide: true,
      cwd: root,
      stdio: 'ignore',
      env: { ...process.env, DSL_HOME: home, DSL_PORT: String(ui), PYTHONUTF8: '1', ...extra },
    });
    children.push(proc);
    return proc;
  }
  async function stop(c) {
    if (c.exitCode !== null || c.signalCode !== null) return;
    const exited = once(c, 'exit');
    c.kill();
    await exited;
  }
  async function until(name, f, timeout = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        const v = await f();
        if (v) return v;
      } catch {}
      await pause(200);
    }
    throw Error('Timeout: ' + name);
  }
  const api = async (path) =>
    (await fetch('http://127.0.0.1:' + ui + '/api/' + path, { signal: AbortSignal.timeout(2000) })).json();
  let modelCalls = 0,
    events = 0,
    passedActions = 0,
    confirmed = 0;
  let eventId;
  const model = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const payload = JSON.parse(body);
      const last = payload.messages.filter((t) => t.role === 'user').at(-1);
      if (!JSON.stringify(last?.content ?? '').includes(marker) || modelCalls) throw Error();
      modelCalls++;
      console.log('MATCH one authorised marker reached the local fixed-response provider');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-approved',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'deterministic-test',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: reply } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    } catch {
      console.log('BLOCKED model payload outside the approved scope');
      res.writeHead(400);
      res.end();
    }
  });
  const gate = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 65536 });
  await once(gate, 'listening');
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  await writeFile(
    join(home, 'connection.json'),
    JSON.stringify({
      mode: 'reverse',
      token,
      forwardPort: 6700,
      url: 'ws://127.0.0.1:' + gate.address().port + '/ws',
    }),
  );
  const report = {
    suite: 'approved_official_window',
    model: 'fixed reply via local AstrBot',
    originalSettingsModified: false,
  };
  try {
    launch(python, [resolve('tests/integration/astrbot_runtime.py')], {
      DSL_MODEL_URL: 'http://127.0.0.1:' + model.address().port + '/v1',
      DSL_ASTRBOT_PORT: String(astr),
      DSL_TLS_PORT: String(wss),
      DSL_TEST_TOKEN: token,
      ASTRBOT_ROOT: join(home, 'astrbot'),
    });
    const certificate = await until('test certificate', () => read(ca));
    const connect = () =>
      new Promise((resolve) => {
        const socket = new WebSocket('wss://127.0.0.1:' + wss + '/ws', {
          ca: certificate,
          handshakeTimeout: 3500,
          headers: { Authorization: 'Bearer ' + token, 'X-Self-ID': '10000', 'X-Client-Role': 'Universal' },
        });
        socket.on('error', () => resolve(false));
        socket.once('open', () => resolve(socket));
      });
    const remote = await until('AstrBot', connect, 70000);
    sockets.add(remote);
    let current;
    gate.on('connection', (ws, req) => {
      if (req.headers.authorization !== 'Bearer ' + token) {
        ws.terminate();
        return;
      }
      sockets.add(ws);
      current = ws;
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.post_type === 'message') {
          if (
            m.user_id !== uid ||
            m.message_type !== 'private' ||
            m.raw_message !== marker ||
            m.message?.length !== 1 ||
            m.message[0].data.text !== marker
          )
            return;
          if (++events > 1) return;
          eventId = m.message_id;
          console.log('MATCH one new approved incoming, local ID', eventId);
        }
        if (m.status === 'ok' && m.data?.message_id) confirmed++;
        if (remote.readyState === WebSocket.OPEN) remote.send(raw.toString());
      });
    });
    remote.on('message', async (raw) => {
      const action = JSON.parse(raw.toString());
      console.log('AstrBot Action', String(action.action).slice(0, 32));
      const peer = current;
      if (!peer || peer.readyState !== WebSocket.OPEN) return;
      if (['get_status', 'get_login_info', 'get_version_info'].includes(action.action)) {
        peer.send(raw.toString());
        return;
      }
      const { message, user_id: recipient } = action.params || {};
      const text =
        typeof message === 'string'
          ? message
          : Array.isArray(message) && message.length === 1 && message[0].type === 'text'
            ? message[0].data.text
            : undefined;
      if (
        !['send_private_msg', 'send_msg'].includes(action.action) ||
        Number(recipient) !== uid ||
        text !== reply ||
        !eventId ||
        passedActions ||
        modelCalls !== 1 ||
        events !== 1
      ) {
        console.log('BLOCKED', {
          recipientMatched: Number(recipient) === uid,
          textMatched: text === reply,
          modelCalls,
          events,
          passedActions,
        });
        return;
      }
      passedActions++;
      try {
        await latest();
        const rows = await api('messages');
        assert.equal(
          rows.filter((r) => r.uid === uid && r.flow === 'issued' && r.id === eventId && r.text === marker)
            .length,
          1,
        );
        await writeFile(onceMarker, 'Attempt reserved. Never invoke again without reconciling.', {
          flag: 'wx',
        });
        peer.send(raw.toString());
        console.log('FORWARDED one verified AstrBot action');
      } catch {
        console.log('BLOCKED final scope check or prior invocation');
      }
    });
    const start = async () => {
      const core = launch(process.env.DSL_PACKAGE ? join(root, 'runtime/node.exe') : process.execPath, [
        join(root, 'dist/server.cjs'),
      ]);
      await until('isolated Core', async () => (await api('status')).network.events);
      const agent = launch(worker, ['--no-core']);
      await until('Agent', async () => (await api('status')).online);
      return { core, agent };
    };
    await latest();
    const pair = await start();
    const result = await until(
      'outgoing result',
      async () =>
        (await api('messages')).find(
          (m) => m.id === eventId && ['sent', 'unknown', 'failed'].includes(m.state),
        ),
      35000,
    );
    if (result.state !== 'sent') throw Error(result.state + ':' + result.reason);
    assert.ok(result.origin === 'onebot' && result.reply === reply && result.uid === uid);
    await until('OneBot confirmed', () => confirmed === 1, 4000);
    const proof = await verify('--check-outbound-reply', title, marker, reply);
    assert.equal(proof.count, 1);
    console.log('PASS exactly one matching outgoing bubble, adjacent to the incoming');
    await stop(pair.agent);
    await stop(pair.core);
    await start();
    await pause(3500);
    const rows = await api('messages');
    assert.equal(rows.filter((r) => r.id === eventId && r.state === 'sent').length, 1);
    const duplicateCheck = await verify('--check-outbound-reply', title, marker, reply);
    assert.equal(duplicateCheck.count, 1);
    assert.ok(events === 1 && passedActions === 1 && modelCalls === 1 && confirmed === 1);
    const saved = new DatabaseSync(join(home, 'messages.sqlite'), { readOnly: true });
    assert.equal(saved.prepare('SELECT COUNT(*) n FROM messages').get().n, initial + 2);
    assert.equal(saved.prepare('SELECT COUNT(*) n FROM outbox WHERE source=?').get(eventId).n, 1);
    saved.close();
    Object.assign(report, {
      previousMessages: initial,
      events,
      modelCalls,
      passedActions,
      confirmed,
      matchingOutgoing: 1,
      eventId,
      restarted: true,
      duplicateEvents: 0,
      finished: new Date().toISOString(),
    });
    if (process.env.DSL_TEST_REPORT)
      await writeFile(process.env.DSL_TEST_REPORT, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  } finally {
    for (const s of sockets) s.terminate();
    gate.close();
    model.close();
    for (const child of children.reverse()) await stop(child);
  }
} finally {
  await cleanup();
}
