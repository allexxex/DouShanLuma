import assert from 'node:assert/strict';
import test from 'node:test';
import { checkExitRace, checkBotExit } from '../../scripts/exit-probes.mjs';

const ref = {
  version: '0.4.10', workerSHA256: 'a'.repeat(64),
  coreSHA256: 'b'.repeat(64), nodeSHA256: 'c'.repeat(64),
};
function report(count) {
  return {
    ...ref, isolated: true, syntheticWindow: true, packaged: true, restarts: 2,
    finished: '2026-12-13T00:30:00.000Z', passed: Array.from({ length: count }, (_, i) => 'step ' + i),
    received: count, uniqueReceipts: count, clicks: count, inputs: count,
    pending: 0, working: 0, unknown: 0,
    cleanCoreExits: [300, 1840, 65].map((elapsedMs) => ({ elapsedMs, starts: 1, exitCode: 0, pulsed: true })),
  };
}
const race = {
  ...report(3), suite: 'Windows tray exit after click, result delivery and reconciliation',
  confirmed: 3, resultFrames: 2, workerInterruptedAfterClick: true,
  lateBodyStatus: 503, unfinishedBodyClosed: true,
  attempts: [1, 1, 1], held: [null, 2, null],
  exits: [
    { uid: 1, state: 'sent', held: false, elapsedMs: 300, resultCount: 1, refused: 503 },
    { uid: 2, state: 'working', held: true, elapsedMs: 1840, resultCount: 1 },
  ],
};
const bot = {
  ...report(6), modelCalls: 6, repliesPerSender: [2, 2, 2],
  writesBeforeRestart: [3, 6].map((confirmed) => ({ confirmed, inFlight: 0, remaining: 0, waitMs: 0 })),
};
test('完整的退出恢复与本机模型重启报告', () => {
  assert.equal(checkBotExit(bot, ref), 3);
  assert.deepEqual(checkExitRace(race, ref), { confirmed: 3, normalMs: 300, timedOutMs: 1840 });
});
for (const [name, mutate] of [
  ['退出码非零', r => r.cleanCoreExits[2].exitCode = -1],
  ['被托盘强行结束', r => r.cleanCoreExits[2].elapsedMs = 3500],
  ['关键进程无心跳', r => r.cleanCoreExits[0].pulsed = false],
  ['自发重启', r => r.cleanCoreExits[0].starts++],
  ['脱离隔离环境', r => r.syntheticWindow = false],
  ['测试包不同', r => r.coreSHA256 = 'd'.repeat(64)],
  ['任务未完成', r => r.unknown++],
  ['工具模拟重试', r => r.attempts[1]++],
  ['输入多次', r => r.inputs++],
  ['点击多次', r => r.clicks++],
  ['超时后清除阻塞', r => r.held = [null, null, null]],
  ['向新连接回写旧响应', r => r.resultFrames++],
  ['其他人被阻塞', r => r.held = [null, 2, 3]],
  ['未模拟中断', r => r.workerInterruptedAfterClick = false],
  ['未确认超时', r => { r.exits[1].elapsedMs = 900; r.cleanCoreExits[1].elapsedMs = 900; }],
  ['退出后接受新请求', r => r.exits[0].refused = 200],
  ['迟到请求改变配置', r => r.lateBodyStatus = 200],
  ['进程仍等待请求体', r => r.unfinishedBodyClosed = false],
  ['回执数少于来信', r => r.uniqueReceipts--],
  ['超时任务意外报告成功', r => r.exits[1].state = 'sent'],
])
  test('拒绝退出报告中的' + name, () => {
    const copy = structuredClone(race);
    mutate(copy);
    assert.throws(() => checkExitRace(copy, ref), assert.AssertionError);
  });
for (const [name, mutate] of [
  ['靠测试额外等待', r => r.writesBeforeRestart[0].waitMs = 20],
  ['丢失检查点', r => r.writesBeforeRestart.pop()],
  ['残留未写入的结果', r => r.writesBeforeRestart[1].remaining++],
  ['错误的在途数量', r => r.writesBeforeRestart[0].inFlight = -1],
  ['缺少关闭记录', r => r.cleanCoreExits.pop()],
  ['机器人重复回答', r => r.modelCalls++],
  ['收件人不匹配', r => r.repliesPerSender = [3, 1, 2]],
])
  test('拒绝机器人报告中的' + name, () => {
    const copy = structuredClone(bot);
    mutate(copy);
    assert.throws(() => checkBotExit(copy, ref), assert.AssertionError);
  });
