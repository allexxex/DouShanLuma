// Render the aggregate output of Verify-Endurance.ps1. No private data, CDN,
// browser JavaScript or live API requests. Do not turn partial runs green.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { checkFrameSkips, readSwitchTimings, timingFiles } from './switch-probes.mjs';
import { readExitProbes, exitFile } from './exit-probes.mjs';

const { values } = parseArgs({
  options: {
    input: { type: 'string', default: 'artifacts/tests/endurance-validation.json' },
    preview: { type: 'boolean', default: false },
    release: { type: 'boolean', default: false },
    'synthetic-only': { type: 'boolean', default: false },
  },
});
const path = resolve(values.input);
assert.match(basename(path), /^[a-zA-Z0-9_.-]+\.json$/);
const data = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
const live = data.localHealth;
assert.match(data.version, /^\d+\.\d+\.\d+$/);
assert.match(data.runtimeSha256, /^[0-9a-f]{64}$/);
assert.equal(data.result, values.preview ? 'incomplete' : 'verified');
const isolated = values['synthetic-only'];
assert.ok(data.native && data.runs?.msaa, 'Use -WithMsaa -WithNative');
if (isolated) {
  assert.equal(data.observedLocalHealth, false);
  assert.equal(live, null);
  assert.ok(!Object.keys(data.reports).some(name => name.startsWith('watch-')));
} else {
  assert.ok(live && data.observedLocalHealth !== false, 'Use -WithLocalHealth or explicitly pass --synthetic-only');
}
const cases = [
  ['continuous', '六人交替来信', '机器人、本机接口及测试码轮换，运行期间不主动重启。'],
  ['msaa', '六人原生控件', '读取 Windows 辅助功能树，核对切回后的标题、历史和输入位置。'],
  ['native', '双人桌面窗口', '托盘驱动两个模拟私聊，切换中插入第 4 条来信，滚动历史并重启。'],
  ['overlap', '来信与回复交错', '前一批回复没结束时插入新来信，核对每一条的会话归属。'],
  ['quiet', '静默来信补收', '无角标、无新时间且正文相同。桌面空闲后才逐人复查。'],
  ['cuts', '进程中断恢复', '在输入后或点击后中断工作进程和本机服务，再核对出站记录。'],
];
const [major, minor, patch] = data.version.split('.').map(Number);
const requireBothLayouts = major > 0 || minor > 4 || (minor === 4 && patch >= 5);
const requireDelayed = major > 0 || minor > 4 || (minor === 4 && patch >= 6);
const requireNativeDelay = major > 0 || minor > 4 || (minor === 4 && patch >= 7);
const requireNativeIds = major > 0 || minor > 4 || (minor === 4 && patch >= 9);
const requireFrameCounts = major > 0 || minor > 4 || (minor === 4 && patch >= 11);
const rows = cases.map(([key, name, hint]) => {
  const item = key === 'native' ? data.native : data.runs[key];
  assert.ok(item, 'missing scenario ' + key);
  assert.ok(['pass','running','not_started','not_ready'].includes(item.state));
  const passed = item.state === 'pass';
  if (requireBothLayouts && key !== 'native' && (passed || item.state === 'running')) {
    assert.equal(item.dualLayoutRounds, item.rounds);
    for (const kind of ['flat', 'wrapped']) {
      const count = item.historyFrames?.[kind];
      assert.ok(Number.isSafeInteger(count) && count >= item.rounds, 'missing layout ' + kind);
    }
  }
  if (!values.preview) assert.ok(passed);
  if (passed) {
    assert.ok(item.confirmed > 0 && item.rounds > 0 && item.seconds > 0);
    assert.equal(item.received, item.confirmed);
    assert.equal(item.clicks, item.confirmed);
    if (key !== 'native') {
      assert.equal(item.inputs, item.confirmed);
      assert.equal(item.duplicates, 0);
      assert.equal(item.storageVerified, true);
    } else if (requireNativeIds) {
      assert.equal(item.storageVerified, true);
      assert.equal(item.draftMarkers, 0);
      assert.equal(item.deadlineMs, 55000);
      assert.ok(item.roundMs.max > 0 && item.roundMs.max <= item.deadlineMs);
      assert.equal(item.checkedReceiptIds, item.confirmed);
      assert.equal(item.finalReceiptReads, item.confirmed);
      assert.equal(item.restartsVerified, item.trayRestarts);
      assert.ok(Number.isSafeInteger(item.priorReceiptReads) && item.priorReceiptReads >= 0);
    }
  }
  return { ...item, key, name, hint, passed };
});
const completed = rows.filter((r) => r.passed);
const sum = (set, key) => set.reduce((n, r) => n + (r[key] || 0), 0);
assert.equal(sum(completed, 'confirmed'), data.completedSyntheticReplies);
if (live) {
  assert.equal(sum(Object.entries(live.modes).map(([, count]) => ({ count })), 'count'), live.reliabilitySamples);
  assert.ok(live.agentHeartbeats <= live.reliabilitySamples && live.reliabilitySamples <= live.reachable);
  assert.ok(live.reachable <= live.samples && live.samples > 0);
}
if (!values.preview) {
  if (live) assert.equal(live.finished, true);
  assert.equal(Object.keys(data.reports).length, (isolated ? 6 : 7) + Number(Boolean(data.modelSoak)));
  assert.equal(Object.keys(data.reports).filter(f => f.startsWith('astrbot-')).length, Number(Boolean(data.modelSoak)));
  assert.equal(Object.keys(data.reports).filter(f => f.startsWith('watch-')).length, isolated ? 0 : 1);
  assert.equal(Object.keys(data.reports).filter(f => f.startsWith('native-')).length, 1);
  for (const kind of ['continuous','overlap','quiet','cuts','msaa']) {
    assert.equal(Object.keys(data.reports).filter(f => f.startsWith('endurance-') && f.endsWith('-' + kind + '.json')).length, 1);
  }
  for (const [file, digest] of Object.entries(data.reports)) {
    assert.match(file, /^(?:endurance|watch|native|astrbot)-[a-zA-Z0-9_-]+\.json$/);
    const blob = await readFile(join(dirname(path), file));
    assert.equal(createHash('sha256').update(blob).digest('hex'), digest, 'mismatched evidence ' + file);
    if (file.endsWith('-msaa.json') && file.startsWith('endurance-') && requireFrameCounts) {
      const raw = JSON.parse(blob);
      assert.equal(raw.result, 'pass');
      assert.equal(raw.version, data.version);
      assert.equal(raw.nativeMsaa, true);
      assert.equal(raw.switches, data.runs.msaa.switches);
      assert.deepEqual(raw.msaa, data.runs.msaa.msaa);
      checkFrameSkips(raw, 5, false);
    }
    if (file.startsWith('native-') && requireNativeIds) {
      const raw = JSON.parse(blob);
      assert.equal(raw.result, 'pass');
      assert.equal(raw.version, data.version);
      for (const key of ['confirmed', 'received', 'clicks', 'checkedReceiptIds', 'finalReceiptReads',
        'restartsVerified', 'priorReceiptReads', 'trayRestarts', 'deadlineMs', 'roundMs'])
        assert.deepEqual(data.native[key], raw[key], 'mismatched native field ' + key);
      assert.equal(raw.verifiedStorage, true);
      assert.equal(raw.remainingDraftMarkers, 0);
      assert.equal(raw.completed * 4, raw.confirmed);
      if (requireFrameCounts) {
        assert.equal(raw.slowestBatch?.durationMs, raw.roundMs.max);
        assert.deepEqual(raw.slowestBatch, data.native.slowestBatch);
      }
      assert.equal(raw.completed, data.native.rounds);
      assert.equal(raw.priorReceiptReads, 2 * raw.restartEvery * raw.trayRestarts * (raw.trayRestarts + 1));
    }
  }
}
function n(v) {
  assert.ok(Number.isFinite(v) && v >= 0);
  return v.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}
