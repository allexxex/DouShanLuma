import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import pino from 'pino';
import { createStream } from 'rotating-file-stream';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { Store } from '../../packages/core/store.ts';
import { Engine } from '../../packages/core/engine.ts';
import { Gateway, Protocol, localInspector } from '../../packages/onebot-v11/onebot.ts';
import {
  chatCommand,
  singleLine,
  Fault,
  rules,
  networkConfig,
  projectVersion,
} from '../../packages/shared/contracts.ts';
import { dataHome, prepare } from './config.ts';
import { AgentPipe } from './pipe.ts';
import { ChangeFeed } from './changes.ts';
import { desktopApi } from './desktop.ts';
import { ServiceMonitor } from './reliability.ts';
import { createInterface } from 'node:readline';
import { settleBeforeExit } from './settle.ts';

async function main() {
  const port = z.coerce
    .number()
    .int()
    .min(1024)
    .max(65535)
    .parse(process.env.DSL_PORT || 17631);
  const host = '127.0.0.1',
    authority = host + ':' + port;
  const app = Fastify({ logger: false, bodyLimit: 65536 });
  const changes = new ChangeFeed();
  const cfg = prepare(dataHome);
  const logdir = join(dataHome, 'logs');
  mkdirSync(logdir, { recursive: true });
  const stream = createStream('core.log', { path: logdir, size: '2M', interval: '1d', maxFiles: 7 });
  const log = pino({ base: { app: 'DouShanLuma' } }, stream);
  let network = cfg.net;
  // Acquire the single local listener before opening the queue or changing its recovery state.
  let store: Store, pipe: AgentPipe, engine: Engine, gateway: Gateway;
  let monitor: ServiceMonitor;
  let tick: NodeJS.Timeout | undefined;
  let running = false;
  app.addHook('onRequest', async (req, res) => {
    if (
      req.headers.host !== authority ||
      (req.headers.origin && req.headers.origin !== 'http://' + authority)
    )
      return res.code(403).send({ error: 'local_origin_required' });
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-dsl-local'] !== '1')
      return res.code(403).send({ error: 'local_header_required' });
    if (!running) return res.code(503).send({ error: 'starting' });
    res
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Content-Type-Options', 'nosniff')
      .header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      );
    if (req.url.startsWith('/api/')) res.header('Cache-Control', 'no-store');
  });
  // An HTTP request may have passed onRequest before shutdown but still
  // be uploading its body. Re-check just before any handler can mutate state.
  app.addHook('preHandler', async (_req, res) => {
    if (!running) return res.code(503).send({ error: 'stopping' });
  });
  app.setErrorHandler((e, _req, res) => {
    if (e instanceof Fault)
      return res.code(e.code === 1403 ? 403 : e.code === 1404 ? 404 : 409).send({ error: e.message });
    res
      .code(e instanceof z.ZodError ? 400 : 500)
      .send({ error: e instanceof z.ZodError ? 'invalid_settings' : 'request_failed' });
  });
  const statusSnapshot = () => {
    const agent = pipe.status;
    const owner = store.account();
    return {
      version: projectVersion,
      agent: agent && {
        ...agent,
        chats: agent.chats?.map((chat) => ({
          ...chat,
          uid: owner === agent.account ? store.uid(chat.contact, chat.conversation) : undefined,
        })),
      },
      accountMismatch: !!(agent?.account && owner && owner !== agent.account),
      online: engine.online,
      network: gateway.state,
      mode: network.mode,
      counts: store.counts(),
      enabled: store.policy.enabled,
    };
  };
  app.get('/api/status', statusSnapshot);
  desktopApi(app, () => ({ store, engine, running }));
  app.get('/api/reliability', () => ({
    ...monitor.snapshot(engine, pipe.heartbeatAgeMs),
    workerMemoryMB: pipe.workerMemoryMB,
  }));
  // Whitelist every field. Developer tools do not need names, native IDs,
  // conversation fingerprints, endpoint URLs, credentials or message bodies.
  app.get('/api/health', () => {
    const s = statusSnapshot();
    return {
      version: s.version,
      online: s.online,
      enabled: s.enabled,
      mode: s.mode,
      accountMismatch: s.accountMismatch,
      network: s.network,
      counts: s.counts,
      agent: s.agent && {
        state: s.agent.state,
        detail: s.agent.detail,
        version: s.agent.version,
        canSend: s.agent.canSend !== false,
        restoreMinimized: !!s.agent.restoreMinimized,
      },
      chats: (s.agent?.chats ?? []).map((c) => ({
        uid: c.uid ?? null,
        detail: c.detail,
        enabled: c.enabled,
        bound: c.bound,
        followBackground: c.followBackground,
        allowReplies: c.allowReplies,
        selected: !!c.selected,
        switches: c.switches ?? 0,
        permitted: !!c.uid && store.permits(c.uid),
        delivery: c.uid
          ? engine.delivery({ uid: c.uid, contact: c.contact, conversation: c.conversation })
          : 'pause',
      })),
    };
  });
  app.get('/api/changes', { exposeHeadRoute: false }, (_req, reply) => changes.subscribe(reply));
  app.get('/api/messages', (req) => {
    const positive = z.coerce.number().int().positive();
    const query = z
      .object({
        limit: positive.max(150).optional(),
        before: positive.optional(),
        uid: positive.optional(),
        q: z.string().trim().max(256).optional(),
        state: z
          .enum([
            'open',
            'busy',
            'sent',
            'failed',
            'unknown',
            'filtered',
            'queued',
            'relay_attempted',
            'reported',
            'later_outgoing',
            'unconfirmed',
          ])
          .optional(),
      })
      .strict()
      .parse(req.query);
    return engine.annotateReplies(store.logs(query));
  });
  app.get('/api/activity', () => store.activity());
  app.post('/api/reconnect', () => {
    if (network.mode === 'reverse' && !network.url) throw new Fault(1409, 'missing_endpoint');
    if (network.mode === 'http' && !network.reportUrl) throw new Fault(1409, 'missing_report_url');
    if (gateway.state.events || gateway.state.api) throw new Fault(1409, 'already_connected');
    gateway.start(network);
    store.audit('reconnect_requested');
    return { started: true };
  });
  app.get('/api/contacts', () => store.contacts());
  app.post('/api/chats', async (req, res) => {
    const command = chatCommand.parse(req.body);
    if (command.operation === 'recover' || command.operation === 'rebase') {
      const agent = pipe.status;
      const chat = agent?.chats?.find((c) => c.contact === command.contact);
      const uid = chat && store.uid(chat.contact, chat.conversation);
      if (!uid || agent?.account !== store.account()) throw new Fault(1403, 'conversation_mismatch');
      if (!store.canRecover(uid)) throw new Fault(1409, 'recovery_pending');
    }
    if (command.operation === 'add') {
      const owner = store.account();
      if (owner && owner !== 'visible:' + command.account) throw new Fault(1403, 'account_mismatch');
    }
    const reply = await pipe.configure(
      command.operation === 'add'
        ? { ...command, expectedConversation: store.conversation(command.contact) }
        : command,
    );
    if (!reply.ok) return res.code(reply.error === 'agent_offline' ? 503 : 409).send(reply);
    if (command.operation === 'update') store.audit(command.enabled ? 'chat_updated' : 'chat_paused');
    if (command.operation === 'rebase') store.audit('chat_rebased');
    return reply;
  });
  app.post('/api/messages/:id/reply', (req, res) => {
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const { uid, text } = z
      .object({
        uid: z.number().int().positive(),
        text: singleLine,
      })
      .strict()
      .parse(req.body);
    const route = store.route(uid);
    const availability = route ? engine.manualAvailability(route) : 'blocked';
    if (availability === 'blocked') {
      if (!engine.online) return res.code(409).send({ error: 'agent_not_ready' });
      throw new Fault(1403, 'chat_not_writable');
    }
    const job = store.manualReply(id, uid, text);
    const state = store.job(job)?.state;
    const waiting = availability === 'deferred' && state === 'pending';
    return res.code(202).send({ id: job, state, ...(waiting ? { replyDeferred: true } : {}) });
  });
  app.post('/api/inspect', async (req) => {
    const data = z
      .object({
        action: z.enum([
          'get_status',
          'get_login_info',
          'get_version_info',
          'get_friend_list',
          'get_stranger_info',
          'get_msg',
          'get_friend_msg_history',
          'can_send_image',
          'can_send_record',
        ]),
        params: z.record(z.string(), z.unknown()).optional(),
      })
      .strict()
      .parse(req.body);
    return gateway.protocol.respond(data, localInspector);
  });
  app.get('/api/settings', () => ({
    rules: store.policy,
    network: {
      mode: network.mode,
      url: network.url,
      reportUrl: network.reportUrl || '',
      hasReportSecret: !!network.reportSecret,
      forwardPort: network.forwardPort,
      hasToken: !!network.token,
    },
  }));
  app.put('/api/settings', async (req, res) => {
    const body = z
      .object({ rules: rules.optional(), network: networkConfig.partial().strict().optional() })
      .strict()
      .parse(req.body);
    const next = networkConfig.parse({ ...network, ...body.network });
    if (next.mode === 'http' && !next.reportUrl) return res.code(400).send({ error: 'missing_report_url' });
    if (next.mode === 'forward' && next.forwardPort === port)
      return res.code(400).send({ error: 'port_in_use_by_webui' });
    const prevReconnect = store.policy.reconnect;
    const changed = JSON.stringify(next) !== JSON.stringify(network);
    if (changed) {
      cfg.save(next);
      network = next;
    }
    if (body.rules) store.setPolicy(body.rules);
    if (changed || prevReconnect !== store.policy.reconnect) gateway.start(network);
    return { saved: true };
  });
  const assets = process.env.DSL_WEB || resolve('dist', 'web');
  if (existsSync(join(assets, 'index.html'))) {
    await app.register(staticFiles, { root: resolve(assets), prefix: '/' });
    app.get('/test', (_req, reply) => reply.header('Cache-Control', 'no-store').sendFile('index.html'));
  }
  await app.listen({ host, port });
  store = new Store(join(dataHome, 'messages.sqlite'));
  monitor = new ServiceMonitor(store, Number(process.env.DSL_CORE_RESTARTS) || 0);
  let knownBindings = '';
  pipe = new AgentPipe(
    cfg.pipe,
    cfg.secret,
    (e) => store.ingest(e),
    (status) => {
      if (!status.account || !status.chats || !status.revision) return;
      const signature = JSON.stringify([status.account, status.revision, status.chats.map((c) => c.bound)]);
      if (knownBindings !== signature) {
        store.syncChats(status.account, status.chats);
        knownBindings = signature;
      }
    },
  );
  engine = new Engine(store, pipe);
  gateway = new Gateway(
    new Protocol(
      store,
      () => engine.online,
      (id) => engine.wait(id),
      () => pipe.status?.canSend !== false,
      (route) => engine.delivery(route),
      (route) => engine.canDeferReply(route),
    ),
    () => store.policy.reconnect,
  );
  pipe.start();
  gateway.start(network);
  running = true;
  let previousLink = '';
  let lastPulse = -Infinity;
  tick = setInterval(() => {
    try {
      const link = gateway.state;
      const networkState = link.detail || link.state;
      monitor.observe(pipe.status);
      if (previousLink !== networkState) {
        store.audit('network_' + networkState);
        previousLink = networkState;
      }
      if (engine.online) gateway.push();
      void engine.tick().catch(() => log.error('queue_tick_failed'));
      changes.update(() =>
        JSON.stringify([
          store.one<{ n: number }>('SELECT total_changes() n')?.n,
          pipe.status,
          link,
          network.mode,
        ]),
      );
      if (process.env.DSL_CORE_PULSE === '1' && performance.now() - lastPulse >= 2000) {
        process.stdout.write('dsl-core-alive\n');
        lastPulse = performance.now();
      }
    } catch {
      log.error('event_tick_failed');
    }
  }, 200);
  log.info('core_started');
  const quit = async () => {
    if (!running) return;
    running = false;
    clearInterval(tick);
    changes.close();
    commands?.close();
    try {
      if (!await settleBeforeExit(engine, gateway)) log.warn('shutdown_settle_timeout');
    } catch {
      log.warn('shutdown_settle_failed');
    }
    gateway.stop();
    engine.stop();
    pipe.stop();
    // Release outstanding long polls first. A client that never finishes
    // a request body must not consume the rest of the tray's exit budget.
    const closeIdle = setTimeout(() => app.server.closeAllConnections(), 650);
    try {
      await app.close();
    } finally {
      clearTimeout(closeIdle);
    }
    store.close();
    log.info('core_stopped');
    stream.end();
  };
  // The tray owns this inherited input pipe. There is deliberately no HTTP
  // shutdown API or global process lookup. Standalone Core keeps its old CLI.
  const commands = process.env.DSL_CORE_CONTROL === 'stdin-v1' &&
      process.env.DSL_CORE_PULSE === '1' && !process.stdin.isTTY
    ? createInterface({ input: process.stdin, terminal: false })
    : undefined;
  commands?.on('line', (line) => {
    if (line === 'dsl-core-stop') void quit();
  });
  process.once('SIGINT', () => void quit());
  process.once('SIGTERM', () => void quit());
}
main().catch(() => {
  console.error('DouShanLuma Core 启动失败，请检查本机端口、配置文件和数据目录。');
  process.exit(1);
});
