// Exercise the real platform's response path while its local model relay holds
// two completions. The relay cannot touch the desktop or choose a recipient.
import assert from 'node:assert/strict';
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { preflight, reader } from '../../scripts/check-delivery.mjs';

export async function checkDelayedModel({
  home, port, prompts, message, identity, inbox, complete, restart, connected,
  api, command, incoming, state, until, ok, summary,
}) {
  summary.suite = 'AstrBot bursts, deferred replies, empty restart and minimized Windows fixture';
  const batch = (...items) => incoming(...items.map(([title, word]) => [title, message(word)]));
  const reached = (name) => until('model relay paused for ' + name, async () => {
    try {
      await access(join(home, 'astrbot', name + '.ready'));
      return true;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }, 45000);
  const release = (name) => writeFile(join(home, 'astrbot', name + '.continue'), '', { flag: 'wx' });
  const pending = async (row) => {
    assert.ok(row && row.jobId && row.replyDeferred);
    const receipt = await api('outbox/' + row.jobId);
    assert.deepEqual([receipt.uid, receipt.sourceId, receipt.state, receipt.attempts, receipt.replyDeferred],
      [row.uid, row.id, 'pending', 0, true]);
    return row.jobId;
  };

  // Real AstrBot can process Bob and Cara while Alice's first answer is in transit.
  // Alice's two later messages must not overtake it or reuse its reply grant.
  await batch(...prompts.slice(0, 9));
  await reached('hide');
  await until('three concurrent streams', async () => {
    const rows = await inbox();
    assert.ok(rows.length <= 9);
    if (rows.length !== 9) return false;
    const alice = rows.filter((r) => r.uid === 1);
    assert.deepEqual(alice.map((r) => r.flow), ['issued', 'queued', 'queued']);
    assert.ok(alice.every((r) => !r.jobId));
    return true;
  });
  await command('open', { title: 'Cara' });
  await command('hide', { title: 'Alice' });
  await until('lost Alice row only', async () => {
    const chats = (await api('health')).chats;
    return chats.find((c) => c.uid === 1)?.delivery === 'pause' &&
      chats.filter((c) => c.delivery === 'reply').length === 2;
  });
  await release('hide');
  const delayed = await until('Alice held with two later messages while six others finish', async () => {
    const rows = await inbox();
    assert.equal(rows.length, 9);
    assert.ok(rows.every((r) => !['unknown', 'failed'].includes(r.state)));
    const alice = rows.filter((r) => r.uid === 1);
    return alice[0]?.state === 'pending' && alice[0]?.replyDeferred &&
      rows.every((r) => r.uid === 1 || r.state === 'sent') && rows;
  }, 49000);
  const alice = delayed.filter((r) => r.uid === 1);
  assert.deepEqual(alice.map((r) => r.flow), ['handled', 'queued', 'queued']);
  const aliceJob = await pending(alice[0]);
  const before = await state();
  assert.deepEqual([before.inputs, before.clicks.length, before.replies.Alice.length,
    before.replies.Bob.length, before.replies.Cara.length], [6, 6, 0, 3, 3]);
  summary.completedWhileOtherMissing = before.clicks.length;
  summary.queuedBehindFirst = alice.filter((r) => r.flow === 'queued').length;
  ok('Six replies completed while one verified reply waited and two incoming messages stayed in order');

  await restart(delayed);
  await command('showRows', { hidden: 'Alice' });
  await connected();
  await until('two contacts back after server restart', async () => (await api('reliability')).writable === 2);
  assert.deepEqual(identity(await inbox()), identity(delayed));
  assert.equal((await state()).inputs, 0);
  await command('showRows');
  const recovering = await until('previous response lost on restart', async () => {
    const r = await api('reliability');
    return r.botRecovery?.queued === 2 && r;
  });
  assert.equal(recovering.botRecovery.contacts, 1);
  summary.waitAfterRestartMs = recovering.botRecovery.nextAt - recovering.now;
  assert.ok(summary.waitAfterRestartMs > 0 && summary.waitAfterRestartMs <= 190000);
  await batch(...prompts.slice(9, 12));
  await until('two additional senders progress during recovery', async () => {
    const rows = await inbox();
    assert.ok(rows.length <= 12);
    const others = rows.filter((r) => r.uid !== 1);
    return rows.length === 12 && others.length === 8 && others.every((r) => r.state === 'sent');
  }, 42000);
  const queued = await api('reliability');
  assert.deepEqual(queued.botRecovery, { ...recovering.botRecovery, queued: 3 });
  assert.deepEqual((await inbox()).filter((r) => r.uid === 1).map((r) => r.state ?? r.flow),
    ['sent', 'queued', 'queued', 'queued']);
  assert.deepEqual([(await state()).inputs, (await state()).clicks.length], [3, 3]);
  summary.otherRepliesDuringRecovery = 2;
  summary.queuedDuringRecovery = 3;
  ok('Two additional people received immediate replies while the previous connection timed out');
  // The operator tool must distinguish queued incoming events from outgoing jobs.
  const get = reader(String(port));
  const paused = await preflight(get);
  assert.equal(paused.pending, 0);
  assert.equal(paused.botRecovery.contacts, 1);
  assert.equal(paused.botRecovery.queued, 3);
  assert.ok(paused.botRecovery.earliestSeconds > 0 && paused.botRecovery.earliestSeconds <= 190);
  await checkRecoveryPage(port, summary);
  const twelve = await complete(12);
  const recovered = await api('reliability');
  assert.deepEqual(recovered.botRecovery, { contacts: 0, queued: 0, nextAt: null });
  assert.deepEqual((await preflight(get)).botRecovery, { contacts: 0, queued: 0, earliestSeconds: 0 });
  summary.resumedAfterMs = recovered.now - recovering.now;
  assert.ok(summary.resumedAfterMs >= summary.waitAfterRestartMs);
  const sentOnce = twelve.find((r) => r.id === alice[0].id);
  assert.equal(sentOnce.jobId, aliceJob);
  assert.equal((await state()).replies.Alice.length, 4);
  summary.reusedDeferredReceipt = true;
  ok('The reserved job kept its ID and all later messages resumed in order after the cold restart');

  // Bob's real completion is already computed when the whole client disappears.
  await batch(prompts[13]);
  await reached('minimize');
  await command('minimize');
  await until('minimized fixture offline', async () => !(await api('health')).online);
  const prior = await state();
  await release('minimize');
  const bob = await until('reply retained without desktop access', async () => {
    const row = (await inbox()).find((r) => r.text === message(prompts[13][1]));
    return row?.state === 'pending' && row.replyDeferred && row;
  });
  const bobJob = await pending(bob);
  await batch(prompts[14], prompts[12]);
  const frozen = await state();
  assert.deepEqual([frozen.inputs, frozen.clicks], [prior.inputs, prior.clicks]);
  assert.deepEqual([frozen.inputs, frozen.clicks.length], [6, 6]);
  assert.equal((await api('reliability')).pending, 1);
  summary.hiddenAttempts = 0;
  await command('restore');
  const result = await complete(prompts.length);
  assert.deepEqual(identity(result.slice(0, 12)), identity(twelve));
  assert.equal(result.find((r) => r.id === bob.id).jobId, bobJob);
  summary.receivedAfterRestore = result.length - 13;
  assert.deepEqual([(await state()).inputs, (await state()).clicks.length], [9, 9]);
  ok('Minimized desktop accepted a late model reply without touching the editor and caught both new arrivals on restore');
  return result;
}

async function checkRecoveryPage(port, summary) {
  const { chromium } = await import('playwright-core');
  const origin = 'http://127.0.0.1:' + port;
  const browser = await chromium.launch({
    executablePath: process.env.DSL_BROWSER || join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update'],
  });
  try {
    const page = await browser.newPage();
    await page.route('**/*', (route) => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await page.goto(origin);
    await page.getByText('连接诊断', { exact: true }).first().click();
    const info = page.getByRole('status').filter({ hasText: '机器人正在恢复' });
    await info.waitFor({ state: 'visible', timeout: 12000 });
    const before = await info.innerText();
    assert.match(before, /1 个会话，已保留 3 条新消息/);
    for (const width of [320, 390, 800, 1280]) {
      await page.setViewportSize({ width, height: 812 });
      await info.scrollIntoViewIfNeeded();
      const bounds = await info.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1, 'clipped recovery information');
    }
    await page.waitForFunction((first) => [...document.querySelectorAll('[role=status]')].some(
      (el) => el.innerText.includes('机器人正在恢复') && el.innerText !== first), before, { timeout: 12000 });
    summary.recoveryPageWidths = 4;
    summary.countdownUpdated = true;
  } finally {
    await browser.close();
  }
}