function elapsed(seconds) {
  if (seconds == null) return '等待中';
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds % 3600 / 60);
  return (h ? n(h) + ' 小时 ' : '') + n(m) + ' 分 ' + n(Math.floor(seconds % 60)) + ' 秒';
}
function stamp(v) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(new Date(v));
}
const preview = values.preview;
const active = rows.filter(r => r.state === 'running').length;
const waiting = rows.length - active - completed.length;
const stage = preview ? [
  active && n(active) + ' 组进行中',
  completed.length && n(completed.length) + ' 组已通过',
  waiting && n(waiting) + ' 组待启动',
].filter(Boolean).join(' · ') : '已通过 ' + n(completed.length) + ' 组，共 6 组';
const observations = rows.map((row) => Date.parse(row.updated ?? row.end)).filter(Number.isFinite);
const latest = preview && observations.length ? ' · 最后记录 ' + stamp(Math.max(...observations)) + '（上海）' : '';
const longest = Math.max(...rows.map((r) => r.seconds ?? 0), 1);
// Four equal intervals. Minute-scale trials should not share a four-hour axis.
const stepSeconds = [15, 30, 60, 120, 300, 420, 600, 900, 1800, 3600].find((step) => longest <= step * 4)
  ?? Math.ceil(longest / 14400) * 3600;
const tick = (i) => stepSeconds < 60 ? n(i * stepSeconds) + ' 秒'
  : stepSeconds < 3600 ? n(i * stepSeconds / 60) + ' 分' : n(i * stepSeconds / 3600) + ' 小时';
