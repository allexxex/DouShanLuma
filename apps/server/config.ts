import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { networkConfig, type NetworkConfig } from '../../packages/shared/contracts.ts';
export const dataHome = process.env.DSL_HOME || join(process.env.LOCALAPPDATA || homedir(), 'DouShanLuma');
export function prepare(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const secretPath = join(dir, 'ipc.key');
  if (!existsSync(secretPath)) {
    try {
      writeFileSync(secretPath, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  const secret = readFileSync(secretPath, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(secret)) throw Error('invalid IPC key file');
  const path = join(dir, 'connection.json');
  const save = (v: NetworkConfig) => {
    writeFileSync(path + '.tmp', JSON.stringify(networkConfig.parse(v), null, 2), { mode: 0o600 });
    renameSync(path + '.tmp', path);
  };
  if (!existsSync(path))
    save({ mode: 'reverse', url: '', forwardPort: 6700, token: randomBytes(32).toString('base64url') });
  const net = networkConfig.parse(JSON.parse(readFileSync(path, 'utf8')));
  return {
    secret,
    pipe: 'DouShanLuma-' + createHash('sha256').update(secret).digest('hex').slice(0, 16),
    net,
    save,
  };
}
