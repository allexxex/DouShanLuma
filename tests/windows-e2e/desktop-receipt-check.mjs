// This test alone injects synthetic inputs. The companion under test gets no
// command handle or POST route. Use the same ephemeral server as desktop-server.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { observe, preflight, reader } from '../../scripts/check-delivery.mjs';

export async function checkReceipts({ home, port, runtime, start, shutdown, api, incoming, command, until, summary, ok }) {
  assert.equal(await readFile(join(home, 'synthetic-window.flag'), 'utf8'), 'synthetic only');
  const read = reader(port);
  const cli = fileURLToPath(new URL('../../scripts/check-delivery.mjs', import.meta.url));
  summary.checkerSHA256 = createHash('sha256').update(await readFile(cli)).digest('hex');
  const invoke = async (...options) => {
    const args = [cli, '--json', '--port', String(port), ...options];
    const result = await promisify(execFile)(runtime, args, { windowsHide: true, timeout: 15000 })
      .catch((e) => { if (e.code !== 2) throw e; return e; });
    assert.ok(!/Alice|Bob|Cara|DSL-|sourceId|outgoingId|jobId|uid/i.test(result.stdout + result.stderr));
    return JSON.parse(result.stdout);
  };
  const names = ['', 'Alice', 'Bob', 'Cara'];
  await start();
  const info = await preflight(read);
  assert.equal(info.background, 3);
  assert.deepEqual(await invoke(), { ...info, result: 'status' });
  Object.assign(summary, { version: info.version, suite: 'Read-only receipt checks, hidden MSAA and packaged Windows service',
    inputs: 0, clicks: 0, restarts: 0, method: 'GET', editor: 'Native oleacc and simulated keyboard' });
  summary.nativeCaptures = 0;
  const capture = async () => {
    const frame = await command('historyFrames');
    assert.ok(frame.captures > 0);
    summary.nativeCaptures += frame.captures;
  };
  const restart = async () => {
    await capture();
    const d = await command('state');
    summary.inputs += d.inputs;
    summary.clicks += d.clicks.length;
    await pause(300);
    await shutdown();
    await start(true);
    summary.restarts++;
    const restored = await command('state');
    assert.deepEqual(restored.replies, d.replies);
    assert.equal(restored.clicks.length + restored.inputs, 0);
    await command('showRows');
    await until('all rows return', async () => (await api('reliability')).writable === 3);
  };
  const previous = await api('test', { uids: [3] });
  await api('test/' + previous.id + '/stop', {});
  await command('open', { title: 'Cara' });
  const events = [];
  let checked;
  const monitor = observe(read, { multi: true, restart: true, timeout: 140 },
    (data) => events.push(data), { sleep: () => pause(200) }).then((result) => { checked = result; });
  const phase = (expected, n = 0) => until('observer phase ' + expected, () => {
    assert.ok(!checked, 'observer ended early: ' + JSON.stringify(checked));
    return events.some((e) => e.phase === expected && (e.confirmed ?? 0) >= n);
  }, 20000);
  await phase('waiting');
  const run = await api('test', { uids: [1, 2], rounds: 2 });
  await phase('progress');
  const messages = run.items.map((i) => [names[i.uid], i.code]);
  assert.deepEqual(messages.map(([name]) => name), ['Alice', 'Bob', 'Alice', 'Bob']);
  for (let i = 0; i < messages.length; i++) {
    await incoming(messages[i]);
    await until('single checked reply', async () => (await api('test/' + run.id)).confirmed === i + 1);
    if (i < 3) await phase('progress', i + 1);
    if (i === 1) await restart();
  }
  await phase('restart', 4);
  await restart();
  await monitor;
  assert.equal(checked.result, 'restored');
  assert.deepEqual([checked.switchedSenders, checked.matched, checked.turns, checked.alternating], [2, 4, 4, true]);
  assert.equal(summary.inputs, 4);
  assert.equal(summary.clicks, 4);
  assert.ok(!/Alice|Bob|Cara|DSL-|sourceId|outgoingId|jobId|uid/i.test(JSON.stringify({ checked, events })));
  summary.verified = checked;
  ok('A/B/A/B, one restart midway and one after all replies. Same sources, jobs, attempts and receipts.');

  // Observe one more round using the CLI shipped with the local launcher.
  assert.equal((await invoke('--watch', '--timeout', '2')).result, 'timeout');
  const another = await api('test', { uids: [3] });
  const check = invoke('--watch', '--timeout', '11');
  await pause(1400);
  await incoming(messages[0], messages[1], ['Cara', another.items[0].code]);
  const last = await check;
  assert.equal(last.result, 'verified');
  assert.equal(last.matched, 1);
  const now = await command('state');
  assert.equal(now.inputs, 1);
  assert.equal(now.clicks.length, 1);
  assert.deepEqual(now.replies.Cara, [another.items[0].reply]);
  assert.equal((await api('inbox?after=0')).items.filter((r) => r.flow === 'test_ignored').length, 2);
  await capture();
  assert.equal(summary.checkerSHA256, createHash('sha256').update(await readFile(cli)).digest('hex'));
  summary.ignored = 2;
  summary.inputs += now.inputs;
  summary.clicks += now.clicks.length;
  summary.newRound = last.matched;
  ok('CLI ignored the completed session. Two stale duplicates caused no click. Only a fresh code earned a reply.');
  summary.result = 'pass';
}