const width = (part, total) => n(Math.min(100, (part * 100) / Math.max(1, total))) + '%';
const timing = (v) => v == null ? '—' : n(v / 1000) + ' 秒';
const field = (key, value) => `<div class="stat"><dt>${key}</dt><dd>${value}</dd></div>`;
function desktopSection(live) {
  if (!live) return {
    scope: '隔离环境 · 仅模拟会话',
    card: `<section class="hero live">
      <p class="eyebrow">本机观察　/　未收录</p>
      <h2>真人收发待验证</h2>
      <p>本报告未收录同版正式托盘的长期采样。模拟结果只覆盖预设的测试会话。</p>
    </section>`,
    detail: '<p>请在服务总览确认托盘版本、登录状态和可回复人数，保持聊天窗口与目标会话可见。关闭自检程序不会影响正式服务。</p>',
  };
  const ready = (live.modes.ready ?? 0);
  const sampled = live.reliabilitySamples;
  const healthOnline = live.onlineSamples ?? live.reachable;
  assert.ok(Number.isInteger(healthOnline) && healthOnline >= 0 && healthOnline <= live.reachable);
  const fullyReady = healthOnline === live.samples && live.continuouslyReady && live.continuousReachability
    && live.agentHeartbeats === live.samples && live.samples === ready;
  const layout = {
    ready: ['全部就绪', '#228766'], partial: ['部分就绪', '#55a3ab'],
    passive: ['最小化只读', '#607baf'], receive_only: ['仅接收', '#8d79b9'],
    blocked: ['暂停操作', '#bf7923'], offline: ['离线', '#a94c42'],
  };
  const modes = Object.entries(layout).map(([key, [name, fill]]) =>
    ({ name, fill, count: live.modes[key] || 0 })).filter((v) => v.count);
  const readySoFar = healthOnline === live.samples && !live.finished && !live.unobservedMs && ready === live.samples
    && live.agentHeartbeats === live.samples && live.reachable === live.samples;
  const overall = fullyReady ? '采样期间桌面就绪' : readySoFar ? '截至目前均已就绪'
    : live.lastState?.startsWith('ready/') ? '最近一次采样已就绪' : '桌面可用性仍需确认';
  const reasons = new Map([
    ['target_row_missing', '左侧列表里找不到已绑定的联系人。请在消息页让该私聊重新可见，服务会继续核对原来的聊天记录。'],
    ['target_row_ambiguous', '左侧列表有同名会话。请核对联系人和备注，确保每个私聊能单独识别。'],
    ['sidebar_unconfirmed', '客户端未显示完整侧栏。请检查是否停留在搜索页或弹窗。'],
    ['visible_window_minimized', '窗口已最小化。展开后才能自动切换和发送。'],
    ['visible_minimized_reading', '最小化时仅读取已核对的当前私聊。展开后才能自动切换和发送。'],
    ['visible_partial', '只有部分会话可用。请在收发测试页逐人查看原因。'],
    ['desktop_inactive', '当前没有可操作的 Windows 桌面。恢复登录并解锁后再核对。'],
    ['login_window', '请先在官方客户端完成登录。'],
    ['visible_history_too_short', '可确认的文字太少。请打开目标私聊并滚到最新消息。'],
    ['visible_history_layout_unconfirmed', '暂时无法识别最近的消息结构，已暂停该会话。请检查是否为纯文字私聊。'],
    ['visible_history_gap', '当前历史记录无法接续。请先核对消息位置，不要重发旧消息。'],
    ['visible_history_ambiguous', '当前聊天记录有多个可能的接续位置，需要人工核对。'],
    ['client_absent', '请检查官方客户端是否已启动并登录。'],
    ['unreachable', '请检查本机托盘程序是否在运行，以及服务端口是否正确。'],
  ]);
  const lastReason = reasons.get(live.lastState?.split('/')[1]);
  const lastLine = lastReason ? '<p class="reason"><b>最后一次采样</b>　' + lastReason + '</p>' : '';
  return {
    scope: '本机观察截至 ' + stamp(live.end) + ' · 上海',
    card: `<section class="hero live ${fullyReady ? 'ok' : readySoFar ? 'observing' : ''}">
      <p class="eyebrow">本机观察　/　${elapsed(live.seconds)}</p>
      <h2>${overall}</h2>
      <p>接口可达 ${n(live.reachable)} / ${n(live.samples)} 次，全部会话就绪 ${n(ready)} 次。只读采样未测试真人收发。</p>
    </section>`,
    detail: `<p>从 ${stamp(live.start)} 起每 ${n(live.intervalSeconds)} 秒采样。最长采样间隔为 ${timing(live.maxSamplingGapMs)}。${live.onlineSamples == null ? '' : '健康检查返回在线 ' + n(healthOnline) + ' 次。'}</p>
    ${lastLine}
    <div class="modes" aria-hidden="true">${modes.map((v) => '<span style="background:' + v.fill + ';width:' + width(v.count, sampled) + '"></span>').join('')}</div>
    <div class="keys">${modes.map((v) => '<span><i style="background:' + v.fill + '"></i>' + v.name + ' ' + n(v.count) + ' 次</span>').join('')}</div>
    <dl class="grid">
      ${field('有效心跳', n(live.agentHeartbeats) + ' 次')}${field('最长心跳延迟', n(live.maxHeartbeatAgeMs) + ' 毫秒')}
      ${field('未观察时长', timing(live.unobservedMs))}
      ${field('桌面进程重启峰值', n(live.maxWorkerRestarts) + ' 次')}
      ${field('本机服务重启峰值', n(live.maxCoreRestarts) + ' 次')}${field('积压任务峰值', n(live.maxBacklog) + ' 条')}
      ${field('待核实峰值', n(live.maxUnknown) + ' 条')}${field('桌面进程内存峰值', n(live.peakWorkerMiB) + ' MiB')}
      ${field('本机服务内存峰值', n(live.peakCoreMiB) + ' MiB')}
    </dl>`,
  };
}
const desktop = desktopSection(live);
const title = preview ? '长测进度快照' : isolated ? '隔离收发长测' : '常驻收发验收';
const lines = rows.map((r) => `
  <div class="lane">
    <div class="label"><b>${r.name}</b><span class="tag ${r.passed ? 'ok' : ''}">${r.passed ? '通过' : r.state === 'running' ? '进行中' : '尚未启动'}</span></div>
    <div class="track"><span style="width:${width(r.seconds || 0, stepSeconds * 4)}"></span></div>
    <div class="elapsed">${elapsed(r.seconds)}</div>
    <div class="count">${r.confirmed == null ? '—' : n(r.confirmed) + '<small> 条</small>'}</div>
  </div>`).join('');
