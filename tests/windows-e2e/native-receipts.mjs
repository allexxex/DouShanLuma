// Identity checks for the isolated rolling WinForms fixture. Keep the raw IDs
// only in the test process. Successful reports contain counts, never chat data.
import assert from 'node:assert/strict';

export const nativeDeadlineMs = 55_000;

export function checkedElapsed(start, end) {
  const elapsed = Math.ceil(end - start);
  if (elapsed > nativeDeadlineMs) throw Error('Four replies not confirmed before timeout');
  assert.ok(Number.isSafeInteger(elapsed) && elapsed >= 0, 'Invalid native clock');
  return elapsed;
}

// Observe the four thresholds in the existing polling loop. Timestamps
// are upper bounds, not server latencies. Do not write IDs, bodies or events.
export function observeNativeBatch(round) {
  const times = { round, polls: 0, maxPollGapMs: 0, inbound: [], events: [], jobs: [], sent: [], results: [] };
  let previous = 0;
  function note(series, count, ms) {
    assert.ok(Number.isSafeInteger(count) && count >= 0 && count <= 4);
    while (series.length < count) series.push(ms);
  }
  return {
    times,
    sample(ms, rows, eventCount, actionCount) {
      assert.ok(Number.isSafeInteger(ms) && ms >= previous);
      times.polls++;
      times.maxPollGapMs = Math.max(times.maxPollGapMs, ms - previous);
      previous = ms;
      note(times.inbound, rows.length, ms);
      note(times.events, eventCount, ms);
      note(times.jobs, rows.filter(row => row.jobId != null).length, ms);
      note(times.sent, rows.filter(row => row.state === 'sent').length, ms);
      note(times.results, actionCount, ms);
    },
  };
}

export function actionReplies(wire) {
  return wire.filter((m) => Object.hasOwn(m, 'echo'));
}

export function checkReceiptIds(rows, chats, wire) {
  assert.equal(rows.length, 4, 'Expected two messages per sender');
  const responses = actionReplies(wire);
  assert.equal(responses.length, rows.length, 'Missing or duplicate OneBot result');
  assert.equal(new Set(responses.map((m) => m.echo)).size, 4, 'Repeated OneBot echo');
  const keys = ['id', 'sourceNative', 'jobId', 'outgoing', 'receiptNative'];
  for (const field of keys)
    assert.equal(new Set(rows.map((row) => row[field])).size, 4, 'Repeated ' + field);
  for (const sender of ['A', 'B']) {
    const owned = rows.filter((row) => row.sender === sender);
    assert.equal(owned.length, 2, 'Wrong native sender');
    const inbound = chats[sender].filter((bubble) => !bubble.out).slice(-2);
    const outbound = chats[sender].filter((bubble) => bubble.out).slice(-2);
    for (const [i, row] of owned.entries()) {
      for (const id of [row.id, row.jobId, row.outgoing])
        assert.ok(Number.isSafeInteger(id) && id > 0, 'Invalid local ID');
      for (const id of [row.sourceNative, row.receiptNative]) assert.match(id, /^[1-9][0-9]*$/);
      assert.equal(row.conversation, sender, 'Wrong native conversation');
      assert.equal(row.sourceNative, inbound[i]?.id, 'Mismatched window input ID');
      assert.equal(row.receiptNative, outbound[i]?.id, 'Mismatched window reply ID');
      assert.notEqual(row.receiptNative, row.sourceNative, 'Reply used the input ID');
      const response = responses.find((m) => m.echo === 'reply-' + row.id);
      assert.equal(response?.status, 'ok', 'Unconfirmed OneBot action');
      assert.equal(response.retcode, 0, 'Failed OneBot action');
      assert.equal(response.data?.message_id, row.outgoing, 'Wrong OneBot outgoing ID');
    }
  }
}

// Re-open both stores after EVERY restart. A contact recreated under a new
// local ID, a changed source, or a swapped reply cannot pass on totals alone.
export function verifyPersistedIds(recorded, reread, attempts) {
  assert.equal(reread.length, recorded.length, 'Stored inbound count changed');
  assert.equal(attempts.length, recorded.length, 'Stored attempt count changed');
  const byJob = new Map(attempts.map((attempt) => [attempt.id, attempt]));
  assert.equal(byJob.size, recorded.length, 'Duplicate attempt ID');
  for (const [i, row] of reread.entries()) {
    // node:sqlite uses objects with null prototypes for both reads.
    assert.deepEqual(row, recorded[i], 'Stored receipt changed');
    const attempt = byJob.get(row.jobId);
    assert.ok(attempt && byJob.delete(row.jobId), 'Attempt missing or reused');
    const job = JSON.parse(attempt.job);
    const result = JSON.parse(attempt.result);
    assert.equal(job.id, row.jobId, 'Worker task ID changed');
    assert.equal(job.account, row.account, 'Worker account changed');
    assert.equal(job.contact, row.sender, 'Worker contact changed');
    assert.equal(job.conversation, row.conversation, 'Worker route changed');
    assert.equal(job.sourceNativeId, row.sourceNative, 'Worker source ID changed');
    assert.equal(job.text, row.answer, 'Worker reply changed');
    assert.equal(result?.state, 'sent', 'Worker attempt not confirmed');
    assert.equal(result.nativeId, row.receiptNative, 'Worker receipt ID changed');
  }
  return recorded.length;
}
