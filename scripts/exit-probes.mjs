// Validate package evidence, including the failed-to-write path. A desktop
// receipt alone must never be presented as a delivered WebSocket result.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const exitFile = 'current-packaged-exit-race.json';
const botFile = 'current-packaged-visible-astrbot.json';

function common(run, ref, count) {
  for (const k of ['isolated', 'packaged', 'syntheticWindow']) assert.equal(run[k], true, k);
  for (const k of ['workerSHA256', 'coreSHA256', 'nodeSHA256']) {
    assert.match(ref[k], /^[a-f0-9]{64}$/);
    assert.equal(run[k], ref[k], k);
  }
  assert.equal(run.version, ref.version);
  assert.ok(!run.error && Number.isFinite(Date.parse(run.finished)));
  assert.equal(run.restarts, 2);
  assert.equal(run.passed.length, count);
  for (const k of ['received', 'uniqueReceipts', 'clicks', 'inputs']) assert.equal(run[k], count, k);
  for (const k of ['pending', 'working', 'unknown']) assert.equal(run[k], 0, k);
  assert.equal(run.cleanCoreExits.length, 3);
  for (const e of run.cleanCoreExits) {
    assert.deepEqual([e.exitCode, e.starts, e.pulsed], [0, 1, true]);
    assert.ok(Number.isSafeInteger(e.elapsedMs) && e.elapsedMs >= 0 && e.elapsedMs < 3500);
  }
}
export function checkExitRace(run, ref) {
  common(run, ref, 3);
  assert.equal(run.suite, 'Windows tray exit after click, result delivery and reconciliation');
  assert.equal(run.confirmed, 3);
  assert.equal(run.resultFrames, 2);
  assert.equal(run.workerInterruptedAfterClick, true);
  assert.equal(run.lateBodyStatus, 503);
  assert.equal(run.unfinishedBodyClosed, true);
  assert.deepEqual(run.attempts, [1, 1, 1]);
  assert.deepEqual(run.held, [null, 2, null]);
  const [normalMs, timedOutMs] = run.cleanCoreExits.map((e) => e.elapsedMs);
  assert.ok(normalMs >= 195 && timedOutMs >= 1800);
  assert.deepEqual(run.exits, [
    { uid: 1, state: 'sent', held: false, elapsedMs: normalMs, resultCount: 1, refused: 503 },
    { uid: 2, state: 'working', held: true, elapsedMs: timedOutMs, resultCount: 1 },
  ]);
  return { confirmed: run.confirmed, normalMs, timedOutMs };
}
export function checkBotExit(run, ref) {
  common(run, ref, 6);
  assert.equal(run.modelCalls, 6);
  assert.deepEqual(run.repliesPerSender, [2, 2, 2]);
  assert.deepEqual(run.writesBeforeRestart.map((x) => x.confirmed), [3, 6]);
  for (const point of run.writesBeforeRestart) {
    assert.deepEqual([point.waitMs, point.remaining], [0, 0]);
    assert.ok(Number.isSafeInteger(point.inFlight) && point.inFlight >= 0 && point.inFlight <= 3);
  }
  return run.cleanCoreExits.length;
}
export async function readExitProbes(dir, proof, withBot = false) {
  async function read(file) {
    const bytes = await readFile(join(dir, file));
    if (proof) assert.equal(createHash('sha256').update(bytes).digest('hex'), proof.reports[file], file);
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  }
  const ref = await read('current-packaged-reentry.json');
  if (proof) {
    assert.equal(ref.version, proof.version);
    assert.equal(typeof proof.checks.visibleAstrbot, 'boolean');
    withBot = proof.checks.visibleAstrbot;
    assert.equal(withBot, botFile in proof.reports);
    assert.ok(Number.isSafeInteger(proof.checks.nodeTestsPassed) && proof.checks.nodeTestsPassed >= 77);
    assert.ok(Number.isSafeInteger(proof.checks.exitProbeChecks) && proof.checks.exitProbeChecks >= 28);
  }
  const race = checkExitRace(await read(exitFile), ref);
  const botExits = withBot ? checkBotExit(await read(botFile), ref) : 0;
  if (proof) {
    assert.equal(proof.checks[exitFile], 3);
    assert.equal(proof.checks.exitRaceConfirmed, race.confirmed);
    assert.equal(proof.checks.cleanBotExits, botExits);
  }
  return { version: ref.version, ...race, botExits };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , dir, mode] = process.argv;
  assert.ok(dir && ['--core', '--bot', 'visible-validation.json', 'migration-validation.json'].includes(mode));
  const proof = mode.endsWith('.json')
    ? JSON.parse((await readFile(join(dir, mode), 'utf8')).replace(/^\uFEFF/, ''))
    : null;
  console.log(JSON.stringify(await readExitProbes(dir, proof, mode === '--bot')));
}
