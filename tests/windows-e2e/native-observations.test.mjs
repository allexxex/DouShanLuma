import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkedElapsed, nativeDeadlineMs, observeNativeBatch } from './native-receipts.mjs';

test('A single poll may cross multiple milestones. No body or identity is retained.', () => {
  const batch = observeNativeBatch(7);
  const received = { input: 'sensitive', sender: 'do-not-record', jobId: null };
  const ready = { ...received, jobId: 95041, state: 'working' };
  const sent = { ...ready, state: 'sent' };
  batch.sample(100, [received, received], 0, 0);
  batch.sample(320, [ready, sent, received], 3, 1);
  batch.sample(570, [sent, sent, ready, ready], 4, 1);
  batch.sample(2000, [sent, sent, sent, sent], 4, 4);
  assert.deepEqual(batch.times, {
    round: 7, polls: 4, maxPollGapMs: 1430,
    inbound: [100, 100, 320, 570], events: [320, 320, 320, 570],
    jobs: [320, 320, 570, 570], sent: [320, 570, 2000, 2000], results: [320, 2000, 2000, 2000],
  });
});

test('Missing results remain missing and late observations do not extend the batch deadline', () => {
  const batch = observeNativeBatch(3);
  batch.sample(1000, [{ jobId: 1 }], 1, 0);
  batch.sample(nativeDeadlineMs + 1, [{ jobId: 1, state: 'sent' }], 1, 0);
  assert.deepEqual(batch.times.jobs, [1000]);
  assert.deepEqual(batch.times.sent, [55001]);
  assert.deepEqual(batch.times.results, []);
  assert.throws(() => checkedElapsed(0, 55001), /timeout/);
});

test('Clock errors and extra results cannot extend the four-message traces', () => {
  const batch = observeNativeBatch(1);
  batch.sample(10, [], 0, 0);
  assert.throws(() => batch.sample(9, [], 0, 0));
  assert.throws(() => batch.sample(20, [], 4, 5));
  assert.deepEqual(batch.times.results, []);
});
