// A partially rendered sidebar is different from a single missing row.
// Exercise an empty pane and an independently verifiable active chat.
// In both cases the six labels stay visible in the MSAA tree.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function runSidebarGap({
  mode, order, names, command, api, until, cursor, readInputs, reply, delivered,
  dispatchReply, events, answers, confirmActions, runOnebot, runHttp, round, summary,
}) {
  assert.ok(summary.syntheticWindow && summary.isolated && summary.nativeMsaa);
  assert.equal(names.length, 6);
  const isBot = mode === 'onebot';
  const blank = (round - 1) % 4 < 2;
  const input = order.map((title) => ({ title, text: '同文 ' + round }));
  await command('in', { messages: input });
  const first = await readInputs(input);
  if (isBot) await until('all grants issued before sidebar loss', () => events.length === 6);
  const original = await command('sidebarReady', { value: false, blank });
  const activeUid = names.indexOf(original.open) + 1;
  assert.ok(activeUid);
  const independent = Number(!blank);
  const blocked = first.length - independent;
  const checked = async () => {
    const snapshot = await api('test');
    return snapshot.online === !blank &&
      snapshot.detail === (blank ? 'sidebar_unconfirmed' : 'visible_partial') &&
      snapshot.contacts.length === 6 && snapshot.contacts.every((c) =>
        !blank && c.uid === activeUid
          ? c.selected && c.writable && c.detail === 'visible_chat_ready'
          : !c.writable && c.detail === 'sidebar_unconfirmed');
  };
  await until('unverified rows blocked and only the validated active chat available', checked);
  const start = performance.now();
  const held = [];
  const actionsSentAt = Date.now();
  if (isBot) {
    for (const event of events.splice(0)) {
      const row = first.find((r) => r.id === event.message_id);
      assert.ok(row && row.uid === event.user_id && row.text === event.raw_message);
      dispatchReply(row);
    }
  } else {
    for (const row of first) {
      const path = 'messages/' + row.id + '/reply';
      const body = { uid: row.uid, text: reply(row) };
      const job = await api(path, body);
      if (blank || row.uid !== activeUid)
        assert.ok(job.replyDeferred && job.state === 'pending', 'Failed to defer an authorized reply');
      held.push({ path, body, id: job.id, uid: row.uid, source: row.id });
    }
  }
  const queued = async () => {
    assert.ok(answers.size <= independent, 'Unexpected OneBot outcome for a blocked person');
    const state = await api('reliability');
    assert.equal(state.unknown, 0);
    if (state.working || state.pending !== blocked) return false;
    if (isBot && !blank) {
      const active = first.find((row) => row.uid === activeUid);
      const response = answers.get('accept-' + active.id);
      if (!response) return false;
      assert.equal(response.status, 'ok');
    }
    return true;
  };
  await until('all unreached senders pending', queued);
  const pending = await api('inbox?after=' + cursor + '&limit=20');
  assert.deepEqual(pending.items.map((m) => [m.id, m.uid]), first.map((m) => [m.id, m.uid]));
  const jobs = pending.items.map((m) => m.jobId);
  assert.equal(new Set(jobs).size, 6);
  assert.ok(jobs.every((v) => Number.isSafeInteger(v) && v > 0));
  const active = await command('state');
  for (const key of ['inputs', 'clicks']) assert.equal(active[key], original[key] + independent);
  for (const key of ['switches', 'open']) assert.equal(active[key], original[key]);
  const secondBatch = input.toReversed();
  await command('in', { messages: secondBatch });
  if (!blank) {
    await until('active received during missing sidebar', async () => {
      const page = await api('inbox?after=' + first.at(-1).id);
      assert.ok(page.items.length <= 1);
      if (!page.items.length) return false;
      assert.equal(page.items[0].uid, activeUid);
      assert.equal(page.items[0].text, input[0].text);
      if (isBot && !events.length) return false;
      return true;
    });
  }
  // A real 15-second interval, no synthetic clock advancement or restarts.
  const gap = performance.now();
  let samples = 0;
  for (;;) {
    assert.ok(await checked(), 'Unstable sidebar appeared writable');
    assert.ok(await queued(), 'Unexpected change to the six pending jobs');
    const state = await command('state');
    for (const key of ['inputs', 'clicks', 'switches', 'open'])
      assert.equal(state[key], active[key], 'Unexpected desktop change while sidebar incomplete');
    const latest = (await api('inbox?after=' + first.at(-1).id)).items;
    assert.equal(latest.length, independent, 'Accepted hidden rows from a partial frame');
    if (independent) assert.equal(latest[0].uid, activeUid);
    assert.equal(events.length, isBot ? independent : 0);
    samples++;
    if (performance.now() - gap >= 15_000) break;
    await delay(1000);
  }
  const resumed = performance.now();
  await command('sidebarReady', { value: true });
  if (isBot) {
    await confirmActions(first, null, actionsSentAt);
  } else {
    const receipts = await until('deferred HTTP receipts', async () => {
      const states = await Promise.all(held.map((j) => api('outbox/' + j.id)));
      assert.ok(states.every((s) => !['unknown', 'failed'].includes(s.state)), 'Failed HTTP receipt');
      return states.every((s) => s.state === 'sent') && states;
    }, 60000);
    assert.ok(Date.now() - actionsSentAt <= 60_000, 'Receipt deadline including the pause');
    for (const [i, state] of receipts.entries()) {
      const j = held[i];
      assert.equal(j.id, jobs[i]);
      assert.equal(state.uid, j.uid);
      assert.equal(state.sourceId, j.source);
      delivered(state.outgoingId);
    }
    summary.http += receipts.length;
  }
  const releasedMs = Math.ceil(performance.now() - resumed);
  const second = await readInputs(secondBatch);
  assert.ok(second.every((m) => m.id > first.at(-1).id));
  await until('all six available again', async () => {
    const snapshot = await api('test');
    return snapshot.online && snapshot.contacts.length === 6 && snapshot.contacts.every((c) => c.writable);
  });
  if (isBot) await runOnebot(second, '');
  else await runHttp(second, '');
  const page = await api('inbox?after=' + cursor + '&limit=20');
  assert.deepEqual(page.items.map((m) => [m.id, m.uid]), [...first, ...second].map((m) => [m.id, m.uid]));
  assert.deepEqual(page.items.slice(0, 6).map((m) => m.jobId), jobs);
  assert.equal(new Set(page.items.map((m) => m.jobId)).size, 12);
  const sent = await Promise.all(page.items.map((m) => api('outbox/' + m.jobId)));
  const receipts = new Set();
  for (const [i, task] of sent.entries()) {
    const row = page.items[i];
    assert.equal(task.state, 'sent');
    assert.equal(task.uid, row.uid);
    assert.equal(task.sourceId, row.id);
    assert.equal(task.attempts, 1);
    receipts.add(task.outgoingId);
  }
  assert.equal(receipts.size, 12);
  const final = await command('state');
  assert.equal(final.inputs - original.inputs, 12);
  assert.equal(final.clicks - original.clicks, 12);
  assert.ok(final.switches > original.switches);
  summary.sidebarGaps.push({
    round, mode, samples, blank, queued: blocked, activeConfirmed: independent, later: second.length, uniqueReceipts: receipts.size,
    blockedMs: Math.floor(resumed - start), sameTextMs: Math.floor(resumed - gap),
    releasedMs, allConfirmedMs: Math.ceil(performance.now() - resumed),
    blockedInput: 0, blockedClick: 0, blockedSwitches: 0,
  });
}
