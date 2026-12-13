// Replay the three extended, synthetic switch probes offline. The release
// manifest authenticates each result and the separately tested reentry build.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const timingFiles = [
  'current-packaged-long-msaa.json',
  'current-packaged-keep-pane.json',
  'current-packaged-slow-title.json',
];

function checkEnvironment(run, reference) {
  assert.equal(run.result, 'pass');
  assert.deepEqual(run.errors, []);
  assert.ok(!run.running && !run.failureState);
  assert.equal(run.version, reference.version);
  for (const key of ['workerSHA256', 'nodeSHA256', 'coreSHA256']) {
    assert.match(reference[key], /^[a-f0-9]{64}$/);
    assert.equal(run[key], reference[key], key);
  }
  for (const key of ['isolated', 'packaged', 'syntheticWindow', 'verifiedStorage']) assert.equal(run[key], true);
  for (const key of ['overlappingBursts', 'quiet', 'crashBoundaries']) assert.equal(run[key], false);
}

export function legacyFrames(version) {
  return /^0\.4\.(?:\d|10)$/.test(version);
}

export function checkFrameSkips(run, maxFrames, requirePartial = true) {
  assert.ok(Number.isSafeInteger(run.switches) && run.switches > 0 && run.msaa);
  const { staleSkips, skipsByFrame } = run.msaa;
  assert.ok(Number.isSafeInteger(staleSkips) && staleSkips >= (requirePartial ? 1 : 0));
  if (legacyFrames(run.version)) {
    assert.ok(staleSkips <= 4 * run.switches);
    return;
  }
  assert.ok(Array.isArray(skipsByFrame) && skipsByFrame.length === 5);
  assert.ok(skipsByFrame.every((n, i) => Number.isSafeInteger(n) && n >= 0 && n <= (i < maxFrames ? run.switches : 0)));
  assert.equal(skipsByFrame.reduce((a, b) => a + b, 0), staleSkips);
  if (requirePartial) assert.ok(skipsByFrame[0] > 0, 'first-paint rejection was not exercised');
}

export function checkTitleTiming(run, reference) {
  assert.equal(run.suite, 'six-sender delayed selection probe');
  checkEnvironment(run, reference);
  assert.equal(run.nativeMsaa, true);
  assert.equal(run.titleFrameDelayMs, 360);
  assert.equal(run.staleFrameDelayMs, undefined);
  assert.equal(run.requestedRounds, 4);
  assert.equal(run.requestedSeconds, 0);
  assert.equal(run.intervalSeconds, 0);
  assert.equal(run.restartEvery, 2);
  assert.equal(run.restarts, 1);
  assert.equal(run.completed, 4);
  assert.equal(run.dualLayoutRounds, 4);
  assert.deepEqual(run.recoveries, { delayedSelection: 4 });
  for (const key of ['testCode', 'received', 'confirmed', 'keyboardBatches', 'clicks']) assert.equal(run[key], 24, key);
  for (const key of ['http', 'onebot', 'duplicateIncoming', 'remainingDraftMarkers']) assert.equal(run[key], 0, key);
  assert.ok(Number.isSafeInteger(run.switches) && run.switches >= 20);
  assert.ok(run.historyFrames.flat > 0 && run.historyFrames.wrapped > 0);
  assert.ok(run.msaa.captures >= 96 && run.msaa.objects > run.msaa.captures);
  checkFrameSkips(run, 4);
  assert.ok(Array.isArray(run.titleTimings) && run.titleTimings.length === 4);
  let longestInboundMs = 0, longestMs = 0;
  for (const [index, sample] of run.titleTimings.entries()) {
    assert.equal(sample.round, index + 1);
    assert.ok(Number.isSafeInteger(sample.inboundMs) && sample.inboundMs > 0 && sample.inboundMs < 35_000);
    assert.ok(Number.isSafeInteger(sample.confirmedMs) && sample.confirmedMs >= sample.inboundMs &&
      sample.confirmedMs < sample.inboundMs + 35_000);
    longestInboundMs = Math.max(longestInboundMs, sample.inboundMs);
    longestMs = Math.max(longestMs, sample.confirmedMs);
  }
  return { confirmed: run.confirmed, longestInboundMs, longestMs };
}

