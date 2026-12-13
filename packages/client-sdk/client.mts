import { z } from 'zod';

export type ClientOptions = {
  /** Local WebUI port. URLs and remote hosts are deliberately not accepted. */
  port?: number;
  timeoutMs?: number;
  /** Diagnostics by default. Private reads and manual replies require explicit selection. */
  access?: 'diagnostics' | 'history' | 'reply';
};
export type ChatHealth = {
  uid: number | null;
  detail: string;
  enabled: boolean;
  bound: boolean;
  followBackground: boolean;
  allowReplies: boolean;
  permitted: boolean;
  delivery: 'pause' | 'relay' | 'reply';
};
export type Health = {
  version: string;
  online: boolean;
  enabled: boolean;
  mode: 'http' | 'reverse' | 'forward';
  accountMismatch: boolean;
  network: { state: string; detail: string; events: boolean; api: boolean };
  counts: { received: number; sent: number; failed: number; unknown: number };
  agent: null | {
    state: string;
    detail: string;
    version: string;
    canSend: boolean;
    restoreMinimized: boolean;
  };
  chats: ChatHealth[];
};
export type Activity = {
  id: number;
  time: number;
  event: string;
  ref: number | null;
  reason?: string | null;
};
export type MessageRecord = {
  id: number;
  uid: number;
  time: number;
  name: string;
  text: string;
  flow: string;
  reply: string | null;
  state: string | null;
  reason: string | null;
  origin: 'manual' | 'onebot' | 'test' | null;
  sent: number | null;
  canReply: boolean;
  replyDeferred?: boolean;
};

const id = z.number().int().positive();
const code = z.string().regex(/^[a-z0-9_]{0,120}$/);
const version = z.string().regex(/^[0-9.]{0,40}$/);
const flag = z.boolean();
const counter = z.number().int().nonnegative();
// Strip unexpected fields at the SDK boundary. Local debugging tools cannot
// inadvertently forward a newer server's private fields to an MCP client.
const healthSchema = z.object({
  version,
  online: flag,
  enabled: flag,
  mode: z.enum(['http', 'reverse', 'forward']),
  accountMismatch: flag,
  network: z.object({ state: code, detail: code, events: flag, api: flag }),
  counts: z.object({ received: counter, sent: counter, failed: counter, unknown: counter }),
  agent: z.object({ state: code, detail: code, version, canSend: flag, restoreMinimized: flag }).nullable(),
  chats: z
    .array(
      z.object({
        uid: id.nullable(),
        detail: code,
        enabled: flag,
        bound: flag,
        followBackground: flag,
        allowReplies: flag,
        permitted: flag,
        delivery: z.enum(['pause', 'relay', 'reply']),
      }),
    )
    .max(24),
});
const activitySchema = z
  .array(z.object({ id, time: counter, event: code, ref: id.nullable(), reason: code.nullish() }))
  .max(60);
const messageSchema = z
  .array(
    z.object({
      id,
      uid: id,
      time: id,
      name: z.string(),
      text: z.string(),
      flow: code,
      reply: z.string().nullable(),
      state: code.nullable(),
      reason: code.nullable(),
      origin: z.enum(['manual', 'onebot', 'test']).nullable(),
      sent: counter.nullable(),
      canReply: flag,
      replyDeferred: flag.optional(),
    }),
  )
  .max(50);

export class BridgeError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
  ) {
    super(code);
    this.name = 'BridgeError';
  }
}

