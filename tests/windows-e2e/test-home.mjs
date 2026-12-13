// Synthetic tests only. Never accept a user-supplied data directory to delete.
// A module-scope "await using" runs after the test has stopped all child processes.
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export async function testHome(suite) {
  if (!['ui', 'console', 'e2e'].includes(suite)) throw Error('Unexpected test suite');
  const parent = await realpath(tmpdir());
  const prefix = 'dsl-' + suite + '-';
  const path = await mkdtemp(join(parent, prefix));
  const original = await lstat(path, { bigint: true });
  return {
    path,
    async [Symbol.asyncDispose]() {
      if (process.env.DSL_KEEP_TEST_DATA === '1') {
        console.log('Kept synthetic test data:', path);
        return;
      }
      const current = await lstat(path, { bigint: true });
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        current.dev !== original.dev ||
        current.ino !== original.ino ||
        (await realpath(path)) !== path ||
        dirname(path) !== parent ||
        !basename(path).startsWith(prefix) ||
        !/^[a-zA-Z0-9]{6}$/.test(basename(path).slice(prefix.length))
      )
        throw Error('Test directory changed, refusing cleanup');
      await rm(path, { recursive: true, maxRetries: 6, retryDelay: 150 });
    },
  };
}
