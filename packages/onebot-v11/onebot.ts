import { timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { z } from 'zod';
import { replyContent, Fault, selfId, projectVersion, type NetworkConfig } from '../shared/contracts.ts';
import type { DeliveryPolicy, InRow, Route, Store } from '../core/store.ts';
import { serveOneBot } from './http.ts';
import { HttpReporter } from './report.ts';

const action = z.object({
  action: z.string().min(1).max(100),
  params: z.record(z.string(), z.unknown()).default({}),
  echo: z.unknown().optional(),
});
const numericId = z
  .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER));
const segments = z.array(z.object({ type: z.literal('text'), data: z.object({ text: z.string() }) })).min(1);
// Validate the full decoded reply before folding layout breaks. Desktop sends
// use a single line and a rejected payload must not consume the incoming grant.
const botLine = replyContent
  .transform((s) => s.replace(/[\r\n\t\u2028\u2029]+/gu, ' '))
  .refine((s) => !/\p{Cc}/u.test(s));
const escapeCQ = (s: string) => s.replaceAll('&', '&amp;').replaceAll('[', '&#91;').replaceAll(']', '&#93;');
export function textOnly(v: unknown, autoEscape: unknown) {
  if (typeof v === 'string') {
    if (autoEscape !== true) {
      if (/\[CQ:/i.test(v)) throw new Fault(1400, 'unsupported_message_segment');
      v = v.replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');
    }
    return botLine.parse(v);
  }
  const parsed = segments.safeParse(v);
  if (!parsed.success) throw new Fault(1400, 'unsupported_message_segment');
  return botLine.parse(parsed.data.map((s) => s.data.text).join(''));
}
const frame = (message: string) => [{ type: 'text', data: { text: message } }];
const seconds = () => Math.floor(Date.now() / 1000);
const isTrue = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';
function replyText(message: unknown, autoEscape: unknown) {
  let source: number | undefined;
  if (Array.isArray(message) && message[0]?.type === 'reply') {
    source = numericId.parse(message[0]?.data?.id);
    message = message.slice(1);
  } else if (typeof message === 'string' && !isTrue(autoEscape)) {
    const m = /^\[CQ:reply,id=(\d+)\]/.exec(message);
    if (m) {
      source = numericId.parse(m[1]);
      message = message.slice(m[0].length);
    }
  }
  return { source, text: textOnly(message, isTrue(autoEscape)) };
}
function storedMessage(m: InRow & { direction: string }) {
  const incoming = m.direction === 'in';
  return {
    time: m.time,
    message_type: 'private',
    message_id: m.id,
    real_id: m.id,
    user_id: m.uid,
    self_id: selfId,
    message_seq: m.id,
    sender: { user_id: incoming ? m.uid : selfId, nickname: incoming ? m.name : 'DouShanLuma' },
    message: frame(m.text),
    raw_message: escapeCQ(m.text),
  };
}
export function privateEvent(m: InRow) {
  return {
    time: m.time,
    self_id: selfId,
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    user_id: m.uid,
    message_id: m.id,
    font: 0,
    sender: { user_id: m.uid, nickname: m.name },
    message: frame(m.text),
    raw_message: escapeCQ(m.text),
  };
}
// Only the loopback console can request local inspection. A JSON field or echo
// supplied by a peer cannot grant access to records that have never left this PC.
export const localInspector = Symbol('localInspector');
export class Protocol {
  constructor(
    readonly store: Store,
    readonly online: () => boolean,
    readonly waitResult: (id: number) => Promise<number>,
    readonly canSend: () => boolean = () => true,
    readonly delivery?: DeliveryPolicy,
    private readonly canQueueIssued?: (route: Route) => boolean,
  ) {}
  quickReply(row: InRow, raw: unknown) {
    const op = z
      .object({ reply: z.unknown().optional(), auto_escape: z.unknown().optional() })
      .strict()
      .parse(raw);
    if (op.reply === undefined || op.reply === null) return;
    const route = this.store.route(row.uid);
    if (
      !route ||
      (!this.canQueueIssued?.(route) &&
        (!this.online() || !this.canSend() || (this.delivery && this.delivery(route) !== 'reply')))
    )
      throw new Fault(1403, 'chat_not_writable');
    const { text, source } = replyText(op.reply, op.auto_escape);
    if (source !== undefined && source !== row.id) throw new Fault(1403, 'reply_source_mismatch');
    this.store.reserve(row.uid, text, null, row.id);
  }
  async respond(
    raw: unknown,
    connectionId: string | typeof localInspector = 'direct',
    onWebSocketJob?: (id: number) => void,
  ) {
    const echo = raw && typeof raw === 'object' && 'echo' in raw ? raw.echo : undefined;
    try {
      const a = action.parse(raw);
      const local = connectionId === localInspector;
      const visible = (uid: number) => {
        if (local) return true;
        if (!this.store.allows(uid)) return false;
        const route = this.store.route(uid);
        return !!route && (!this.delivery || this.delivery(route) !== 'pause');
      };
      let data: unknown;
      switch (a.action) {
        case 'get_login_info':
          data = { user_id: selfId, nickname: 'DouShanLuma' };
          break;
        case 'get_status':
          data = { online: this.online(), good: this.online() };
          break;
        case 'get_version_info':
          data = { app_name: 'DouShanLuma', app_version: projectVersion, protocol_version: 'v11' };
          break;
        case 'can_send_image':
        case 'can_send_record':
          data = { yes: false };
          break;
        case 'get_friend_list':
          data = this.store
            .contacts()
            .filter((c) => visible(c.id))
            .map(({ id, name }) => ({ user_id: id, nickname: name, remark: '' }));
          break;
        case 'get_stranger_info': {
          const uid = numericId.parse(a.params.user_id);
          const contact = this.store.contacts().find((c) => c.id === uid);
          if (!contact || !visible(uid)) throw new Fault(1404, 'contact_not_found');
          data = { user_id: uid, nickname: contact.name, sex: 'unknown', age: 0 };
          break;
        }
        case 'get_friend_msg_history': {
          const uid = numericId.parse(a.params.user_id);
          if (!this.store.route(uid) || !visible(uid)) throw new Fault(1404, 'contact_not_found');
          const count = numericId.parse(a.params.count ?? 20);
          if (count > 100) throw new Fault(1400, 'invalid_request');
          const before =
            a.params.message_seq == null || String(a.params.message_seq) === '0'
              ? undefined
              : numericId.parse(a.params.message_seq);
          data = { messages: this.store.history(uid, count, before, !local).map(storedMessage) };
          break;
        }
        case 'get_msg': {
          const m = this.store.message(numericId.parse(a.params.message_id), !local);
          if (!m || !visible(m.uid)) throw new Fault(1404, 'message_not_found');
          data = storedMessage(m);
          break;
        }
        case 'send_msg':
        case 'send_private_msg': {
          if (local) throw new Fault(1403, 'read_only_inspector');
          if (
            a.params.group_id !== undefined ||
            (a.params.message_type !== undefined && a.params.message_type !== 'private')
          )
            throw new Fault(1400, 'private_messages_only');
          if (a.params.self_id !== undefined && numericId.parse(a.params.self_id) !== selfId)
            throw new Fault(1403, 'bot_identity_mismatch');
          const uid = numericId.parse(a.params.user_id);
          const route = this.store.route(uid);
          if (!route || !this.canQueueIssued?.(route)) {
            if (!this.canSend()) throw new Fault(1500, 'adapter_receive_only');
            if (route && this.delivery && this.delivery(route) !== 'reply')
              throw new Fault(1403, 'chat_not_writable');
          }
          const { text, source } = replyText(a.params.message, a.params.auto_escape);
          const e =
            a.echo === undefined
              ? null
              : createHash('sha256')
                  .update(JSON.stringify([connectionId, a.echo]))
                  .digest('hex');
          const id = this.store.reserve(uid, text, e, source, !!onWebSocketJob);
          onWebSocketJob?.(id);
          data = { message_id: await this.waitResult(id) };
          break;
        }
        default:
          throw new Fault(1404, 'unsupported_action');
      }
      return { status: 'ok', retcode: 0, data, echo };
    } catch (err) {
      const f =
        err instanceof Fault
          ? err
          : err instanceof z.ZodError
            ? new Fault(1400, 'invalid_request')
            : new Fault(1500, 'internal_error');
      return { status: 'failed', retcode: f.code, data: null, message: f.message, wording: f.message, echo };
    }
  }
}

type Role = 'universal' | 'api' | 'event';
export class Gateway {
  private listener?: Server;
  private reporter?: HttpReporter;
  private wss?: WebSocketServer;
  private retry?: NodeJS.Timeout;
  private generation = 0;
  private delay = 500;
  private sockets = new Set<WebSocket>();
  private events?: WebSocket;
  private api?: WebSocket;
  private inflight = 0;
  private resultWrites = 0;
  private draining = false;
  get settling() {
    return this.inflight > 0 || this.resultWrites > 0;
  }
  beginShutdown() {
    this.draining = true;
    clearTimeout(this.retry);
    this.reporter?.stop();
    this.reporter = undefined;
  }
  private link: 'offline' | 'connecting' | 'listening' | 'connected' | 'error' = 'offline';
  private error = '';
  get state() {
    if (this.reporter) return this.reporter.status;
    return {
      state: this.link,
      detail: this.error,
      events: this.connected,
      api: this.api?.readyState === WebSocket.OPEN,
    };
  }
  get connected() {
    return this.reporter?.status.events ?? this.events?.readyState === WebSocket.OPEN;
  }
  constructor(
    readonly protocol: Protocol,
    readonly reconnect: () => boolean,
  ) {}
  stop() {
    this.generation++;
    this.reporter?.stop();
    this.reporter = undefined;
    clearTimeout(this.retry);
    for (const s of this.sockets) s.terminate();
    this.sockets.clear();
    this.events = undefined;
    this.api = undefined;
    this.wss?.close();
    const listener = this.listener;
    listener?.close();
    if (listener && this.draining) {
      const cleanup = setTimeout(() => listener.closeAllConnections(), 650);
      cleanup.unref();
      listener.once('close', () => clearTimeout(cleanup));
    }
    this.wss = undefined;
    this.listener = undefined;
    this.link = 'offline';
    this.error = '';
    this.protocol.store.retireGrants();
  }
  start(config: NetworkConfig) {
    if (this.draining) return;
    this.stop();
    const gen = this.generation;
    if (config.mode === 'http') {
      this.reporter = new HttpReporter(
        config.reportUrl || '',
        config.reportSecret || '',
        this.protocol,
        privateEvent,
        this.reconnect,
      );
      this.reporter.start();
      return;
    }
    if (config.mode === 'forward') {
      const h = createServer((req, res) => {
        void serveOneBot(req, res, config.token, this.protocol, () => this.generation === gen && !this.draining);
      });
      h.requestTimeout = 15000;
      h.headersTimeout = 10000;
      this.listener = h;
      const wss = new WebSocketServer({ noServer: true, maxPayload: 65536 });
      this.wss = wss;
      const tokenDigest = createHash('sha256').update(config.token).digest();
      h.on('upgrade', (req, socket, head) => {
        if (this.draining || gen !== this.generation) {
          socket.destroy();
          return;
        }
        let url: URL;
        try {
          url = new URL(req.url || '/', 'http://127.0.0.1');
        } catch {
          socket.destroy();
          return;
        }
        const path = url.pathname.replace(/\/$/, '') || '/';
        const roles: Record<string, Role> = {
          '/': 'universal',
          '/ws': 'universal',
          '/api': 'api',
          '/event': 'event',
        };
        const role = Object.hasOwn(roles, path) ? roles[path] : undefined;
        if (!role) {
          socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          return;
        }
        const auth = req.headers.authorization;
        const credential = auth
          ? (/^(?:Bearer|Token) (.+)$/i.exec(auth)?.[1] ?? '')
          : url.searchParams.get('access_token') || '';
        if (!timingSafeEqual(tokenDigest, createHash('sha256').update(credential).digest())) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          return;
        }
        if ((role !== 'api' && this.events) || (role !== 'event' && this.api)) {
          socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, gen, role, true));
      });
      h.on('error', () => {
        if (gen === this.generation) {
          this.link = 'error';
          this.error = 'listen_failed';
        }
      });
      h.listen(config.forwardPort, '127.0.0.1', () => {
        if (gen === this.generation) this.link = 'listening';
      });
      return;
    }
    if (!config.url) return;
    const connect = () => {
      if (this.draining || gen !== this.generation) return;
      this.link = 'connecting';
      const ws = new WebSocket(config.url, {
        headers: {
          Authorization: 'Bearer ' + config.token,
          'X-Self-ID': String(selfId),
          'X-Client-Role': 'Universal',
          'User-Agent': 'DouShanLuma/0.2 OneBot/11',
        },
        maxPayload: 65536,
        handshakeTimeout: 7000,
        followRedirects: false,
      });
      this.attach(ws, gen, 'universal', false, () => {
        if (!this.reconnect()) {
          this.link = 'offline';
          return;
        }
        this.retry = setTimeout(connect, this.delay + Math.floor(Math.random() * 250));
        this.delay = Math.min(30000, this.delay * 2);
      });
    };
    connect();
  }
  private send(ws: WebSocket, x: unknown, job?: number) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (job !== undefined) this.resultWrites++;
    try {
      ws.send(JSON.stringify(x), (err) => {
        if (job !== undefined) this.resultWrites--;
        if (err) return ws.terminate();
        if (job !== undefined && this.api === ws && ws.readyState === WebSocket.OPEN) {
          try {
            this.protocol.store.responseWritten(job);
          } catch {
            // Retaining the durable deadline is safer than another grant
            // if the receipt could not be committed, even during shutdown.
            this.error = 'response_record_failed';
          }
        }
      });
    } catch {
      if (job !== undefined) this.resultWrites--;
      ws.terminate();
    }
  }
  private attach(ws: WebSocket, gen: number, role: Role, forward: boolean, again?: () => void) {
    const connectionId = randomUUID();
    this.sockets.add(ws);
    let alive = true;
    let pulse: NodeJS.Timeout | undefined;
    const ready = () => {
      if (this.draining || gen !== this.generation) return;
      this.link = 'connected';
      this.error = '';
      this.delay = 500;
      if (role !== 'event') this.api = ws;
      const beat = () =>
        this.send(ws, {
          time: seconds(),
          self_id: selfId,
          post_type: 'meta_event',
          meta_event_type: 'heartbeat',
          status: { online: this.protocol.online(), good: this.protocol.online() },
          interval: 15000,
        });
      if (role !== 'api') {
        this.events = ws;
        this.send(ws, {
          time: seconds(),
          self_id: selfId,
          post_type: 'meta_event',
          meta_event_type: 'lifecycle',
          sub_type: 'connect',
        });
        beat();
      }
      pulse = setInterval(() => {
        if (!alive) {
          ws.terminate();
          return;
        }
        alive = false;
        ws.ping();
        if (role !== 'api') beat();
      }, 15000);
    };
    ws.on('pong', () => {
      alive = true;
    });
    ws.on('message', async (buf: RawData, binary: boolean) => {
      if (this.draining || gen !== this.generation || role === 'event' || this.api !== ws) return;
      if (binary || this.inflight >= 64) {
        ws.close(1008, 'invalid payload or capacity');
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(buf.toString());
      } catch {
        raw = null;
      }
      this.inflight++;
      try {
        let job: number | undefined;
        const reply = await this.protocol.respond(raw, connectionId, (id) => { job = id; });
        // Never forward an old result (or its echo) to a new API peer.
        if (this.api === ws) this.send(ws, reply, job);
      } finally {
        this.inflight--;
      }
    });
    ws.on('error', (err: NodeJS.ErrnoException) => {
      if (gen !== this.generation) return;
      this.error = /Unexpected server response: (401|403)\b/.test(err.message)
        ? 'authentication_failed'
        : /Unexpected server response: 404\b/.test(err.message)
          ? 'endpoint_not_found'
          : err.code === 'ECONNREFUSED'
            ? 'connection_refused'
            : err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN'
              ? 'dns_failed'
              : /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|TLS/.test(err.code || '')
                ? 'certificate_failed'
                : /timeout|timed out/i.test(err.message)
                  ? 'connection_timeout'
                  : 'connection_failed';
    });
    ws.on('close', () => {
      clearInterval(pulse);
      this.sockets.delete(ws);
      if (gen !== this.generation) return;
      if (this.events === ws) {
        this.events = undefined;
        this.protocol.store.retireGrants();
      }
      if (this.api === ws) this.api = undefined;
      this.link = this.sockets.size ? 'connected' : forward ? 'listening' : 'offline';
      if (!this.draining) again?.();
    });
    if (forward) ready();
    else ws.once('open', ready);
  }
  push() {
    if (this.draining) return;
    if (this.reporter) return this.reporter.push();
    const ws = this.events;
    if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 32768) return;
    for (const m of this.protocol.store.claimEvents(16, this.protocol.delivery ?? this.protocol.canSend(), 'websocket'))
      this.send(ws, privateEvent(m));
  }
}
