// Both Windows end-to-end adapters run the same real, temporary local
// AstrBot service. The generated CA is private to the test Core process.
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function startLocalBot({ launch, port, home, env, token, wsPort, until, summary }) {
  assert.ok(env.DSL_ASTRBOT_PYTHON, 'DSL_ASTRBOT_PYTHON is required');
  assert.notEqual(env.NODE_TLS_REJECT_UNAUTHORIZED, '0', 'TLS verification is required');
  assert.equal(env.DSL_HOME, home);
  const assigned = new Set([wsPort, Number(env.DSL_PORT)]);
  const nextPort = async () => {
    for (let i = 0; i < 16; i++) {
      const value = await port();
      if (!assigned.has(value)) {
        assigned.add(value);
        return value;
      }
    }
    throw Error('Could not assign a dedicated loopback port');
  };
  let modelUrl = env.DSL_MODEL_URL;
  if (!modelUrl) {
    assert.ok(env.DSL_LLAMA_SERVER && env.DSL_GGUF, 'Set the local model or llama.cpp and GGUF paths');
    const llmPort = await nextPort();
    modelUrl = 'http://127.0.0.1:' + llmPort + '/v1';
    const model = launch(env.DSL_LLAMA_SERVER, [
      '-m', env.DSL_GGUF, '--host', '127.0.0.1', '--port', String(llmPort), '--alias', 'dsl-test',
      '-ngl', '0', '-t', '2', '-tb', '2', '-c', '4096', '-n', '80', '--temp', '0', '--no-webui',
    ]);
    await until('local model ready', async () => {
      assert.equal(model.exitCode, null, 'local model exited');
      const r = await fetch('http://127.0.0.1:' + llmPort + '/health', {
        redirect: 'error', signal: AbortSignal.timeout(1500),
      }).catch(() => null);
      if (!r) return false;
      await r.body?.cancel();
      return r.ok;
    }, 65000);
  }
  const endpoint = new URL(modelUrl);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname));
  assert.ok(['http:', 'https:'].includes(endpoint.protocol) && !endpoint.username && !endpoint.password);
  const path = fileURLToPath(new URL('../integration/astrbot_runtime.py', import.meta.url));
  const bot = launch(env.DSL_ASTRBOT_PYTHON, [path], {
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    DSL_MODEL_URL: modelUrl,
    DSL_ASTRBOT_PORT: String(await nextPort()),
    DSL_TLS_PORT: String(wsPort),
    DSL_TEST_TOKEN: token,
    ASTRBOT_ROOT: join(home, 'astrbot'),
  });
  env.NODE_EXTRA_CA_CERTS = join(home, 'astrbot', 'test-ca.pem');
  await until('temporary TLS listener', async () => {
    assert.equal(bot.exitCode, null, 'local AstrBot exited');
    const pem = await readFile(env.NODE_EXTRA_CA_CERTS, 'ascii').catch(() => '');
    return pem.includes('-----END CERTIFICATE-----');
  }, 60000);
  // Validate both generated certificates before a long test can start. A short
  // smoke test must catch a future regression without waiting for an expiry.
  const through = Date.now() + (process.argv.includes('--model-soak') ? 24 * 3600 : 1800) * 1000;
  for (const file of ['test-ca.pem', 'listener.pem']) {
    const certificate = new X509Certificate(await readFile(join(home, 'astrbot', file)));
    assert.ok(Date.parse(certificate.validFrom) <= Date.now() && Date.parse(certificate.validTo) > through,
      'temporary ' + file + ' lifetime does not cover scheduled reconnects');
  }
  summary.transport = 'wss, certificate chain and loopback IP SAN verified';
  return join(home, 'astrbot', 'model-evidence.json');
}
