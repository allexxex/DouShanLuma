// Split cue-driven switching from the optional review of identical messages.
// Use real elapsed time with a hidden desktop. The idle flag is simulated,
// including an explicit conservative case in which each reply resets it.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

export async function runBusyQuiet({ api, command, names, round, summary, readInputs, runOnebot,
  expected, until, cursor }) {
  assert.ok(summary.syntheticWindow && summary.isolated && names.length === 6);
  const shift = (round - 1) % names.length;
  const [frequent, occasional, ...quiet] = [...names.slice(shift), ...names.slice(0, shift)];
  const reset = round % 2 === 0;
  await command('idle', { value: false });
  await command('open', { title: frequent });
  await wait(4500);
  const open = (await command('state')).open;
  assert.equal(open, frequent);
  const silent = new Map(quiet.map((name) => [name, {
    title: name, text: expected[names.indexOf(name)].at(-1) ?? 'anchor-' + name[0],
  }]));
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const data = { round, reset, receivedWithCue: 0, maxWithCueMs: 0, alsoActive: 0,
    firstIdleMs: 0, idleAtMs: [], quietInboundMs: [], quietConfirmedMs: [] };
  await command('in', { messages: [...silent.values()] });
  // The active conversation keeps changing. A second real cue must still
  // cause a switch even though the optional review is deliberately disabled.
  for (let n = 0; n < 24; n++) {
    const at = elapsed();
    const inputs = [{ title: frequent, text: '持续来信 ' + round + '-' + n }];
    if (n % 6 === 4) {
      inputs.push({ title: occasional, text: '另一条来信 ' + round + '-' + n });
      data.alsoActive++;
    }
    await command('in', { messages: inputs });
    const rows = await readInputs(inputs);
    await runOnebot(rows);
    data.receivedWithCue += rows.length;
    data.maxWithCueMs = Math.max(data.maxWithCueMs, elapsed() - at);
    await wait(Math.max(0, 4000 - (elapsed() - at)));
  }
  assert.ok(elapsed() >= 95_000);
  assert.equal(data.receivedWithCue, 28);
  // Separate tests cover unexpected failures. Do not infer that synthetic
  // input does or does not alter GetLastInputInfo on any particular machine.
  while (silent.size) {
    if (reset || silent.size === quiet.length) {
      await wait(60_000);
      const young = await api('inbox?after=' + cursor());
      assert.equal(young.items.length, 0, 'the busy desktop was interrupted for an optional review');
      data.idleAtMs.push(elapsed());
      await command('idle', { value: true });
      data.firstIdleMs ||= elapsed();
    }
    const pending = await until('one silent sender observed at idle', async () => {
      const page = await api('inbox?limit=10&after=' + cursor());
      assert.ok(!page.more && page.items.length <= silent.size);
      return page.items.length && page.items;
    }, 40_000);
    if (reset) await command('idle', { value: false });
    const batch = pending.map((row) => {
      const item = silent.get(names[row.uid - 1]);
      assert.ok(item && row.text === item.text, 'unexpected silent event');
      silent.delete(item.title);
      data.quietInboundMs.push(elapsed());
      return item;
    });
    // An additional review can complete while an earlier reply is pending.
    // Consume the whole observed batch in one cursor transaction.
    await runOnebot(await readInputs(batch));
    for (const _ of batch) data.quietConfirmedMs.push(elapsed());
  }
  await command('idle', { value: false });
  assert.equal(data.quietConfirmedMs.length, 4);
  if (reset) assert.equal(data.idleAtMs.length, 4);
  summary.quietTraffic.push(data);
  if (summary.quietTraffic.length > 64) summary.quietTraffic.shift();
}
