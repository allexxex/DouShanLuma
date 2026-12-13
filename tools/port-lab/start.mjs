// Disposable Windows API lab. The only network destination is the private
// release Core created by desktop.mjs. No account or server URL is accepted.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { testHome } from '../engine/runtime/test-home.mjs';
import { createSession, Problem } from './session.mjs';
import { runtime } from './desktop.mjs';

const directory = import.meta.dirname;
const readJson = async (f) => JSON.parse((await readFile(f, 'utf8')).replace(/^\uFEFF/, ''));
const engine = await readJson(join(runtime, 'identity.json'));
const build = await readJson(join(directory, 'release.json'));
if (!/^\d+\.\d+\.\d+$/.test(engine.version) || engine.version !== build.version
    || engine.driverSHA256 !== build.worker || engine.runtimeSHA256 !== build.runtime)
  throw Error('wrong_release');
async function check(base, file, expected) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(join(base, file))) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw Error('file_mismatch');
}
for (const f of ['../DouShanLuma.Check.exe', 'node.exe', 'server.cjs', 'core-host.cjs', 'test-home.mjs'])
  await check(runtime, f, engine.files[f]);
for (const f of ['start.mjs', 'desktop.mjs', 'session.mjs', 'page.html', 'view.js', 'view.css', 'example.mjs'])
  await check(directory, f, build.files[f]);

const files = new Map();
for (const [url, file, type] of [
  ['/', 'page.html', 'text/html'], ['/view.js', 'view.js', 'text/javascript'],
  ['/view.css', 'view.css', 'text/css'], ['/example.mjs','example.mjs','text/javascript'],
]) files.set(url, { type, payload: await readFile(join(directory, file)) });

const reads = /^\/api\/(?:(?:health|reliability|contacts|test|test\/[a-f0-9]{32}|outbox\/[1-9]\d{0,15})|(?:inbox|messages)(?:\?[a-zA-Z0-9&=._%-]{1,2048})?)$/;
const writes = /^\/api\/(?:messages\/[1-9]\d{0,15}\/reply|test|test\/[a-f0-9]{32}\/stop)$/;
const controls = /^\/lab\/(deliver|restart|hide|select|close)$/;
function send(res, code, body) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
async function payload(req) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || ''))
    throw new Problem(415, 'json_required');
  if (req.headers['transfer-encoding'] || !/^\d{1,5}$/.test(req.headers['content-length'])
      || Number(req.headers['content-length']) > 65536)
    throw new Problem(413, 'body_size');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    return value;
  } catch { throw new Problem(400, 'invalid_json'); }
}

async function run() {
  await using home = await testHome('e2e');
  await writeFile(join(home.path, 'synthetic-window.flag'), 'synthetic only', { flag: 'wx' });
  const lab = await createSession(home.path, build.version);
  // Unblock outstanding long polls on exit without affecting other instances.
  const ending = new AbortController();
  let closing = false, lastUse = Date.now(), touched = Date.now(), timer;
  const close = () => {
    if (closing) return;
    closing = true;
    ending.abort();
    clearInterval(timer);
    server.close();
    server.closeIdleConnections();
  };
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 8000, headersTimeout: 5000 },
    async (req, res) => {
      res.once('finish', () => { if (closing) server.closeIdleConnections(); });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Security-Policy',
        "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-DSL-Mode', 'isolated-lab');
      try {
        const host = '127.0.0.1:' + server.address()?.port;
        if (closing || req.headers.host !== host
            || (req.headers.origin && req.headers.origin !== 'http://' + host)
            || (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])))
          throw new Problem(403, 'local_origin_required');
        const url = req.url, get = req.method === 'GET', post = req.method === 'POST';
        if (get && files.has(url)) {
          const file = files.get(url);
          lastUse = touched = Date.now();
          if (url === '/example.mjs') res.setHeader('Content-Disposition', 'attachment; filename="example.mjs"');
          res.writeHead(200, { 'Content-Type': file.type + '; charset=utf-8' });
          return res.end(file.payload);
        }
        if (req.headers['x-dsl-instance'] && req.headers['x-dsl-instance'] !== lab.instance)
          throw new Problem(409, 'new_session');
        if ((post || url.startsWith('/lab/') || url.startsWith('/api/inbox')) && req.headers['x-dsl-local'] !== '1')
          throw new Problem(403, 'local_header_required');
        if (get && url === '/lab/state') {
          touched = Date.now();
          return send(res, 200, lab.state());
        }
        if (post && controls.test(url)) {
          if (req.headers['x-dsl-instance'] !== lab.instance) throw new Problem(409, 'new_session');
          const data = await payload(req);
          lastUse = touched = Date.now();
          if (url === '/lab/close') {
            if (Object.keys(data).length) throw new Problem(400, 'invalid_parameters');
            send(res, 200, { closed: true });
            close();
            return;
          }
          return send(res, 202, await lab.control(url.slice(5), data));
        }
        if ((get && reads.test(url)) || (post && writes.test(url))) {
          const data = post ? await payload(req) : undefined;
          lastUse = touched = Date.now();
          const cancel = new AbortController();
          res.once('close', () => cancel.abort());
          const signal = get ? AbortSignal.any([cancel.signal, ending.signal]) : cancel.signal;
          const { status, body } = await lab.proxy(url.slice(5), data, signal);
          return send(res, status, body);
        }
        throw new Problem(404, 'not_in_lab');
      } catch (e) {
        if (e instanceof Problem) send(res, e.status, { error: e.message });
        else send(res, 503, { error: 'temporarily_unavailable' });
      }
    });
  try {
    try {
      server.listen(17633, '127.0.0.1');
      await once(server, 'listening');
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    const done = once(server, 'close');
    process.stdin.once('end', close);
    process.stdin.resume();
    timer = setInterval(() => {
      if (Date.now() - lastUse > 30 * 60_000) return close();
      if (Date.now() - touched < 5000 || lab.state().pending.length || !lab.state().checked) void lab.update();
    }, 520);
    console.log(server.address().port);
    await done;
  } finally {
    clearInterval(timer);
    process.stdin.pause();
    if (server.listening) server.close();
    await lab.close();
  }
}
try { await run(); }
catch (e) {
  if (process.argv.includes('--diagnostics')) console.error(e);
  process.exitCode = 1;
}
