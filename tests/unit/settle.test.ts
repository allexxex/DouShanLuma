import assert from 'node:assert/strict';
import test from 'node:test';
import { settleBeforeExit } from '../../apps/server/settle.ts';
import { Engine } from '../../packages/core/engine.ts';
import { Store } from '../../packages/core/store.ts';
import { Gateway, Protocol } from '../../packages/onebot-v11/onebot.ts';
import { defaults, type Outcome } from '../../packages/shared/contracts.ts';

function fixture(t: test.TestContext, deliver?: () => Promise<Outcome>) {
  const store = new Store(':memory:');
  store.setPolicy({ ...defaults, enabled: true });
  const calls: number[] = [];
  const engine = new Engine(store, {
    status: { state: 'ready', account: 'test', detail: 'ready', version: '1.0.0' },
    async execute(job) {
      calls.push(job.id);
      if (deliver) return deliver();
      return { state: 'sent', nativeId: 'receipt-' + job.id };
    },
  });
  const gateway = new Gateway(new Protocol(store, () => true, (id) => engine.wait(id)), () => false);
  t.after(() => {
    gateway.stop();
    engine.stop();
    store.close();
  });
  function reserve(contact: string) {
    const { id } = store.ingest({
      name: contact, contact, nativeId: 'original-' + contact, account: 'test', conversation: 'thread-' + contact,
      direction: 'in', kind: 'private_text', text: '相同内容', time: 1800000000,
    });
    const uid = store.message(id)!.uid;
    return store.manualReply(id, uid, '回 ' + contact);
  }
  return { engine, store, gateway, calls, reserve };
}

test('同一回复的等待者在提交后立即拿到相同回执，其他联系人还在等', async (t) => {
  const { engine, store, calls, reserve } = fixture(t);
  const first = reserve('A'), second = reserve('B');
  const seen: number[] = [];
  const p = [first, second, first].map((id) => engine.wait(id).then((out) => seen.push(out)));
  await engine.tick();
  await Promise.resolve();
  assert.deepEqual(calls, [first]);
  assert.deepEqual(seen, [store.job(first)?.outgoing, store.job(first)?.outgoing]);
  assert.equal(store.job(second)?.state, 'pending');
  await engine.tick();
  await Promise.all(p);
  assert.deepEqual(calls, [first, second]);
  assert.equal(seen[2], store.job(second)?.outgoing);
});

test('退出可完成已开始的任务，不能再领取下一条', async (t) => {
  let finish!: (o: Outcome) => void;
  const { engine, gateway, store, calls, reserve } = fixture(t, () => new Promise((r) => finish = r));
  const first = reserve('A'), second = reserve('B');
  const pending = engine.wait(first);
  const work = engine.tick();
  const settled = settleBeforeExit(engine, gateway);
  finish({ state: 'sent', nativeId: 's1' });
  assert.equal(await settled, true);
  await work;
  assert.equal(await pending, store.job(first)?.outgoing);
  await engine.tick();
  assert.deepEqual(calls, [first]);
  assert.equal(store.job(second)?.state, 'pending');
});

test('落盘失败时不提前通知，退出只重试保存，不重做点击', async (t) => {
  const { engine, gateway, store, calls, reserve } = fixture(t);
  const id = reserve('A');
  const original = store.finish.bind(store);
  let fail = true;
  store.finish = (...args) => {
    if (fail) {
      fail = false;
      throw Error('disk_busy');
    }
    return original(...args);
  };
  let notified = false;
  const response = engine.wait(id).then((v) => { notified = true; return v; });
  await assert.rejects(engine.tick(), /disk_busy/);
  assert.equal(notified, false);
  assert.equal(store.job(id)?.state, 'working');
  assert.equal(await settleBeforeExit(engine, gateway), true);
  assert.equal(await response, store.job(id)?.outgoing);
  assert.deepEqual(calls, [id]);
});

for (const [state, message] of [['unknown', 'send_outcome_unknown'], ['failed', 'client_rejected']] as const) {
  test('回执为 ' + state + ' 时不报告成功', async (t) => {
    const { engine, store, reserve } = fixture(t, async () => ({ state, reason: 'client_rejected' }));
    const id = reserve('A');
    const outcome = assert.rejects(engine.wait(id), new RegExp(message));
    await engine.tick();
    await outcome;
    assert.equal(store.job(id)?.state, state);
  });
}

test('外部结束的任务仍能被原有的轮询读到', async (t) => {
  const { engine, store, reserve } = fixture(t);
  const id = reserve('A');
  const waiter = engine.wait(id, 2000);
  store.finish(id, { state: 'sent', nativeId: 'separate' });
  assert.equal(await waiter, store.job(id)?.outgoing);
});

test('桌面无响应时退出等待有上限，迟到结果不改变下一次启动的账本', async (t) => {
  let finish!: (o: Outcome) => void;
  const { engine, gateway, store, calls, reserve } = fixture(t, () => new Promise((r) => finish = r));
  const id = reserve('A');
  const work = engine.tick();
  const waiter = assert.rejects(engine.wait(id), /queued_result_pending/);
  assert.equal(await settleBeforeExit(engine, gateway, 25), false);
  engine.stop();
  await waiter;
  finish({ state: 'sent', nativeId: 'late' });
  await work;
  assert.deepEqual(calls, [id]);
  assert.equal(store.job(id)?.state, 'working');
});
