// Optional observation of one already authorized, selected private conversation.
// No interaction with the client, the tray or a bot. Neither the contact, the
// labels nor the message identifiers may be written to the report or console.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { publishSnapshot } from './publish-snapshot.mjs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';

const { values } = parseArgs({
  options: {
    seconds: { type: 'string', default: '300' },
    interval: { type: 'string', default: '60' },
    tag: { type: 'string', default: String(Date.now()) },
    'include-minimized': { type: 'boolean', default: false },
  },
});
const seconds = Number(values.seconds);
const interval = Number(values.interval);
if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400 ||
    !Number.isSafeInteger(interval) || interval < 30 || interval > 900 || !/^[a-zA-Z0-9_-]{1,36}$/.test(values.tag)) {
  throw Error('Invalid observation parameters');
}
const { DSL_PRESENCE_ONLY, DSL_VERIFY_TITLE, DSL_VERIFY_CONTACT, DSL_PACKAGE, DSL_E2E_BIN, DOTNET_ROOT } = process.env;
if (DSL_PRESENCE_ONLY !== '1' || !DSL_VERIFY_TITLE || !DSL_VERIFY_CONTACT || !DSL_PACKAGE || !DSL_E2E_BIN || !DOTNET_ROOT) {
  throw Error('Requires an explicitly selected single binding and a separate packaged diagnostic directory');
}
assert.notEqual(resolve(DSL_PACKAGE), resolve(DSL_E2E_BIN));
const digest = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');
const reader = join(DSL_E2E_BIN, 'DouShanLuma.VisibleTests.dll');
const worker = join(DSL_E2E_BIN, 'DouShanLuma.Agent.dll');
const { version } = JSON.parse((await readFile(join(DSL_PACKAGE, 'build-info.json'), 'utf8')).replace(/^\uFEFF/, ''));
assert.match(version, /^\d+\.\d+\.\d+$/);
const workerSHA256 = await digest(join(DSL_PACKAGE, 'DouShanLuma.Agent.dll'));
const diagnosticSHA256 = await digest(reader);
const child = promisify(execFile);
const destination = resolve('artifacts/tests');
await mkdir(destination, { recursive: true });
const file = join(destination, 'selected-' + values.tag + '.json');
const started = Date.now();
const result = {
  scope: 'Read-only visible history and ID checks for a single approved contact, no navigation or sending',
  version, workerSHA256, diagnosticSHA256, started: new Date(started).toISOString(),
  seconds, interval, samples: 0, verified: 0, rechecked: 0, recovered: 0, unavailable: 0,
  includeMinimized: values['include-minimized'], verifiedMinimized: 0, verifiedVisible: 0,
  foregroundChanged: 0, firstIssues: Object.create(null), unresolved: Object.create(null),
  maxProbeMs: 0, maxGapMs: 0, finished: false,
};
await writeFile(file, JSON.stringify(result), { flag: 'wx' });
let stopped = false;
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { stopped = true; });
const terminal = new Set(['single_approved_binding_required', 'approval_required', 'unsupported_version']);
async function inspect() {
  if (await digest(worker) !== workerSHA256 || await digest(reader) !== diagnosticSHA256) {
    throw Error('Reader component changed');
  }
  const began = Date.now();
  let raw;
  try {
    raw = await child(join(DOTNET_ROOT, 'dotnet.exe'), [reader, values['include-minimized'] ? '--sample-with-minimized' : '--sample-only'], {
      windowsHide: true, encoding: 'utf8', timeout: 20_000, maxBuffer: 4096,
    });
  } catch (error) {
    if (error.killed) return 'probe_timeout';
    if (error.code === 2) {
      try {
        const reason = JSON.parse(error.stderr).reason;
        if (typeof reason === 'string' && /^[a-z_]{1,64}$/.test(reason)) return reason;
      } catch { /* Never emit a child error string. */ }
    }
    return 'probe_unavailable';
  } finally {
    result.maxProbeMs = Math.max(result.maxProbeMs, Date.now() - began);
  }
  let frame;
  try { frame = JSON.parse(raw.stdout); } catch { throw Error('Invalid diagnostic result'); }
  const proof = frame.resume;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(frame.version) || typeof frame.foregroundUnchanged !== 'boolean' ||
      !proof || !Number.isSafeInteger(proof.distinctIds) || proof.distinctIds <= 0 ||
      proof.distinctIds !== proof.matchedInbound || !Number.isSafeInteger(proof.tailLength) ||
      proof.tailLength < 2 || proof.newMessages !== 0) return 'unverified_checkpoint';
  if (values['include-minimized'] && typeof frame.minimized !== 'boolean') return 'unverified_visibility';
  if (!values['include-minimized'] && frame.minimized) return 'visible_window_minimized';
  if (!frame.foregroundUnchanged) result.foregroundChanged++;
  result.clientVersion ??= frame.version;
  if (result.clientVersion !== frame.version) return 'unsupported_version';
  result.minMatched = Math.min(result.minMatched ?? Infinity, proof.matchedInbound);
  result.maxMatched = Math.max(result.maxMatched ?? 0, proof.matchedInbound);
  if (frame.minimized) result.verifiedMinimized++;
  else result.verifiedVisible++;
  return null;
}
async function save() {
  const now = Date.now();
  result.updated = new Date(now).toISOString();
  result.wallSeconds = Math.floor((now - started) / 1000);
  await writeFile(file + '.tmp', JSON.stringify(result, null, 2) + '\n');
  await publishSnapshot(file + '.tmp', file);
}
let previous = started;
while (!stopped && Date.now() - started < seconds * 1000) {
  const now = Date.now();
  result.maxGapMs = Math.max(result.maxGapMs, now - previous);
  previous = now;
  let issue = await inspect();
  result.samples++;
  if (issue) {
    result.firstIssues[issue] = (result.firstIssues[issue] || 0) + 1;
    if (!stopped && !terminal.has(issue)) {
      result.rechecked++;
      await delay(2000);
      issue = await inspect();
      if (!issue) result.recovered++;
    }
  }
  if (issue) {
    result.unavailable++;
    result.unresolved[issue] = (result.unresolved[issue] || 0) + 1;
    if (terminal.has(issue)) stopped = true;
  } else result.verified++;
  await save();
  const next = Math.min(started + seconds * 1000, now + interval * 1000);
  while (!stopped && Date.now() < next) await delay(Math.max(1, Math.min(5000, next - Date.now())));
}
result.finished = !stopped && Date.now() - started >= seconds * 1000;
assert.equal(result.samples, result.verified + result.unavailable);
assert.equal(result.verified, result.verifiedMinimized + result.verifiedVisible);
await save();
console.log(JSON.stringify(result));
if (!result.finished || !result.verified) process.exitCode = 2;
