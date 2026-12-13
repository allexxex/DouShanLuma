import test from 'node:test';
import assert from 'node:assert/strict';
import { historyFrames } from './desktop-astrbot-soak.mjs';

test('final checkpoint retains both layouts when the last drain returns only wrapped rows', () => {
  const observe = historyFrames();
  assert.deepEqual(observe({ flat: 2, wrapped: 3, captures: 6 }), { flat: 2, wrapped: 3, captures: 6 });
  assert.deepEqual(observe({ flat: 0, wrapped: 2, captures: 9 }), { flat: 2, wrapped: 5, captures: 9 });
  assert.deepEqual(observe({ flat: 0, wrapped: 0, captures: 9 }), { flat: 2, wrapped: 5, captures: 9 });
});

test('one layout alone never supplies proof of two and another worker starts at zero', () => {
  const observe = historyFrames();
  assert.equal(observe({ flat: 0, wrapped: 3, captures: 3 }).flat, 0);
  assert.equal(observe({ flat: 0, wrapped: 2, captures: 5 }).flat, 0);
  assert.deepEqual(historyFrames()({ flat: 1, wrapped: 0, captures: 1 }), { flat: 1, wrapped: 0, captures: 1 });
});

test('reject a reset, double-count or malformed frame observation', () => {
  const observe = historyFrames();
  observe({ flat: 2, wrapped: 3, captures: 6 });
  for (const sample of [
    { flat: 0, wrapped: 0, captures: 2 }, { flat: 1, wrapped: 2, captures: 8 },
    { flat: -1, wrapped: 2, captures: 9 }, { flat: 0.2, wrapped: 1, captures: 9 }, { wrapped: 1, captures: 9 },
  ]) assert.throws(() => observe(sample));
});
