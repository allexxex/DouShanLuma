// Read only completed synthetic reports. All negative cases are in memory.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkSwitchTiming, checkTitleTiming, legacyFrames, readSwitchTimings, timingFiles } from '../../scripts/switch-probes.mjs';

const dir = process.argv[2];
assert.ok(dir, 'Expected the report directory from Test-Preview -ExtendedSwitches');
const read = async (name) => JSON.parse((await readFile(join(dir, name), 'utf8')).replace(/^\uFEFF/, ''));
const reference = await read('current-packaged-reentry.json');
const before = await readSwitchTimings(dir);
const native = await read(timingFiles[0]);
const kept = await read(timingFiles[1]);
const rejected = [];
for (const [name, update] of Object.entries({
  differentVersion: (r) => (r.version = '0.0.1'),
  staleWorker: (r) => (r.workerSHA256 = 'f'.repeat(64)),
  staleCore: (r) => (r.coreSHA256 = 'e'.repeat(64)),
  wrongNode: (r) => (r.nodeSHA256 = 'd'.repeat(64)),
  missingRestart: (r) => (r.restarts = 0),
  incompleteBatch: (r) => (r.completed = 11),
  skippedInput: (r) => --r.keyboardBatches,
  extraClick: (r) => ++r.clicks,
  repeatedEvent: (r) => ++r.duplicateIncoming,
  staleDraft: (r) => ++r.remainingDraftMarkers,
  unverifiedDatabase: (r) => (r.verifiedStorage = false),
  shortDelay: (r) => --r.staleFrameDelayMs,
  fakeNative: (r) => (r.nativeMsaa = false),
  noCaptures: (r) => (r.msaa.captures = 0),
  absentPartialCount: (r) => delete r.msaa.staleSkips,
  noStaleFrames: (r) => (r.msaa.staleSkips = 0),
  skippedFullRead: (r) => (r.msaa.staleSkips = 5 * r.switches + 1),
  ...(legacyFrames(reference.version) ? {} : {
    sixthFrame: (r) => r.msaa.skipsByFrame.push(0),
    tooManyFirst: (r) => {
      r.msaa.staleSkips += r.switches + 1 - r.msaa.skipsByFrame[0];
      r.msaa.skipsByFrame[0] = r.switches + 1;
    },
    invalidSum: (r) => --r.msaa.staleSkips,
    fractional: (r) => {
      r.msaa.skipsByFrame[0] += 0.5;
      r.msaa.skipsByFrame[1] -= 0.5;
    },
    noFirstPaint: (r) => {
      r.msaa.staleSkips -= r.msaa.skipsByFrame[0];
      r.msaa.skipsByFrame[0] = 0;
    },
  }),
  expired: (r) => (r.timings[4].elapsed = r.maxActionWaitMs = 45_000),
  fakeMaximum: (r) => --r.maxActionWaitMs,
  duplicateRound: (r) => (r.timings[6].round = 6),
  absentTiming: (r) => r.timings.pop(),
  invalidFirst: (r) => (r.timings[3].firstMs = r.timings[3].elapsed + 1),
  nonIsolated: (r) => (r.isolated = false),
})) {
  const copy = structuredClone(native);
  update(copy);
  assert.throws(() => checkSwitchTiming(copy, reference, false), { name: 'AssertionError' }, name);
  rejected.push(name);
}
const title = await read(timingFiles[2]);
for (const [name, update] of Object.entries({
  missedTitle: (r) => (r.titleTimings[1].inboundMs = 35_000),
  missedTitleReceipt: (r) => (r.titleTimings[2].confirmedMs = r.titleTimings[2].inboundMs + 35_000),
  titleBypass: (r) => (r.titleFrameDelayMs = 0),
  titleNoRestart: (r) => (r.restarts = 0),
  titleNoStorage: (r) => (r.verifiedStorage = false),
  titleDuplicate: (r) => ++r.clicks,
})) {
  const sample = structuredClone(title);
  update(sample);
  assert.throws(() => checkTitleTiming(sample, reference), { name: 'AssertionError' }, name);
  rejected.push(name);
}
const missed = structuredClone(kept);
for (const sample of missed.timings) sample.matched = false;
assert.throws(() => checkSwitchTiming(missed, reference, true), { name: 'AssertionError' });
rejected.push('allMissed');
assert.throws(() => checkSwitchTiming(kept, reference, false), { name: 'AssertionError' });
rejected.push('swappedModes');
const hashes = { 'current-packaged-reentry.json': '0'.repeat(64) };
await assert.rejects(() => readSwitchTimings(dir, { reports: hashes }), { name: 'AssertionError' });
rejected.push('mismatchedManifest');
assert.deepEqual(await readSwitchTimings(dir), before);
console.log(JSON.stringify({ rejected, unchanged: true }));
