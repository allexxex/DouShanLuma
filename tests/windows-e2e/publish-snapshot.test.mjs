import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { publishSnapshot } from './publish-snapshot.mjs';

test('the previous complete snapshot stays available until one successful rename', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsl-snapshot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'run.json'), temp = target + '.tmp';
  await writeFile(target, '{"round":1}');
  await writeFile(temp, '{"round":2}');
  const locked = ['EPERM', 'EBUSY', 'EACCES'];
  const waits = [];
  await publishSnapshot(temp, target, async (src, dst) => {
    assert.equal(src, temp);
    assert.equal(dst, target);
    const code = locked.shift();
    if (code) throw Object.assign(new Error('reader still open'), { code });
    await rename(src, dst);
  }, async (ms) => {
    waits.push(ms);
    assert.equal(await readFile(target, 'utf8'), '{"round":1}');
    assert.equal(await readFile(temp, 'utf8'), '{"round":2}');
  });
  assert.deepEqual(waits, [20, 40, 80]);
  assert.equal(await readFile(target, 'utf8'), '{"round":2}');
  await assert.rejects(readFile(temp), { code: 'ENOENT' });
});

test('a permanent sharing violation remains an error after a bounded wait', async () => {
  const failure = Object.assign(new Error('locked'), { code: 'EPERM' });
  let tries = 0, waited = 0;
  await assert.rejects(publishSnapshot('tmp', 'report', async () => {
    tries++;
    throw failure;
  }, async ms => { waited += ms; }), e => e === failure);
  assert.equal(tries, 7);
  assert.equal(waited, 1260);
});

test('missing temporary files and storage errors fail on the first attempt', async () => {
  for (const code of ['ENOENT', 'ENOSPC', 'EIO']) {
    const failure = Object.assign(new Error(code), { code });
    await assert.rejects(publishSnapshot('tmp', 'report', async () => { throw failure; },
      async () => assert.fail('unexpected retry')), e => e === failure);
  }
});
