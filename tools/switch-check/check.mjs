import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { runTrial } from './trial.mjs';

const folder = import.meta.dirname;
const manifest = JSON.parse((await readFile(join(folder, 'identity.json'), 'utf8')).replace(/^\uFEFF/, ''));
const { version, runtimeSHA256, driverSHA256 } = manifest;
const bundled = manifest.kind === 'windows-runtime';
const serverFile = bundled ? '../dist/server.cjs' : 'server.cjs';
const identity = {
  driverSHA256,
  coreSHA256: manifest.files[serverFile],
  ...(bundled ? {} : { runtimeSHA256 }),
};
if (
  !/^\d+\.\d+\.\d+$/.test(version) ||
  !Object.values(identity).every((s) => /^[0-9a-f]{64}$/.test(s)) ||
  (bundled && driverSHA256 !== manifest.files['../DouShanLuma.Agent.dll'])
) {
  throw Error('Incorrect release information');
}
for (const name of [
  'check.mjs',
  serverFile,
  ...(bundled
    ? [
        '../DouShanLuma.Agent.dll',
        '../DouShanLuma.Check.dll',
        '../DouShanLuma.Check.runtimeconfig.json',
        '../DouShanLuma.Check.deps.json',
      ]
    : []),
  'node.exe',
  '../DouShanLuma.Check.exe',
  'trial.mjs',
  'test-home.mjs',
  'core-host.cjs',
  'panel.js',
  'panel.css',
  'index.html',
]) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(join(folder, name))) hash.update(chunk);
  if (hash.digest('hex') !== manifest.files[name]) throw Error('Self-check file mismatch');
}

const assets = new Map();
for (const [path, name, mime] of [
  ['/', 'index.html', 'text/html'],
  ['/panel.css', 'panel.css', 'text/css'],
  ['/panel.js', 'panel.js', 'text/javascript'],
])
  assets.set(path, { mime, bytes: await readFile(join(folder, name)) });
const blank = {
  version,
  profile: 'isolated-simulation',
  realContacts: false,
  realKeyboard: false,
  stage: 'idle',
  result: 'idle',
  revision: 0,
  active: 0,
  slow: true,
  started: null,
  ended: null,
  switches: 0,
  received: 0,
  confirmed: 0,
  ignored: 0,
  clicks: 0,
  typed: 0,
  restarted: false,
  receipts: [],
  inFlight: [],
  captures: 0,
  verifiedStorage: false,
  steps: [],
};
let state = structuredClone(blank);
let lastActivity = Date.now(),
  closing = false;
function change(patch) {
  if (patch.stage && patch.stage !== state.stage) {
    state.steps.push({ stage: patch.stage, ms: Date.now() - state.started });
  }
  state = { ...state, ...patch };
}
async function run(slow) {
  state = {
    ...structuredClone(blank),
    revision: state.revision + 1,
    slow,
    result: 'running',
    started: Date.now(),
  };
  try {
    const last = await runTrial(version, change, slow, bundled);
    change({ ...last, stage: 'done', result: 'pass', ended: Date.now() });
  } catch (error) {
    if (process.argv.includes('--diagnostics')) console.error(error);
    change({ active: 0, result: 'failed', ended: Date.now() });
  } finally {
    lastActivity = Date.now();
  }
}

function json(res, code, object) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(object));
}
function stopServer() {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  server.close();
  server.closeIdleConnections();
}
const server = createServer(
  { maxHeaderSize: 8192, requestTimeout: 8000, headersTimeout: 5000 },
  async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      );
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const host = '127.0.0.1:' + server.address()?.port;
      if (
        closing ||
        req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== 'http://' + host) ||
        (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))
      )
        return json(res, 403, { error: 'local_only' });
      if (req.method === 'GET' && assets.has(req.url)) {
        lastActivity = Date.now();
        const asset = assets.get(req.url);
        res.writeHead(200, { 'Content-Type': asset.mime + '; charset=utf-8' });
        return res.end(asset.bytes);
      }
      if (req.method === 'GET' && req.url === '/api/status') return json(res, 200, state);
      if (req.method === 'GET' && req.url === '/api/result.json') {
        if (!state.ended) return json(res, 409, { error: 'not_complete' });
        res.setHeader(
          'Content-Disposition',
          'attachment; filename="DouShanLuma-check-' + state.ended + '.json"',
        );
        return json(res, 200, { ...state, ...identity });
      }
      if (req.method !== 'POST' || !['/api/run', '/api/close'].includes(req.url))
        return json(res, 404, { error: 'not_found' });
      if (req.headers['x-dsl-check'] !== '1' || req.headers['content-type'] !== 'application/json')
        return json(res, 403, { error: 'invalid_headers' });
      if (
        req.headers['transfer-encoding'] ||
        !/^\d{1,3}$/.test(req.headers['content-length']) ||
        +req.headers['content-length'] > 96
      )
        return json(res, 413, { error: 'body_size' });
      let body = '';
      for await (const part of req) body += part;
      const value = JSON.parse(body);
      const close = req.url === '/api/close';
      if (
        !value ||
        !Number.isSafeInteger(value.revision) ||
        value.revision < 0 ||
        Object.keys(value).sort().join(',') !== (close ? 'revision' : 'revision,slow') ||
        (!close && typeof value.slow !== 'boolean')
      )
        return json(res, 400, { error: 'invalid_parameters' });
      if (state.result === 'running' || value.revision !== state.revision)
        return json(res, 409, { error: 'run_in_progress_or_superseded' });
      lastActivity = Date.now();
      if (close) {
        json(res, 200, { closed: true });
        stopServer();
        return;
      }
      void run(value.slow);
      return json(res, 202, state);
    } catch {
      if (!res.headersSent) json(res, 400, { error: 'invalid_request' });
      else res.destroy();
    }
  },
);
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && !server.listening) server.listen(0, '127.0.0.1');
  else throw err;
});
server.listen(17632, '127.0.0.1');
server.once('listening', () => console.log(server.address().port));
const timer = setInterval(() => {
  if (state.result !== 'running' && Date.now() - lastActivity >= 30 * 60_000) stopServer();
}, 15000);
timer.unref();