// Only consume the preflight reports next to this run. The primary six
// endurance totals intentionally exclude these shorter integration tests.
async function releaseChecks() {
  const root = preview ? join(dirname(path), 'visible-only') : dirname(path);
  const name = preview ? 'visible-validation.json' : 'migration-validation.json';
  const validation = JSON.parse((await readFile(join(root, name), 'utf8')).replace(/^\uFEFF/, ''));
  assert.equal(validation.version, data.version);
  assert.equal(validation.runtimeSha256, data.runtimeSha256);
  assert.equal(validation.visibleOnly, preview);
  if (major > 0 || minor > 4 || (minor === 4 && patch >= 12)) {
    assert.ok(Number.isSafeInteger(validation.checks.visibleChatGroups) && validation.checks.visibleChatGroups >= 71);
    assert.ok(Number.isSafeInteger(validation.checks.nodeTestsPassed) && validation.checks.nodeTestsPassed >= 91);
  }
  if (requireFrameCounts) {
    assert.ok(Number.isSafeInteger(validation.checks.nodeTestsPassed) && validation.checks.nodeTestsPassed >= 78);
    assert.ok(Number.isSafeInteger(validation.checks.deliveryChecksPassed) && validation.checks.deliveryChecksPassed >= 31);
    const bytes = await readFile(join(root, 'current-packaged-msaa.json'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), validation.reports['current-packaged-msaa.json']);
    const paint = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    assert.equal(paint.runtimeSHA256, data.runtimeSha256);
    assert.ok(Number.isSafeInteger(paint.staleSkips) && paint.staleSkips > 0);
    assert.equal(validation.checks.firstPaintSkips, paint.staleSkips);
  }
  async function checked(file) {
    const bytes = await readFile(join(root, file));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), validation.reports[file], file);
    const item = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    assert.equal(item.isolated, true);
    if (file === 'current-packaged-switch-check.json') {
      assert.ok(item.bundled && item.result === 'pass' && item.version === data.version);
      assert.equal(item.driverSHA256, data.components.workerSHA256);
      assert.equal(item.coreSHA256, data.components.coreSHA256);
      assert.deepEqual([item.widths,item.externalRequests,item.browserDownloads], [12,0,2]);
      assert.deepEqual(item.runs.map(run=>run.slow), [true, false]);
      for (const r of item.runs) {
        assert.equal(r.profile, 'isolated-simulation');
        assert.ok(r.restarted && r.verifiedStorage && !r.realContacts && !r.realKeyboard);
        assert.deepEqual([r.result,r.received,r.confirmed,r.ignored,r.clicks,r.typed,r.inFlight.length], ['pass',6,6,2,6,6,0]);
        assert.equal(new Set(r.receipts.flatMap(row=>[row.sourceId,row.outgoingId])).size,12);
        assert.deepEqual(r.receipts.map(row=>[row.uid,row.round]),[[1,1],[2,1],[3,1],[1,2],[2,2],[3,2]]);
      }
      return item;
    }
    assert.equal(item.workerSHA256, data.components.workerSHA256);
    if (file === 'current-packaged-capacity.json') {
      assert.equal(item.runtimeSHA256, data.runtimeSha256);
    } else {
      assert.equal(item.version, data.version);
      assert.equal(item.packaged, true);
      assert.equal(item.syntheticWindow, true);
      assert.equal(item.coreSHA256, data.components.coreSHA256);
      assert.equal(item.nodeSHA256, data.components.nodeSHA256);
      if (file === 'current-packaged-receipts.json') {
        assert.equal(item.checkerSHA256, validation.checks.deliveryCheckerSha256);
        assert.equal(item.checkerSHA256, createHash('sha256')
          .update(await readFile(new URL('./check-delivery.mjs', import.meta.url))).digest('hex'));
        assert.equal(validation.checks[file], 2);
        assert.ok(Number.isSafeInteger(validation.checks.deliveryChecksPassed) && validation.checks.deliveryChecksPassed >= 25);
        assert.deepEqual([item.result, item.method, item.passed.length, item.restarts, item.ignored, item.newRound,
          item.clicks, item.inputs], ['pass', 'GET', 2, 2, 2, 1, 5, 5]);
        const v = item.verified;
        assert.deepEqual([v.result, v.alternating, v.senders, v.perSender, v.turns, v.received, v.confirmed,
          v.matched, v.switchedSenders], ['restored', true, 2, 2, 4, 4, 4, 4, 2]);
        assert.ok(Number.isSafeInteger(v.switches) && v.switches >= 2 && item.nativeCaptures > 0);
        return item;
      }
      const nativeDelay = file === 'current-packaged-slow-msaa.json';
      if (file === 'current-packaged-delayed.json' || nativeDelay) {
        assert.equal(item.suite, 'six-sender delayed history probe');
        assert.equal(item.result, 'pass');
        assert.equal(item.errors.length, 0);
        assert.equal(item.verifiedStorage, true);
        assert.equal(item.staleFrameDelayMs, nativeDelay ? 550 : 220);
        assert.equal(item.nativeMsaa, nativeDelay);
        if (nativeDelay) {
          assert.ok(item.msaa.captures >= 60 && item.msaa.objects > item.msaa.captures);
          if (requireFrameCounts) checkFrameSkips(item, 5);
        }
        assert.deepEqual([item.completed, item.dualLayoutRounds, item.recoveries.slowHistory,
          item.received, item.onebot, item.confirmed, item.keyboardBatches, item.clicks,
          item.duplicateIncoming, item.remainingDraftMarkers], [2, 2, 2, 12, 12, 12, 12, 12, 0, 0]);
        assert.ok(Number.isSafeInteger(item.maxActionWaitMs) && item.maxActionWaitMs > 0 &&
          item.maxActionWaitMs < 45000 && item.switches >= 10);
      } else {
        assert.equal(item.passed.length, file === 'current-packaged-bot-recovery.json' ? 7 : 6);
        assert.equal(item.pending, 0);
        assert.ok(!item.error);
      }
    }
    return item;
  }
  const extended =
    'longSwitchReplies' in validation.checks || 'idleSwitchReplies' in validation.checks || 'delayedTitleReplies' in validation.checks ||
    timingFiles.some((file) => file in validation.reports)
      ? await readSwitchTimings(root, validation)
      : null;
  const capacity = await checked('current-packaged-capacity.json');
  assert.equal(capacity.singleLogin, true);
  assert.deepEqual([capacity.simultaneous, capacity.received, capacity.confirmed, capacity.clicks,
    capacity.keyboardBatches], [24, 384, 384, 384, 384]);
  const receipts = 'deliveryCheckerSha256' in validation.checks || 'deliveryChecksPassed' in validation.checks ||
    'current-packaged-receipts.json' in validation.reports || 'current-packaged-receipts.json' in validation.checks
    ? await checked('current-packaged-receipts.json') : null;
  const restored = await checked('current-packaged-reentry.json');
  assert.deepEqual(restored.preflights.map((status) => status.writable), [0, 2, 3]);
  assert.deepEqual([restored.restarts, restored.received, restored.ignored, restored.testReplies,
    restored.manualReplies, restored.clicks, restored.inputs], [5, 11, 2, 6, 3, 9, 9]);
  const exits = (major > 0 || minor > 4 || (minor === 4 && patch >= 10) ||
      exitFile in validation.reports || 'exitRaceConfirmed' in validation.checks)
    ? await readExitProbes(root, validation) : null;
  const bot = await checked('current-packaged-visible-astrbot.json');
  assert.equal(validation.checks.visibleAstrbot, true);
  assert.deepEqual([bot.senders, bot.received, bot.modelCalls, bot.uniqueReceipts, bot.restarts,
    bot.inputs, bot.clicks, bot.working, bot.unknown], [3, 6, 6, 6, 2, 6, 6, 0, 0]);
  assert.deepEqual(bot.repliesPerSender, [2, 2, 2]);
  assert.ok(bot.flat >= 3 && bot.wrapped >= 3 && bot.nativeCaptures >= bot.flat + bot.wrapped);
  const recovery = validation.checks.botRecoveryReplies != null || 'current-packaged-bot-recovery.json' in validation.reports
    ? await checked('current-packaged-bot-recovery.json') : null;
  if (recovery) {
    assert.equal(validation.checks.botRecoveryReplies, 15);
    assert.equal(recovery.suite, 'AstrBot bursts, deferred replies, empty restart and minimized Windows fixture');
    assert.deepEqual(recovery.repliesPerSender, [5, 5, 5]);
    for (const key of ['modelCalls', 'received', 'clicks', 'inputs', 'distinctOutputs', 'uniqueReceipts'])
      assert.equal(recovery[key], 15);
    assert.deepEqual([recovery.restarts, recovery.working, recovery.unknown, recovery.hiddenAttempts], [2, 0, 0, 0]);
    assert.deepEqual([recovery.queuedDuringRecovery, recovery.otherRepliesDuringRecovery], [3, 2]);
    assert.ok(recovery.countdownUpdated && recovery.reusedDeferredReceipt);
    assert.ok(recovery.waitAfterRestartMs > 0 && recovery.waitAfterRestartMs <= 190_000 &&
      recovery.resumedAfterMs >= recovery.waitAfterRestartMs);
    assert.equal(recovery.afterRestart[0].phases, 'sent,queued,queued,queued');
    assert.equal(recovery.afterRestart.at(-1).phases, 'sent,sent,sent,sent');
  }
  const delayed = requireDelayed ? await checked('current-packaged-delayed.json') : null;
  if (delayed) assert.equal(validation.checks.delayedReplies, delayed.confirmed);
  const nativeLag = requireNativeDelay ? await checked('current-packaged-slow-msaa.json') : null;
  const builtIn = requireNativeDelay ? await checked('current-packaged-switch-check.json') : null;
  if (nativeLag) assert.equal(validation.checks.delayedNativeReplies, nativeLag.confirmed);
  if (builtIn) assert.equal(validation.checks.bundledSelfCheck, builtIn.runs.length);
  return `<section id="release" class="panel">
    <h2>接入与恢复</h2>
    <p>以下检查使用同一运行包和模拟联系人，回复数另计。</p>
    <div class="checklist${nativeLag ? ' extended' : delayed ? ' expanded' : ''}">
      <article><h3>多人切换</h3><b>${n(capacity.simultaneous)} 位发信人</b>
        <p>同一接收号完成 ${n(capacity.confirmed)} 次回复。逐条核对收件人、输入和点击。</p></article>
      ${delayed ? `<article><h3>切换后正文加载慢</h3><b>${n(delayed.confirmed)} 条全部确认</b>
        <p>每次切换后模拟 5 帧旧正文。两轮各 6 人，提交后等齐本轮回执最长 ${timing(delayed.maxActionWaitMs)}。</p></article>` : ''}
      ${nativeLag ? `<article><h3>Windows 原生控件慢加载</h3><b>${n(nativeLag.confirmed)} 条全部确认</b>
        <p>每次切换时连续 5 帧额外等待 550 毫秒。每轮 6 条回执，最长等待 ${timing(nativeLag.maxActionWaitMs)}。</p></article>` : ''}
      ${builtIn ? `<article><h3>内置三人自检</h3><b>${n(builtIn.runs.length)} 轮全部通过</b>
        <p>每轮均确认 6 次回复，拦截 2 个无效码。已核对重启后的编号和导出报告。</p></article>` : ''}
      ${extended ? `<article><h3>六人反复切换</h3><b>${n(extended.native.confirmed)} 条全部确认</b>
        <p>原生控件慢加载共 12 轮，第 6 轮后重启。等齐六条回执最长 ${timing(extended.native.longestMs)}，限时 45 秒。</p></article>
      <article><h3>无人操作收发</h3><b>${n(extended.kept.confirmed)} 条全部确认</b>
        <p>模拟窗口连续运行 12 轮，未人为切换会话。其中 ${n(extended.kept.matched)} 轮先回复了当时打开的会话。</p></article>
      <article><h3>无人操作首条回执</h3><b>中位数 ${timing(extended.kept.medianFirstMs)}</b>
        <p>从提交一批回复计时。切换时模拟 5 帧旧正文，每帧延迟 180 毫秒。</p></article>` : ''}
      <article><h3>空白首页恢复</h3><b>${n(restored.restarts)} 次重启</b>
        <p>可回复人数从 0 恢复到 2，再到 3。错人和重复的测试码均未触发回复。</p></article>
      ${extended ? `<article><h3>切换后标题更新慢</h3><b>${n(extended.title.confirmed)} 条全部确认</b>
        <p>连续 4 帧保留旧标题。每轮 6 人同时发测试码，收齐来信最长 ${timing(extended.title.longestInboundMs)}，全部回复最长 ${timing(extended.title.longestMs)}。</p></article>` : ''}
      <article><h3>本机 AstrBot</h3><b>${n(bot.uniqueReceipts)} 个独立回执</b>
        <p>3 人各收到 2 条本地模型回复。重启后先回复可见联系人，再处理暂时缺席的一人。</p></article>
      ${recovery ? `<article><h3>一人等待重连</h3><b>其余 ${n(recovery.otherRepliesDuringRecovery)} 人正常收发</b>
        <p>机器人未收到上条回复的结果。后续 ${n(recovery.queuedDuringRecovery)} 条消息按顺序等待，其他两位已收到回复。</p></article>
      <article><h3>断线后恢复</h3><b>${n(recovery.uniqueReceipts)} 条全部确认</b>
        <p>实测约 ${n(Math.round(recovery.resumedAfterMs / 1000))} 秒后恢复。整组 3 人各收到 5 条模型回复，没有重复点击。</p></article>` : ''}
    </div>
    ${exits ? `<aside id="exit-recovery"><strong>发送中退出</strong>　第一条回复在 ${n(exits.normalMs)} 毫秒内返回原连接。第二条已点击，等待 ${n(exits.timedOutMs)} 毫秒后退出，重启后只核对回执。第三人仍能收到回复。三人各点击一次。</aside>` : ''}
    ${receipts ? `<aside id="receipts"><strong>两人交替收发</strong>　4 条来信逐一匹配，观察到 ${n(receipts.verified.switches)} 次自动切回。中途和完成后各重启一次，原记录一致。再发两个旧码和一个新码，只有新码触发回复。</aside>` : ''}
  </section>`;
}
const releasePanel = values.release ? await releaseChecks() : '';

