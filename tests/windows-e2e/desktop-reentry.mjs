// This suite runs only behind desktop-server.mjs, with a synthetic window, a
// private temporary DSL_HOME and an ephemeral loopback port. Every action is
// directed to a conversation created by the fixture. Never use a live client.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export async function runReentry({
  start, shutdown, api, raw, command, incoming, actions, until, ok, summary, port,
}) {
  const names = ['', 'Alice', 'Bob', 'Cara'];
  const state = () => command('state');
  const inbox = async (after = 0) => (await api('inbox?after=' + after)).items;
  const waitCount = (count) => until('exact inbound count ' + count, async () => {
    const items = await inbox();
    assert.ok(items.length <= count, 'duplicate inbound');
    return items.length === count && items;
  });
  let restarts = 0, clicks = 0, inputs = 0, switches = 0;
  const countState = (desktop) => {
    clicks += desktop.clicks.length;
    inputs += desktop.inputs;
    switches += desktop.switches;
  };
  const restart = async () => {
    const previous = await state();
    countState(previous);
    await shutdown();
    await start(true);
    const next = await state();
    restarts++;
    assert.ok(next.emptyPane);
    assert.deepEqual(next.replies, previous.replies);
    assert.deepEqual([next.inputs, next.clicks.length, next.switches], [0, 0, 0]);
    const status = await api('reliability');
    assert.deepEqual([status.mode, status.ready, status.writable], ['blocked', 0, 0]);
  };
  const smoke = async (expected) => {
    const child = fileURLToPath(new URL('./service-readonly.mjs', import.meta.url));
    const args = [child, '--port', String(port), '--require-writable'];
    let result;
    try {
      const { stdout } = await promisify(execFile)(process.execPath, args, { windowsHide: true, timeout: 16000 });
      result = { exit: 0, ...JSON.parse(stdout) };
    } catch (error) {
      if (error.code !== 2) throw error;
      result = { exit: 2, ...JSON.parse(error.stdout) };
    }
    assert.equal(result.exit, expected ? 0 : 2);
    assert.equal(result.writable, expected);
    assert.equal(result.inbox.initialItems, 0);
    return { mode: result.mode, writable: result.writable, exit: result.exit };
  };
  await start();
  const firstSnap = await api('test');
  summary.version = firstSnap.version;
  if (summary.upgrade) assert.equal(firstSnap.version, summary.upgrade.version);
  assert.deepEqual(firstSnap.contacts.map((c) => c.name), names.slice(1));
  assert.equal((await api('health')).enabled, false);
  assert.deepEqual(await inbox(), []);
  const session = await api('test', { uids: [1, 2, 3], rounds: 2 });
  const get = () => api('test/' + session.id);
  const entry = (uid, round) => session.items.find((i) => i.uid === uid && i.round === round);
  const pair = (uid, round) => [names[uid], entry(uid, round).code];
  const confirmed = (n) => until('confirmed ' + n, async () => {
    const current = await get();
    assert.ok(current.confirmed <= n, 'unexpected extra delivery');
    return current.confirmed === n && current;
  }, 26000);
  await incoming(pair(1, 1));
  const partial = await confirmed(1);
  const saved = await waitCount(1);
  await restart();
  if (summary.upgrade) {
    const next = await api('test');
    assert.equal(next.version, summary.upgrade.target);
    assert.deepEqual(next.contacts.map((c) => [c.uid, c.name]), firstSnap.contacts.map((c) => [c.uid, c.name]));
    summary.version = next.version;
    summary.upgrade.stableContacts = next.contacts.length;
    summary.upgrade.preservedReceipts = partial.confirmed;
  }
  assert.deepEqual(actions(await get()), actions(partial));
  assert.deepEqual((await inbox()).map((m) => m.id), saved.map((m) => m.id));
  assert.equal((await raw('test', { uids: [1] })).status, 503);
  const hidden = await smoke(0);
  ok('Empty startup preserved the original contact, inbound ID, receipt and unconsumed test codes');

  // Allow messages to accumulate in the unavailable client. Its empty right
  // pane must not be used as an identity or treated as permission to click.
  await incoming(pair(1, 2), pair(2, 1), pair(3, 1));
  await delay(1950);
  assert.equal((await get()).received, 1);
  assert.equal((await state()).switches, 0);
  await command('showRows', { hidden: names[1] });
  const three = await confirmed(3);
  assert.equal(three.received, 3);
  assert.deepEqual(three.items.filter((r) => r.state === 'sent').map((r) => r.uid), [1, 2, 3]);
  const partialHealth = await smoke(2);
  const two = await state();
  assert.deepEqual(two.replies.Alice, [entry(1, 1).reply]);
  assert.deepEqual(two.replies.Bob, [entry(2, 1).reply]);
  assert.deepEqual(two.replies.Cara, [entry(3, 1).reply]);
  assert.ok(!two.emptyPane && two.switches >= 2);
  ok('Two visible contacts switched and replied while the third remained absent');

  await command('showRows', { duplicate: names[1] });
  await until('duplicate row is blocked', async () => {
    const a = (await api('test')).contacts.find((c) => c.uid === 1);
    return !a.writable && a.detail === 'target_row_ambiguous';
  });
  await incoming(['Bob', entry(1, 2).code], pair(2, 1), pair(2, 2));
  const four = await confirmed(4);
  const seen = await waitCount(6);
  assert.equal(seen.filter((m) => m.flow === 'test_ignored').length, 2);
  assert.deepEqual((await state()).replies.Alice, [entry(1, 1).reply]);
  assert.equal(four.items.find((i) => i.uid === 1 && i.round === 2).state, 'waiting');
  await restart();
  assert.deepEqual(actions(await get()), actions(four));
  await command('showRows', { duplicate: names[1] });
  await incoming(pair(3, 2));
  await confirmed(5);
  assert.equal((await state()).clicks.length, 1);
  assert.deepEqual((await state()).replies.Alice, [entry(1, 1).reply]);
  ok('Duplicate title, repeated code and cross-sender code could not consume a held reply across restart');

  // Removing the ambiguity, without another incoming message, must be enough.
  await command('showRows');
  const all = await confirmed(6);
  const matched = await waitCount(8);
  assert.ok(!all.active && all.received === 6);
  for (const prop of ['sourceId', 'jobId', 'outgoingId']) {
    assert.ok(all.items.every((item) => Number.isSafeInteger(item[prop]) && item[prop] > 0));
    assert.equal(new Set(all.items.map((item) => item[prop])).size, 6);
  }
  for (const entry of all.items) {
    const record = matched.find((r) => r.id === entry.sourceId);
    assert.deepEqual([record.uid, record.text, record.state, record.jobId],
      [entry.uid, entry.code, 'sent', entry.jobId]);
  }
  const recovered = await smoke(3);
  const previous = await state();
  for (const uid of [1, 2, 3]) {
    assert.deepEqual(previous.replies[names[uid]], [entry(uid, 1).reply, entry(uid, 2).reply]);
  }
  ok('The held source was recovered from its original conversation and confirmed just once');

  // A new local integration is allowed to begin at the tail. Two identical
  // bodies have distinct IDs. Reserve one while *all* rows are missing.
  const tail = await api('inbox');
  assert.deepEqual(tail.items, []);
  await incoming(['Bob', '相同正文'], ['Alice', '相同正文'], ['Cara', '相同正文']);
  await waitCount(11);
  const replies = [];
  let cursor = tail.cursor;
  for (let i = 0; i < 3; i++) {
    const page = await api('inbox?limit=1&after=' + cursor);
    const row = page.items[0];
    assert.ok(row.canReply && row.id > cursor && row.id === page.cursor && row.text === '相同正文');
    assert.equal(page.more, i < 2);
    cursor = row.id;
    replies.push(row);
  }
  assert.deepEqual(replies.map((m) => m.uid).sort(), [1, 2, 3]);
  await restart();
  const finalBefore = await get();
  assert.deepEqual(actions(finalBefore), actions(all));
  const reserve = async (row) => {
    const path = 'messages/' + row.id + '/reply';
    const payload = { uid: row.uid, text: '本机核验 #' + row.uid + '-' + row.id };
    const jobs = await Promise.all(Array.from({ length: 4 }, () => api(path, payload)));
    assert.equal(new Set(jobs.map((j) => j.id)).size, 1);
    assert.equal((await raw(path, { ...payload, uid: row.uid % 3 + 1 })).status, 403);
    assert.equal((await raw(path, { ...payload, text: '冲突' })).status, 409);
    return { ...payload, id: jobs[0].id, source: row.id };
  };
  const queued = await Promise.all(replies.map(reserve));
  const pollJob = (job) => api('outbox/' + job.id);
  for (const job of queued) {
    const pending = await pollJob(job);
    assert.deepEqual([pending.state, pending.replyDeferred, pending.attempts], ['pending', true, 0]);
  }
  await restart();
  await command('showRows', { hidden: 'Alice' });
  await until('unblocked local jobs', async () => {
    const states = await Promise.all(queued.filter((j) => j.uid !== 1).map(pollJob));
    return states.every((j) => j.state === 'sent');
  });
  const a = await pollJob(queued.find((j) => j.uid === 1));
  assert.deepEqual([a.state, a.attempts], ['pending', 0]);
  await command('showRows');
  await until('remaining local job', async () => (await pollJob(a)).state === 'sent');
  const ids = new Set();
  for (const job of queued) {
    const receipt = await pollJob(job);
    assert.deepEqual([receipt.uid, receipt.sourceId, receipt.state], [job.uid, job.source, 'sent']);
    assert.ok(receipt.outgoingId && !ids.has(receipt.outgoingId));
    ids.add(receipt.outgoingId);
    assert.equal((await api('messages/' + job.source + '/reply', { uid: job.uid, text: job.text })).id, job.id);
  }
  ok('Twelve concurrent submissions for three equal bodies resolved to three original receipts after restart');
  await restart();
  await command('showRows');
  await until('all routes ready again', async () => (await api('reliability')).writable === 3);
  await delay(2250);
  assert.deepEqual(actions(await get()), actions(all));
  assert.deepEqual(await inbox(cursor), []);
  const final = await state();
  assert.deepEqual([final.inputs, final.clicks.length, final.pending], [0, 0, 0]);
  countState(final);
  assert.equal(inputs, 9);
  assert.equal(clicks, 9);
  for (const job of queued)
    assert.deepEqual(final.replies[names[job.uid]], [entry(job.uid, 1).reply, entry(job.uid, 2).reply, job.text]);
  const health = await api('reliability');
  assert.equal(health.pending + health.working + health.unknown, 0);
  ok('Final empty startup, reappearance and a second read had zero duplicate inputs or clicks');
  Object.assign(summary, {
    restarts, clicks, inputs, switches, received: 11, ignored: 2, testReplies: 6,
    manualReplies: 3, pending: 0, preflights: [hidden, partialHealth, recovered],
  });
}
