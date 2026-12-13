// Read-only local readiness sampler. No contact names, IDs, contents, URLs or credentials.
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { publishSnapshot } from './publish-snapshot.mjs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '17631' },
    seconds: { type: 'string', default: '3600' },
    interval: { type: 'string', default: '10' },
    tag: { type: 'string', default: String(Date.now()) },
  },
});
const port = Number(values.port),
  duration = Number(values.seconds),
  interval = Number(values.interval);
if (
  ![port, duration, interval].every(Number.isInteger) ||
  port < 1024 ||
  port > 65535 ||
  duration < 1 ||
  duration > 604800 ||
  interval < 1 ||
  interval > 300 ||
  !/^[a-zA-Z0-9_-]{1,48}$/.test(values.tag)
)
  throw Error('invalid local monitor arguments');
const directory = resolve('artifacts/tests');
await mkdir(directory, { recursive: true });
const file = resolve(directory, 'watch-' + values.tag + '.json');
if (await stat(file).catch(() => null)) throw Error('report exists, supply a fresh --tag');
const started = Date.now();
const report = {
  suite: 'read-only local readiness, no inbound traffic assumed',
  started: new Date(started).toISOString(),
  requestedSeconds: duration,
  intervalSeconds: interval,
  samples: 0,
  online: 0,
  offline: 0,
  durationsMs: {},
  maxGapMs: 0,
  unobservedMs: 0,
  maxRequestMs: 0,
  versions: [],
  transitions: [],
  maxPendingConfirmation: 0,
  maxFailed: 0,
  reachable: 0,
  reliabilitySamples: 0,
  heartbeatSamples: 0,
  maxHeartbeatAgeMs: 0,
  peakWorkerMB: 0,
  peakCoreMB: 0,
  maxCoreRestarts: 0,
  maxWorkerRestarts: 0,
  maxBacklog: 0,
  memory: [],
  modes: {},
};
let last,
  prior,
  stopped = false;
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => {
    stopped = true;
  });
const safe = (s) => (typeof s === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(s) ? s : 'other');
async function reliability(ts) {
  const response = await fetch('http://127.0.0.1:' + port + '/api/reliability', {
    signal: AbortSignal.timeout(3000),
    redirect: 'error',
  });
  if (!response.ok) return;
  const data = await response.json();
  if (!['ready', 'partial', 'passive', 'blocked', 'offline', 'receive_only'].includes(data.mode)) return;
  report.reliabilitySamples++;
  report.modes[data.mode] = (report.modes[data.mode] || 0) + 1;
  if (Number.isSafeInteger(data.heartbeatAgeMs) && data.heartbeatAgeMs >= 0) {
    report.heartbeatSamples++;
    report.maxHeartbeatAgeMs = Math.max(report.maxHeartbeatAgeMs, data.heartbeatAgeMs);
  }
  const number = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const workerMB = number(data.workerMemoryMB),
    coreMB = number(data.serviceMemoryMB);
  report.maxWorkerRestarts = Math.max(report.maxWorkerRestarts, number(data.workerRestarts));
  report.maxCoreRestarts = Math.max(report.maxCoreRestarts, number(data.coreRestarts));
  report.maxBacklog = Math.max(report.maxBacklog, number(data.pending) + number(data.working));
  report.peakWorkerMB = Math.max(report.peakWorkerMB, workerMB);
  report.peakCoreMB = Math.max(report.peakCoreMB, coreMB);
  const minutes = Math.floor((ts - started) / 60000);
  if (!report.memory.length || minutes >= report.memory.at(-1).minutes + 10) {
    report.memory.push({ minutes, workerMB, coreMB });
    if (report.memory.length > 288) report.memory.splice(1, 1);
  }
}
async function snapshot() {
  const ts = Date.now();
  let state = 'unreachable',
    details = [],
    online = false;
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/api/health', {
      signal: AbortSignal.timeout(3500),
      redirect: 'error',
    });
    if (response.ok) {
      const data = await response.json();
      if (!/^\d+\.\d+\.\d+$/.test(data.version) || !Array.isArray(data.chats))
        throw Error('unexpected service');
      online = data.online === true;
      report.reachable++;
      if (!report.versions.includes(data.version)) report.versions.push(data.version);
      state = data.agent ? safe(data.agent.detail) : 'agent_offline';
      details = [...new Set(data.chats.filter((c) => c.enabled).map((c) => safe(c.detail)))].sort();
      for (const [metric, field] of [
        ['maxPendingConfirmation', 'unknown'],
        ['maxFailed', 'failed'],
      ]) {
        if (Number.isSafeInteger(data.counts?.[field]))
          report[metric] = Math.max(report[metric], data.counts[field]);
      }
      await reliability(ts).catch(() => {});
    } else state = 'http_' + response.status;
  } catch {}
  const elapsed = Date.now() - ts;
  report.maxRequestMs = Math.max(report.maxRequestMs, elapsed);
  report.samples++;
  report[online ? 'online' : 'offline']++;
  const key = (online ? 'ready/' : 'not_ready/') + state;
  if (last !== undefined) {
    const gap = ts - last;
    report.maxGapMs = Math.max(report.maxGapMs, gap);
    const measured = Math.min(gap, interval * 1500);
    report.durationsMs[prior] = (report.durationsMs[prior] || 0) + measured;
    report.unobservedMs += gap - measured;
  }
  if (prior !== key || JSON.stringify(details) !== JSON.stringify(report.transitions.at(-1)?.details)) {
    report.transitions.push({ time: new Date(ts).toISOString(), state: key, details });
    if (report.transitions.length > 256) report.transitions.shift();
  }
  prior = key;
  last = ts;
  report.updated = new Date().toISOString();
  report.wallSeconds = Math.floor((ts - started) / 1000);
  report.finished = stopped || ts - started >= duration * 1000;
  report.stoppedEarly = stopped && ts - started < duration * 1000;
  await writeFile(file + '.tmp', JSON.stringify(report, null, 2) + '\n');
  await publishSnapshot(file + '.tmp', file);
}
for (;;) {
  await snapshot();
  if (report.finished) break;
  await delay(Math.max(10, Math.min(last + interval * 1000, started + duration * 1000) - Date.now()));
}
console.log(
  JSON.stringify({
    samples: report.samples,
    online: report.online,
    offline: report.offline,
    wallSeconds: report.wallSeconds,
  }),
);