export function checkSwitchTiming(run, reference, keepPane) {
  assert.equal(run.suite, 'six-sender delayed history probe');
  checkEnvironment(run, reference);
  assert.equal(run.nativeMsaa, !keepPane);
  assert.equal(run.keepPane, keepPane);
  assert.equal(run.staleFrameDelayMs, keepPane ? 180 : 550);
  assert.equal(run.requestedRounds, 12);
  assert.equal(run.requestedSeconds, 0);
  assert.equal(run.intervalSeconds, 0);
  assert.equal(run.restartEvery, 6);
  assert.equal(run.restarts, 1);
  assert.equal(run.completed, 12);
  assert.equal(run.dualLayoutRounds, 12);
  assert.deepEqual(run.recoveries, { slowHistory: 12 });
  for (const key of ['onebot', 'received', 'confirmed', 'keyboardBatches', 'clicks']) assert.equal(run[key], 72, key);
  for (const key of ['http', 'testCode', 'duplicateIncoming', 'remainingDraftMarkers']) assert.equal(run[key], 0, key);
  assert.ok(Number.isSafeInteger(run.switches) && run.switches >= 60);
  assert.ok(run.historyFrames.flat > 0 && run.historyFrames.wrapped > 0);
  if (!keepPane) {
    assert.ok(run.msaa.captures >= 360 && run.msaa.objects > run.msaa.captures);
    assert.ok(run.msaa.maxNodes >= 100 && run.msaa.maxCaptureMs > 0);
    checkFrameSkips(run, 5);
  }
  assert.ok(Array.isArray(run.timings) && run.timings.length === 12);
  for (const [index, item] of run.timings.entries()) {
    assert.equal(item.round, index + 1);
    assert.ok(Number.isSafeInteger(item.elapsed) && item.elapsed > 0 && item.elapsed < 45_000);
    assert.ok(Number.isSafeInteger(item.firstMs) && item.firstMs >= 0 && item.firstMs <= item.elapsed);
    if (keepPane) assert.equal(typeof item.matched, 'boolean');
    else assert.equal(item.matched, undefined);
  }
  assert.equal(run.maxActionWaitMs, Math.max(...run.timings.map((item) => item.elapsed)));
  assert.equal(run.lastProbe.round, 12);
  assert.equal(run.lastProbe.elapsed, run.timings.at(-1).elapsed);
  const first = run.timings.map((item) => item.firstMs).sort((a, b) => a - b);
  const matched = run.timings.filter((item) => item.matched).length;
  if (keepPane) assert.ok(matched > 0, 'the initially selected route was never served first');
  return {
    confirmed: run.confirmed,
    switches: run.switches,
    longestMs: run.maxActionWaitMs,
    medianFirstMs: (first[5] + first[6]) / 2,
    ...(keepPane ? { matched } : { staleSkips: run.msaa.staleSkips }),
  };
}

export async function readSwitchTimings(directory, proof) {
  async function read(file) {
    const bytes = await readFile(join(directory, file));
    if (proof) assert.equal(createHash('sha256').update(bytes).digest('hex'), proof.reports[file], file);
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  }
  const ref = await read('current-packaged-reentry.json');
  if (proof) assert.equal(ref.version, proof.version);
  const native = checkSwitchTiming(await read(timingFiles[0]), ref, false);
  const kept = checkSwitchTiming(await read(timingFiles[1]), ref, true);
  const title = checkTitleTiming(await read(timingFiles[2]), ref);
  if (proof) {
    assert.equal(proof.checks.longSwitchReplies, native.confirmed);
    assert.equal(proof.checks.idleSwitchReplies, kept.confirmed);
    assert.equal(proof.checks.delayedTitleReplies, title.confirmed);
    assert.equal(proof.checks.invalidSwitchProbesRejected, legacyFrames(ref.version) ? 32 : 37);
    assert.equal(proof.checks.skippedStaleFrames, native.staleSkips);
  }
  return { version: ref.version, native, kept, title };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , directory, receipt] = process.argv;
  assert.ok(directory, 'Specify an extracted test report directory');
  if (receipt) assert.ok(['visible-validation.json', 'migration-validation.json'].includes(receipt));
  const proof = receipt ? JSON.parse((await readFile(join(directory, receipt), 'utf8')).replace(/^\uFEFF/, '')) : null;
  console.log(JSON.stringify(await readSwitchTimings(directory, proof)));
}