export class DouShanLumaClient {
  readonly #base: string;
  readonly #timeout: number;
  readonly #access: NonNullable<ClientOptions['access']>;
  constructor(options: ClientOptions = {}) {
    const cfg = z
      .object({
        port: z.number().int().min(1024).max(65535).default(17631),
        timeoutMs: z.number().int().min(100).max(30000).default(5000),
        access: z.enum(['diagnostics', 'history', 'reply']).default('diagnostics'),
      })
      .strict()
      .safeParse(options);
    if (!cfg.success) throw new BridgeError('invalid_options');
    this.#base = 'http://127.0.0.1:' + cfg.data.port + '/api/';
    this.#timeout = cfg.data.timeoutMs;
    this.#access = cfg.data.access;
  }
  async #request<T>(path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const timeout = AbortSignal.timeout(this.#timeout);
    try {
      const res = await fetch(this.#base + path, {
        method: body === undefined ? 'GET' : 'POST',
        signal: timeout,
        redirect: 'error',
        cache: 'no-store',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-DSL-Local': '1' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (
        !res.headers.get('content-type')?.startsWith('application/json') ||
        Number(res.headers.get('content-length')) > 4194304
      ) {
        await res.body?.cancel();
        throw new BridgeError('invalid_response', res.status);
      }
      const result: unknown = await res.json();
      if (!res.ok) {
        const issue = z.object({ error: code }).safeParse(result);
        throw new BridgeError(issue.success ? issue.data.error : 'request_rejected', res.status);
      }
      const value = schema.safeParse(result);
      if (!value.success) throw new BridgeError('invalid_response', res.status);
      return value.data;
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw new BridgeError(timeout.aborted ? 'timeout' : 'core_unavailable');
    }
  }
  health(): Promise<Health> {
    return this.#request('health', healthSchema);
  }
  async activity(limit = 15): Promise<Activity[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 60) throw new BridgeError('invalid_limit');
    return (await this.#request('activity', activitySchema)).slice(0, limit);
  }
  async messages(uid: number, options: { before?: number; limit?: number } = {}): Promise<MessageRecord[]> {
    if (this.#access === 'diagnostics') throw new BridgeError('history_disabled');
    const q = z
      .object({ uid: id, before: id.optional(), limit: id.max(50).default(20) })
      .strict()
      .safeParse({ ...options, uid });
    if (!q.success) throw new BridgeError('invalid_query');
    const params = new URLSearchParams({ uid: String(uid), limit: String(q.data.limit) });
    if (q.data.before) params.set('before', String(q.data.before));
    const rows = await this.#request('messages?' + params, messageSchema);
    if (rows.some((m) => m.uid !== uid)) throw new BridgeError('recipient_mismatch');
    return rows;
  }
  /** Queue an explicitly selected source once. 'pending' is not a delivery receipt. */
  async reply(
    messageId: number,
    uid: number,
    text: string,
  ): Promise<{ id: number; state: string; replyDeferred?: boolean }> {
    if (this.#access !== 'reply') throw new BridgeError('reply_disabled');
    if (
      !id.safeParse(messageId).success ||
      !id.safeParse(uid).success ||
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > 4096 ||
      /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text)
    )
      throw new BridgeError('invalid_reply');
    return this.#request(
      'messages/' + messageId + '/reply',
      z.object({ id, state: code, replyDeferred: flag.optional() }),
      { uid, text },
    );
  }
  /** Yields a process-local revision at connection and after changes. Re-read
   * health or activity after each notification. Revisions are not message IDs. */
  async *changes(signal?: AbortSignal): AsyncGenerator<number, void, void> {
    const stop = new AbortController();
    const combined = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const deadline = setTimeout(() => stop.abort(), this.#timeout);
    try {
      const response = await fetch(this.#base + 'changes', {
        signal: combined,
        redirect: 'error',
        cache: 'no-store',
      });
      clearTimeout(deadline);
      if (
        !response.ok ||
        !response.body ||
        !response.headers.get('content-type')?.startsWith('text/event-stream')
      )
        throw new BridgeError('stream_unavailable', response.status);
      const lines = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = '';
      try {
        for (;;) {
          const { value, done } = await lines.read();
          if (done) return;
          pending += value;
          if (pending.length > 65536) throw new BridgeError('invalid_stream');
          const parts = pending.split('\n');
          pending = parts.pop()!;
          for (const line of parts) {
            const n = /^data: (\d{1,15})\r?$/.exec(line);
            if (n) yield Number(n[1]);
          }
        }
      } finally {
        await lines.cancel().catch(() => {});
        lines.releaseLock();
      }
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof BridgeError) throw error;
      throw new BridgeError(stop.signal.aborted ? 'timeout' : 'core_unavailable');
    } finally {
      clearTimeout(deadline);
      stop.abort();
    }
  }
}
