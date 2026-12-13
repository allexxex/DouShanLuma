// A single conversation owns twelve older replies. Queue all of them first,
// then five other senders. Exercise the packaged core against the same hidden
// six-sender WinForms fixture as desktop-endurance. No external addresses.
import assert from 'node:assert/strict';

export const backlogCases = ['simultaneous', 'restore', 'pendingRestart', 'hideFrequent', 'hideOccasional'];

export async function runBacklog({ api, names, command, round, fault, cursor, until, readInputs, reply,
  restart, delivered, summary }) {
  assert.ok(summary.syntheticWindow && summary.isolated && names.length === 6);
  // Five scenarios per person, so every slot is both a frequent and a quiet
  // one and no constant UI order can accidentally satisfy the assertions.
  const shift = Math.floor((round - 1) / backlogCases.length) % names.length;
  const [frequent, ...others] = [...names.slice(shift), ...names.slice(0, shift)];
  const uid = names.indexOf(frequent) + 1;
  const missing = fault === 'hideFrequent' ? frequent : fault === 'hideOccasional' ? others[0] : null;
  const blocked = names.indexOf(missing) + 1;
  const initial = await command('state');
  const rows = [];
  const push = async (messages) => {
    await command('in', { messages });
    rows.push(...await readInputs(messages));
  };
  // Each injection still overlaps the fixture's ten-message viewport.
  for (let k = 0; k < 3; k++)
    await push(Array.from({ length: 4 }, (_, j) => ({
      title: frequent, text: '多条 ' + round + '-' + (4 * k + j),
    })));
  assert.equal(rows.length, 12);
  const otherMessages = others.map((title) => ({ title, text: '独立来信 ' + round }));
  const together = fault === 'simultaneous';
  if (together) await push(otherMessages);
  await command('open', { title: others[2] });
  await command('minimize');
  await until('all replies deferred', async () => (await api('reliability')).mode === 'passive');
  const queue = [];
  async function submit(list) {
    for (const m of list) {
      const path = 'messages/' + m.id + '/reply';
      const body = { uid: m.uid, text: reply(m) };
      const j = await api(path, body);
      assert.equal(j.state, 'pending');
      assert.ok(j.replyDeferred, 'the unavailable window must be reported');
      queue.push({ id: j.id, source: m.id, uid: m.uid, path, body });
    }
  }
  const inspect = async () => {
    const page = await api('inbox?after=' + cursor + '&limit=32');
    assert.ok(!page.more && page.items.length === queue.length);
    for (const [i, r] of page.items.entries()) {
      const j = queue[i];
      assert.deepEqual([r.id, r.uid, r.jobId], [j.source, j.uid, j.id]);
      assert.ok(!['failed', 'unknown'].includes(r.state), 'unverified job');
    }
    return page.items;
  };
  await submit(rows.slice(0, 12));
  if (!together) {
    assert.ok((await inspect()).every((x) => x.state === 'pending'));
    // Make five fresh arrivals while all twelve earlier jobs are already
    // deferred. They must reach the queue behind the first sender's jobs.
    await command('busy', { value: true });
    await command('restore');
    await push(otherMessages);
    await command('open', { title: others[2] });
    await command('minimize');
    await until('quiet senders may join the backlog', async () => (await api('reliability')).mode === 'passive');
    await command('busy', { value: false });
  }
  await submit(rows.slice(12));
  assert.equal(new Set(queue.map((j) => j.id)).size, 17);
  assert.ok((await inspect()).every((x) => x.state === 'pending'));
  const staged = await command('state');
  assert.deepEqual([staged.clicks, staged.inputs], [initial.clicks, initial.inputs]);
  const before = Date.now();
  if (fault === 'pendingRestart') {
    await restart();
  } else {
    if (missing) await command('hide', { title: missing });
    await command('restore');
  }
  let availableMs, restoredAt = 0, sentBeforeRestore = 0, readyAfterRestoreMs, firstRestoredMs;
  const available = (s) => s.uid !== blocked && s.uid !== uid;
  const limit = 60_000;
  const after = await until('17 backlog jobs returned', async () => {
    const jobs = await inspect();
    const sent = jobs.filter((r) => r.state === 'sent');
    if (!availableMs && jobs.filter(available).every((r) => r.state === 'sent'))
      availableMs = Date.now() - before;
    if (restoredAt && firstRestoredMs == null) {
      if (readyAfterRestoreMs == null && (await api('test')).contacts.some((c) => c.uid === blocked && c.writable))
        readyAfterRestoreMs = Date.now() - restoredAt;
      if (sent.some((r) => r.uid === blocked)) firstRestoredMs = Date.now() - restoredAt;
    }
    if (missing && !restoredAt) {
      assert.ok(jobs.filter((r) => r.uid === blocked).every((r) => r.state === 'pending'));
      if (availableMs && (blocked === uid || sent.filter((r) => r.uid === uid).length >= 2)) {
        sentBeforeRestore = sent.length;
        await command('hide', { title: '' });
        restoredAt = Date.now();
      }
    }
    return sent.length === queue.length && sent;
  }, limit);
  const allMs = Date.now() - before;
  assert.equal(after.length, 17);
  assert.ok(availableMs && allMs < limit);
  if (missing) assert.ok(restoredAt && sentBeforeRestore >= 5 && firstRestoredMs > 0);
  const receipts = [];
  for (const j of queue) {
    const r = await api('outbox/' + j.id);
    assert.deepEqual([r.id, r.uid, r.sourceId, r.state], [j.id, j.uid, j.source, 'sent']);
    delivered(r.outgoingId);
    receipts.push(r);
  }
  summary.http += receipts.length;
  const order = receipts.sort((a, b) => a.outgoingId - b.outgoingId);
  for (const name of names) {
    const match = (x) => x.uid === names.indexOf(name) + 1;
    assert.deepEqual(order.filter(match).map((x) => x.sourceId), rows.filter(match).map((x) => x.id));
  }
  const lastAvailable = order.findLastIndex(available) + 1;
  const lastOccasional = order.findLastIndex((j) => j.uid !== uid) + 1;
  const hotBeforeOthers = order.slice(0, lastAvailable).filter((x) => x.uid === uid).length;
  summary.backlog.rounds.push({ round, fault, frequent: uid, availableMs, allMs,
    lastAvailable, lastOccasional, hotBeforeOthers, sentBeforeRestore, readyAfterRestoreMs, firstRestoredMs });
  if (summary.backlog.rounds.length > 256) summary.backlog.rounds.shift();
  assert.ok(hotBeforeOthers <= 2, 'one conversation delayed an available sender');
  if (blocked === uid) assert.equal(sentBeforeRestore, 5);
  if (fault === 'pendingRestart') {
    for (const j of queue) {
      const repeated = await api(j.path, j.body);
      assert.equal(repeated.state, 'sent');
      assert.equal(repeated.id, j.id);
      summary.refusedDuplicateSubmissions++;
    }
    assert.equal((await inspect()).length, queue.length);
  }
}