async function modelChecks() {
  if (data.modelProgress != null) {
    const m = data.modelProgress;
    assert.ok(preview && !data.modelSoak && m.state === 'running');
    assert.equal(m.version, data.version);
    assert.equal(m.runtimeSha256, data.runtimeSha256);
    for (const key of ['rounds', 'confirmed', 'seconds', 'restarts', 'hidden', 'minimized'])
      assert.ok(Number.isSafeInteger(m[key]) && m[key] >= 0);
    assert.ok(m.rounds > 0);
    assert.equal(m.confirmed, 3 * (m.rounds + Math.floor((m.rounds + 2) / 4)));
    assert.equal(m.hidden, Math.floor((m.rounds + 3) / 6));
    assert.equal(m.minimized, Math.floor((m.rounds + 1) / 6));
    return `<section id="model-progress" class="panel">
      <h2>AstrBot 长测进行中</h2>
      <p>最后记录 ${stamp(m.updated)}（上海）。使用本机模型和三位模拟联系人，单独统计，未计入上方的六组回复。</p>
      <div class="checklist extended">
        <article><h3>已核对回复</h3><b>${n(m.confirmed)} 条</b><p>已运行 ${elapsed(m.seconds)}，完成 ${n(m.rounds)} 轮。</p></article>
        <article><h3>会话暂时缺席</h3><b>${n(m.hidden)} 轮</b><p>${m.minimized ? '另有 ' + n(m.minimized) + ' 轮窗口最小化。' : '等待窗口最小化测试。'}</p></article>
        <article><h3>中途重启</h3><b>${n(m.restarts)} 次</b><p>结束前还要核对全部历史编号和回执。</p></article>
      </div></section>`;
  }
  const m = data.modelSoak;
  if (!m) return '';
  const [file] = Object.keys(data.reports).filter((name) => /^astrbot-[a-zA-Z0-9_-]+-model\.json$/.test(name));
  assert.ok(file);
  assert.equal(m.version, data.version);
  assert.equal(m.result, 'verified');
  assert.equal(m.runtimeSha256, data.runtimeSha256);
  assert.equal(m.realContacts, false);
  const bytes = await readFile(join(dirname(path), file));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), m.reportSha256);
  assert.equal(data.reports[file], m.reportSha256);
  const raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  assert.equal(raw.version, data.version);
  for (const key of ['workerSHA256', 'coreSHA256', 'nodeSHA256']) assert.equal(raw[key], data.components[key]);
  for (const key of ['wallSeconds', 'completed', 'restarts', 'modelCalls', 'hiddenRounds', 'minimizedRounds',
    'repliesPerSender', 'repliesContainingMarker']) assert.deepEqual(m[key], raw[key]);
  assert.equal(raw.result, 'pass');
  for (const key of ['isolated', 'packaged', 'syntheticWindow', 'verifiedHistory']) assert.equal(raw[key], true);
  for (const key of ['received', 'distinctJobs', 'uniqueReceipts', 'inputs', 'clicks']) assert.equal(raw[key], m.modelCalls);
  for (const key of ['pending', 'working', 'unknown']) assert.equal(raw[key], 0);
  assert.deepEqual(raw.repliesPerSender, Array(3).fill(m.completed + Math.floor((m.completed + 2) / 4)));
  assert.equal(m.modelCalls, raw.repliesPerSender[0] * 3);
  assert.equal(raw.heldWhileMissing, m.hiddenRounds);
  assert.equal(raw.confirmedWhileMissing, m.hiddenRounds * 2);
  const [major, minor, patch] = data.version.split('.').map(Number);
  const supervised = major > 0 || minor > 4 || (minor === 4 && patch >= 10);
  if (supervised) {
    for (const key of ['normalExits', 'maxExitMs', 'exitChecks', 'exitReceiptReads', 'unwrittenTurns']) {
      assert.ok(Number.isSafeInteger(raw[key]) && raw[key] >= 0);
      assert.equal(raw[key], m[key]);
    }
    assert.ok(raw.maxExitMs > 0 && raw.maxExitMs < 3500);
    let reads = 2 * m.modelCalls;
    const restarts = 1 + (raw.restartEvery ? Math.floor((m.completed - 1) / raw.restartEvery) : 0);
    assert.equal(m.restarts, restarts);
    for (let i = 1; i < restarts; i++) {
      const rounds = i * raw.restartEvery;
      reads += 3 * (rounds + Math.floor((rounds + 2) / 4));
    }
    assert.deepEqual([raw.normalExits, raw.exitChecks, raw.exitReceiptReads, raw.unwrittenTurns],
      [restarts + 1, restarts + 1, reads, 0]);
  }
  return `<section id="model" class="panel">
    <h2>AstrBot 连续收发</h2>
    <p>本机模型通过 AstrBot 回复三个模拟会话。以下数据独立统计，未计入六组桌面测试。</p>
    <div class="checklist extended">
      <article><h3>模型回复</h3><b>${n(m.modelCalls)} 条已确认</b>
        <p>运行 ${elapsed(m.wallSeconds)}，共 ${n(m.completed)} 轮。每位联系人收到 ${n(m.repliesPerSender[0])} 条回复。</p></article>
      <article><h3>部分会话暂时不可见</h3><b>${n(m.hiddenRounds)} 轮</b>
        <p>其他两人先收到 ${n(raw.confirmedWhileMissing)} 条回复。恢复显示后，补齐缺席者的 ${n(raw.heldWhileMissing)} 条。</p></article>
      <article><h3>最小化和恢复</h3><b>重启 ${n(m.restarts)} 次</b>
        <p>最小化 ${n(m.minimizedRounds)} 轮，恢复前未发送。最终逐条复核历史编号，没有待核实的回执。</p></article>
    </div>
    ${supervised ? `<aside id="model-exits"><strong>托盘退出复查</strong>　${n(m.normalExits)} 次正常退出，最长 ${n(m.maxExitMs)} 毫秒。每次退出后都核对了本机回执和机器人操作结果，未发现未写完的结果。</aside>` : ''}
  </section>`;
}
const modelPanel = await modelChecks();
const detail = rows.map((r) => `
  <details>
    <summary>${r.name}</summary>
    <p>${r.hint}</p>
    <dl class="grid">
      ${field('执行轮次', n(r.rounds || 0))}${field('模拟切换', r.switches == null ? '—' : n(r.switches))}
      ${field('确认点击', r.clicks == null ? '—' : n(r.clicks))}
      ${field('每轮中位用时', timing(r.roundMs?.median))}${field('每轮 P95 用时', timing(r.roundMs?.p95))}
      ${field('最长一轮', timing(r.roundMs?.max))}
      ${r.key === 'native' && r.slowestBatch
        ? field('最慢一轮收齐 4 条', timing(r.slowestBatch.inbound[3])) +
          field('最慢一轮第 1 份回执', timing(r.slowestBatch.results[0])) +
          field('最慢一轮第 4 份回执', timing(r.slowestBatch.results[3]))
        : ''}
      ${r.maxActionWaitMs != null ? field('等齐一批回复回执最长用时', timing(r.maxActionWaitMs)) : ''}
      ${r.historyFrames ? field('双结构检查轮次', n(r.dualLayoutRounds)) +
        field('普通结构采样', n(r.historyFrames.flat)) + field('额外分组采样', n(r.historyFrames.wrapped)) : ''}
      ${r.fullRestarts != null ? field('计划及恢复重启', n(r.fullRestarts)) : ''}
      ${r.trayRestarts != null ? field('托盘重启', n(r.trayRestarts)) : ''}
      ${r.key === 'native' && r.checkedReceiptIds != null
        ? field('逐条核对回执编号', n(r.checkedReceiptIds)) +
          field('重启后重新核对', n(r.restartsVerified) + ' 次') +
          field('结束时重读两份账本', r.passed ? n(r.finalReceiptReads) + ' 条' : '等待完成')
        : ''}
      ${r.key === 'native' && r.roundsOver18s != null ? field('超过 18 秒的轮次', n(r.roundsOver18s)) : ''}
      ${r.key === 'cuts' && r.passed ? field('进程中断次数', n(r.workerCuts + r.coreCuts)) : ''}
      ${r.key === 'quiet' && r.passed ? field('最长补收等待', timing(r.lastSilentArrivalMaxMs)) : ''}
    </dl>
    ${r.start && r.end ? '<p>上海时间 ' + stamp(r.start) + ' 至 ' + stamp(r.end) + '</p>' : ''}
  </details>`).join('');
