// Opt-in real window check. No writes to the original data, replies or network.
// --background allows a switch only after verification of the exact sidebar preview.
import { DatabaseSync, backup } from 'node:sqlite';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join, resolve, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { readFile, writeFile, realpath, mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

if (process.env.DSL_LIVE_READONLY !== '1' || !process.env.DSL_VERIFY_TITLE || !process.env.DSL_VERIFY_CONTACT)
  throw Error(
    'Provide an explicitly approved chat using DSL_LIVE_READONLY, DSL_VERIFY_TITLE and DSL_VERIFY_CONTACT',
  );
const src = process.env.DSL_VERIFY_HOME || join(process.env.LOCALAPPDATA, 'DouShanLuma');
const original = JSON.parse((await readFile(join(src, 'visible-chat.json'), 'utf8')).replace(/^\uFEFF/, ''));
const matches = (original.chats ?? [original]).filter(
  (c) => c.title === process.env.DSL_VERIFY_TITLE && c.contact === process.env.DSL_VERIFY_CONTACT,
);
assert.equal(matches.length, 1, 'no uniquely approved profile');
const chat = matches[0];
const parent = await realpath(tmpdir());
const home = await mkdtemp(join(parent, 'dsl-verify-'));
const root = process.env.DSL_PACKAGE || process.cwd();
const background = process.argv.includes('--background');
const restore = process.argv.includes('--restore');
assert.ok(!restore || !background, 'choose one window scenario per run');
const inspector = process.env.DSL_PACKAGE
  ? join(root, 'DouShanLuma.Inspector.exe')
  : resolve('tools/uia-inspector/bin/Release/net10.0-windows/DouShanLuma.Inspector.exe');
async function isMinimized() {
  const probe = await promisify(execFile)(inspector, ['--msaa'], {
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 3000000,
  });
  const windows = JSON.parse(probe.stdout).samples[0].windows;
  assert.ok(windows.length === 1 && !windows[0].login, 'expected the authenticated main window');
  return windows[0].minimized;
}
const node = process.env.DSL_PACKAGE ? join(root, 'runtime', 'node.exe') : process.execPath;
const agent = process.env.DSL_PACKAGE
  ? join(root, 'DouShanLuma.Agent.exe')
  : resolve('apps/windows-agent/bin/Release/net10.0-windows/DouShanLuma.Agent.exe');
const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = listener.address().port;
await new Promise((r) => listener.close(r));
const url = 'http://127.0.0.1:' + port + '/api/';
const children = [];
function launch(file, args) {
  const child = spawn(file, args, {
    cwd: root,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, DSL_HOME: home, DSL_PORT: String(port) },
  });
  children.push(child);
}
async function stop() {
  for (const child of children.splice(0).reverse()) {
    if (child.exitCode !== null) continue;
    const quit = once(child, 'exit');
    child.kill();
    await quit;
  }
}
const get = async (path) => {
  const response = await fetch(url + path, { signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw Error('local API ' + response.status);
  return response.json();
};
async function start() {
  launch(node, [join(root, 'dist', 'server.cjs')]);
  launch(agent, ['--no-core']);
  let status;
  for (let i = 0; i < 55; i++) {
    await wait(300);
    try {
      status = await get('status');
    } catch {
      continue;
    }
    if (!status.agent || status.agent.detail === 'starting') continue;
    if (status.enabled || status.network.events || status.network.api || status.agent.canSend !== false)
      throw Error('isolated read-only mode required');
    if (
      status.online &&
      status.agent.chats?.[0]?.bound &&
      status.agent.chats[0].detail === 'visible_receive_only'
    ) {
      await wait(2300);
      const settled = await get('status');
      if (settled.online && !settled.enabled && settled.agent?.chats?.[0]?.detail === 'visible_receive_only')
        return settled.agent;
    }
  }
  throw Error('Unable to prove continuity: ' + (status?.agent?.detail || 'not_ready'));
}
function snapshot() {
  const db = new DatabaseSync(join(home, 'messages.sqlite'), { readOnly: true });
  try {
    return db
      .prepare(
        'SELECT m.id,m.native,m.direction,c.uid,c.native thread FROM messages m JOIN conversations c ON m.cid=c.id ORDER BY m.id',
      )
      .all();
  } finally {
    db.close();
  }
}
try {
  if (restore) assert.ok(await isMinimized(), 'expected a minimized official client');
  if (background) {
    const preview = process.env.DSL_VERIFY_PREVIEW;
    assert.ok(preview && chat.followBackground, 'background permission and verified preview required');
    const check = await promisify(execFile)(inspector, ['--check-background', chat.title, preview], {
      windowsHide: true,
      timeout: 12000,
    });
    assert.equal(JSON.parse(check.stdout).state, 'observed');
  }
  for (const file of ['messages.sqlite', 'agent.sqlite']) {
    const db = new DatabaseSync(join(src, file), { readOnly: true });
    try {
      if (file === 'messages.sqlite') {
        const people = db.prepare('SELECT account,native FROM contacts').all();
        if (
          people.length !== 1 ||
          people[0].native !== chat.contact ||
          people[0].account !== 'visible:' + chat.account
        )
          throw Error('The read-only check requires a single matching account and contact');
        if (db.prepare("SELECT 1 FROM outbox WHERE state NOT IN ('sent','failed')").get())
          throw Error('Unresolved tasks in the source store');
      } else if (
        db.prepare('SELECT COUNT(*) n FROM cursors').get().n !== 1 ||
        db.prepare('SELECT 1 FROM inbox WHERE contact<>? OR data IS NOT NULL').get(chat.contact)
      ) {
        throw Error('Only a single settled cursor can be checked');
      }
      await backup(db, join(home, file));
    } finally {
      db.close();
    }
  }
  const isolated = new DatabaseSync(join(home, 'messages.sqlite'));
  isolated.exec("DELETE FROM settings WHERE key='rules'");
  isolated.close();
  const scoped = { ...chat, enabled: true, allowReplies: false, followBackground: background };
  await writeFile(
    join(home, 'visible-chat.json'),
    JSON.stringify(restore ? { version: 2, chats: [scoped], restoreMinimized: true } : scoped),
  );
  const before = snapshot();
  const first = await start();
  const list = await get('messages');
  const after = snapshot();
  const added = after.slice(before.length);
  assert.ok(JSON.stringify(after.slice(0, before.length)) === JSON.stringify(before), 'previous IDs changed');
  assert.ok(
    added.every((r) => r.direction === 'in' && r.uid === first.chats[0].uid),
    'unexpected sender or direction',
  );
  assert.equal(new Set(added.map((r) => r.native)).size, added.length);
  const result = await fetch(url + 'chats', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-DSL-Local': '1' },
    body: JSON.stringify({
      operation: 'update',
      revision: first.revision,
      contact: chat.contact,
      enabled: true,
      allowReplies: false,
      followBackground: background,
    }),
  });
  assert.ok(result.ok, 'legacy settings migration failed');
  await stop();
  const second = await start();
  if (restore)
    assert.ok(second.restoreMinimized && !(await isMinimized()), 'expected the client to be restored');
  const last = snapshot();
  assert.ok(
    first.chats[0].uid === second.chats[0].uid &&
      first.chats[0].conversation === second.chats[0].conversation,
    'chat identifiers changed',
  );
  assert.ok(JSON.stringify(after) === JSON.stringify(last), 'messages changed during the restart');
  const current = list.filter((m) => added.some((n) => n.id === m.id));
  const existing = list.filter((m) => before.some((n) => n.id === m.id));
  const report = {
    suite: 'official_window_read_only',
    version: second.version,
    verifiedBackgroundSwitch: background,
    source: 'isolated SQLite snapshot, approved contact only',
    previousMessages: before.length,
    distinctPreviousIds: new Set(before.map((r) => r.native)).size,
    previousRepeatedText: existing.length > new Set(existing.map((r) => r.text)).size,
    newIncoming: added.length,
    distinctNewIds: new Set(added.map((m) => m.id)).size,
    repeatedText: current.length > new Set(current.map((m) => m.text)).size,
    alreadyFollowedByOutgoing: current.filter((m) => m.flow === 'later_outgoing' && !m.canReply).length,
    oldIdsStable: true,
    migratedSettings: !restore,
    verifiedMinimizedRestore: restore,
    sameConversation: true,
    newRowsOnRestart: 0,
    canSend: second.canSend,
    finished: new Date().toISOString(),
  };
  if (process.env.DSL_TEST_REPORT)
    await writeFile(process.env.DSL_TEST_REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  await stop();
  const actual = await realpath(home);
  if (dirname(actual) === parent && /^dsl-verify-[a-zA-Z0-9]{6}$/.test(basename(actual)))
    await rm(actual, { recursive: true, force: true, maxRetries: 4 });
  else throw Error('Unexpected test directory, cleanup refused');
}
