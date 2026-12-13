import type { FastifyInstance } from 'fastify';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Store } from '../../packages/core/store.ts';
import type { Engine } from '../../packages/core/engine.ts';
import { Fault, projectVersion } from '../../packages/shared/contracts.ts';

const session = z.object({ id: z.string().regex(/^[a-f0-9]{32}$/) });
const startRequest = z
  .object({
    uids: z.array(z.number().int().positive()).min(1).max(24),
    rounds: z.number().int().min(1).max(3).default(1),
  })
  .strict();

// Derive the preflight from the same route policy and receipt guard used
// when creating a test. An online agent alone does not prove a route works.
export function testSnapshot(store: Store, engine: Engine) {
  const agent = engine.adapter.status;
  const rules = store.policy;
  const receipts = store.checks.awaitingReceipt();
  const account = store.account();
  const mismatch = !!(account && agent?.account && account !== agent.account);
  const online = engine.online;
  const detail = mismatch ? 'account_mismatch' : agent?.detail || agent?.state || 'agent_offline';
  const contacts = store.contacts().map(({ id: uid, name }) => {
    const route = store.route(uid);
    const chat = agent?.chats?.find(
      (c) => c.contact === route?.contact && c.conversation === route.conversation,
    );
    const delivery = route ? engine.delivery(route) : 'pause';
    const issue = () => {
      if (mismatch || !agent) return detail;
      if (!store.permits(uid, rules)) return 'reply_disabled_or_filtered';
      if (receipts.has(uid)) return 'test_blocked_by_receipt';
      if (!route || (agent.chats && !chat)) return 'test_route_missing';
      if (chat && !chat.enabled) return 'visible_paused';
      if (chat && !chat.bound) return 'visible_open_to_bind';
      if (chat && !chat.allowReplies) return 'test_reply_required';
      if (!online) return detail;
      if (delivery === 'relay') return 'test_reply_required';
      if (delivery !== 'reply') return chat?.detail || 'agent_not_ready';
    };
    const block = issue();
    return {
      uid,
      name,
      selected: !!chat?.selected,
      switches: chat?.switches ?? 0,
      background: chat?.followBackground ?? !agent?.chats,
      writable: !block && delivery === 'reply',
      detail: block || chat?.detail || detail,
    };
  });
  return {
    version: projectVersion,
    online,
    now: store.now(),
    detail,
    contacts,
    session: store.checks.status(),
  };
}

export function desktopApi(
  app: FastifyInstance,
  context: () => { store: Store; engine: Engine; running: boolean },
) {
  app.get('/api/test', () => {
    const { store, engine } = context();
    return testSnapshot(store, engine);
  });
  app.post('/api/test', (req, res) => {
    const { store, engine } = context();
    const { uids, rounds } = startRequest.parse(req.body);
    if (!engine.online) return res.code(503).send({ error: 'agent_not_ready' });
    if (
      uids.length > 1 &&
      engine.adapter.status?.chats?.some((c) => {
        const uid = store.uid(c.contact, c.conversation);
        return uid && uids.includes(uid) && !c.followBackground;
      })
    )
      throw new Fault(1409, 'test_background_required');
    const run = store.checks.start(uids, rounds, (route) => engine.delivery(route));
    return res.code(201).send(run);
  });
  app.get('/api/test/:id', (req) => {
    const { id } = session.parse(req.params);
    const run = context().store.checks.status(id);
    if (!run) throw new Fault(1404, 'test_not_found');
    return run;
  });
  app.post('/api/test/:id/stop', (req) => {
    const { id } = session.parse(req.params);
    return context().store.checks.stop(id);
  });
  app.get('/api/outbox/:id', (req) => {
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const { store, engine } = context();
    const job = store.job(id);
    if (!job) throw new Fault(1404, 'job_not_found');
    return {
      id,
      uid: job.uid,
      sourceId: job.source,
      state: job.state,
      ...(job.state === 'pending' && engine.manualAvailability(job) === 'deferred'
        ? { replyDeferred: true }
        : {}),
      reason: job.reason || null,
      origin: job.origin,
      attempts: job.attempts,
      outgoingId: job.outgoing,
      createdAt: job.created,
    };
  });
  let readers = 0;
  app.get('/api/inbox', { exposeHeadRoute: false }, async (req, res) => {
    if (req.headers['x-dsl-local'] !== '1') throw new Fault(1403, 'local_header_required');
    const { after, uid, limit, waitMs } = z
      .object({
        after: z.coerce.number().int().nonnegative().optional(),
        uid: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        waitMs: z.coerce.number().int().min(0).max(20000).default(0),
      })
      .strict()
      .parse(req.query);
    if (readers >= 24) return res.code(503).send({ error: 'stream_limit' });
    readers++;
    try {
      const { store, engine } = context();
      const until = performance.now() + waitMs;
      let batch = store.inbox(after, uid, limit);
      while (!batch.items.length && performance.now() < until && !res.raw.destroyed && context().running) {
        await sleep(Math.min(180, until - performance.now()));
        if (!context().running || res.raw.destroyed) break;
        batch = store.inbox(batch.cursor, uid, limit);
      }
      return { ...batch, items: engine.annotateReplies(batch.items) };
    } finally {
      readers--;
    }
  });
}