const css = await readFile(new URL('./run-report.css', import.meta.url), 'utf8');
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>DouShanLuma · ${title} · ${data.version}</title><style>${css}</style></head>
<body>
<header><div class="wrap mast">
  <strong><svg width="29" height="29" viewBox="0 0 32 32" aria-hidden="true"><path fill="#c0eab1" d="M7 2h18a6 6 0 0 1 6 6v13a6 6 0 0 1-6 6H12l-7 4v-5a6 6 0 0 1-4-5V8a6 6 0 0 1 6-6"/><path d="M8 13q4-6 8-2t8-2M8 20q4-6 8-2t8-2" stroke="#153d34" stroke-width="2.5" fill="none" stroke-linecap="round"/></svg>DouShanLuma</strong>
  <span>Windows · ${data.version}</span>
</div></header>
<main class="wrap">
  <div class="lead"><h1>${title}</h1><span>${desktop.scope}${latest}</span></div>
  <div class="pair">
    <section class="hero">
      <p class="eyebrow">隔离模拟　/　${stage}</p>
      <h2>${n(sum(rows, 'confirmed'))}<small> 条已确认回复</small></h2>
      <p>${preview ? '含正在运行的场景。计数为截取时的进度，不代表最终结果。' : '六组模拟均已核对入站、接收会话、出站与点击。'}</p>
    </section>
    ${desktop.card}
  </div>
  <section class="panel">
    <h2>各场景用时与回复数</h2>
    <p>各组独立运行，时间可能重叠。确认数仅统计隔离的模拟联系人。</p>
    <div class="axis" aria-hidden="true"><span>场景</span><span class="ticks">${[0,1,2,3,4].map((i) => '<span>' + tick(i) + '</span>').join('')}</span><span>实际持续</span><span>确认回复</span></div>
    ${lines}
    <p class="note">最长单项已运行 ${elapsed(longest)}。进程中断场景按次数执行，静默场景包含刻意等待。</p>
  </section>
  <section class="panel" id="local">
    <div class="localtop"><h2>本机桌面可用性</h2><a href="http://127.0.0.1:17631/test">打开本机收发测试 ↗</a></div>
    ${desktop.detail}
    <aside>一位联系人即可测试收发。验证多人自动切回时，请让两位已授权的联系人交替发来各自的新测试码，逐条核对收信和出站编号。每个有效码会触发一次真实回复。</aside>
  </section>
  ${releasePanel}
  ${modelPanel}
  <section class="panel">
    <h2>逐项核对</h2>
    <p>点开一项查看模拟切换、点击和整轮耗时。每轮包含多条消息，部分轮次刻意模拟异常。</p>
    ${requireBothLayouts ? '<p>六人模拟每轮都交替读取两种私聊控件结构，核对同一段历史是否保持一致。采样次数不计入回复数。</p>' : ''}
    <div class="breakdown">${detail}</div>
  </section>
  <footer>运行包 SHA-256 <code>${data.runtimeSha256}</code><p>本页为离线快照，无需联网。收发测试链接仅指向当前计算机的默认服务端口。</p></footer>
</main></body></html>\n`;
const out = join(dirname(path), basename(path, '.json') + '.html');
await writeFile(out, html, { flag: 'wx' });
console.log('Wrote ' + basename(out));
