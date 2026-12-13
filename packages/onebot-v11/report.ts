import { createHmac } from 'node:crypto';
import { selfId } from '../shared/contracts.ts';
import type { InRow } from '../core/store.ts';
import type { Protocol } from './onebot.ts';

const seconds = () => Math.floor(Date.now() / 1000);
const heartbeat = 15000;
const limit = 65536;

async function responseBody(response: Response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const parts: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > limit) {
        await reader.cancel();
        throw Error('report_response_too_large');
      }
      parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts).toString('utf8').trim();
  } finally {
    reader.releaseLock();
  }
}

// Each inbound event is committed once, before the first byte leaves the process.
// Retry only a health probe after failure, never the ambiguous POST itself.
export class HttpReporter {
  private readonly stopSignal = new AbortController();
  private busy = false;
  private next?: NodeJS.Timeout;
  private backoff = 1000;
  private state: 'offline' | 'connecting' | 'connected' | 'error' = 'offline';
  private detail = '';
  private current?: number;
  get status() {
    return { state: this.state, detail: this.detail, events: this.state === 'connected', api: false };
  }
  constructor(
    readonly url: string,
    private readonly secret: string,
    readonly protocol: Protocol,
    readonly event: (row: InRow) => unknown,
    readonly reconnect: () => boolean,
  ) {}
  start() {
    if (!this.url) {
      this.state = 'error';
      this.detail = 'missing_report_url';
      return;
    }
    this.state = 'connecting';
    this.probe(true);
  }
  stop() {
    clearTimeout(this.next);
    this.stopSignal.abort();
    this.state = 'offline';
    if (this.current) this.protocol.store.finishReport(this.current, false);
  }
  private probe(first = false) {
    if (this.stopSignal.signal.aborted) return;
    if (this.busy) {
      this.schedule(500);
      return;
    }
    const online = this.protocol.online();
    const meta = first
      ? { meta_event_type: 'lifecycle', sub_type: 'connect' }
      : { meta_event_type: 'heartbeat', interval: heartbeat, status: { online, good: online } };
    void this.post({ time: seconds(), self_id: selfId, post_type: 'meta_event', ...meta });
  }
  private schedule(ms: number) {
    clearTimeout(this.next);
    this.next = setTimeout(() => this.probe(), ms);
  }
  push() {
    if (this.busy || this.state !== 'connected' || this.stopSignal.signal.aborted) return;
    const [row] = this.protocol.store.claimEvents(1, this.protocol.delivery ?? this.protocol.canSend());
    if (row) void this.post(this.event(row), row);
  }
  private async post(event: unknown, row?: InRow) {
    this.busy = true;
    this.current = row?.id;
    const signal = AbortSignal.any([this.stopSignal.signal, AbortSignal.timeout(15000)]);
    let accepted = false;
    try {
      const body = JSON.stringify(event);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Self-ID': String(selfId),
        'User-Agent': 'DouShanLuma/0.2 OneBot/11',
      };
      if (this.secret)
        headers['X-Signature'] = 'sha1=' + createHmac('sha1', this.secret).update(body).digest('hex');
      const response = await fetch(this.url, { method: 'POST', headers, body, redirect: 'manual', signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw Error(
          [401, 403].includes(response.status)
            ? 'authentication_failed'
            : response.status === 404
              ? 'endpoint_not_found'
              : 'report_http_error',
        );
      }
      accepted = true;
      const raw = await responseBody(response);
      if (this.stopSignal.signal.aborted) return;
      if (row && raw) {
        try {
          this.protocol.quickReply(row, JSON.parse(raw));
        } catch {
          // A bad or forbidden quick operation is never retried or attributed to another chat.
          this.protocol.store.audit('quick_reply_rejected', row.id);
        }
      }
      this.state = 'connected';
      this.detail = '';
      this.backoff = 1000;
      if (!row) this.schedule(heartbeat);
    } catch (err) {
      if (this.stopSignal.signal.aborted) return;
      const reason = err instanceof Error ? err.message : '';
      this.detail = signal.aborted
        ? 'connection_timeout'
        : [
              'authentication_failed',
              'endpoint_not_found',
              'report_http_error',
              'report_response_too_large',
            ].includes(reason)
          ? reason
          : 'connection_failed';
      this.state = 'error';
      clearTimeout(this.next);
      if (this.reconnect()) {
        this.schedule(this.backoff);
        this.backoff = Math.min(this.backoff * 2, 30000);
      }
    } finally {
      if (!this.stopSignal.signal.aborted && row) this.protocol.store.finishReport(row.id, accepted);
      this.busy = false;
      this.current = undefined;
    }
  }
}
