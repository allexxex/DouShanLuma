import { createConnection, type Socket } from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  agentStatus,
  Fault,
  incoming,
  chatReply,
  type ChatCommand,
  type ChatReply,
  outcome,
  type AgentStatus,
  type Outcome,
  type SendJob,
  type Incoming,
} from '../../packages/shared/contracts.ts';
import type { DesktopAdapter } from '../../packages/adapter-sdk/adapter.ts';

export class AgentPipe implements DesktopAdapter {
  private socket?: Socket;
  private authenticated = false;
  private last = 0;
  private info: AgentStatus | null = null;
  private pending = new Map<string, (r: Outcome) => void>();
  private configuring = new Map<string, (r: ChatReply) => void>();
  private reconnectTimer?: NodeJS.Timeout;
  private stopped = false;
  private workingSet: number | null = null;
  get workerMemoryMB() {
    return this.status ? this.workingSet : null;
  }
  get heartbeatAgeMs() {
    return this.authenticated && this.last ? Math.max(0, Date.now() - this.last) : null;
  }
  get status() {
    return this.authenticated && Date.now() - this.last < 20000 ? this.info : null;
  }
  constructor(
    readonly pipe: string,
    readonly secret: string,
    readonly ingest: (e: Incoming) => void,
    readonly onStatus?: (status: AgentStatus) => void,
  ) {}
  start() {
    if (this.stopped) return;
    const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + this.pipe : this.pipe;
    const s = createConnection(path);
    this.socket = s;
    let carry = '',
      nonce = '',
      challenge = '';
    const mac = (v: string) => createHmac('sha256', this.secret).update(v).digest('hex');
    s.setEncoding('utf8');
    // A single worker owns both desktop calls and the status poll. During a
    // slow call there may be no traffic even though a receipt is on its way.
    // Do not discard the result before the existing 25 s operation deadline.
    // Stale status still gates new work, and a real close still fails the call.
    s.setTimeout(20000);
    s.on('timeout', () => {
      if (this.socket !== s || !this.authenticated || this.pending.size === 0) s.destroy();
    });
    s.on('data', (chunk: string) => {
      try {
        carry += chunk;
        let i: number;
        while ((i = carry.indexOf('\n')) >= 0) {
          if (i > 131072) throw Error();
          const m = JSON.parse(carry.slice(0, i));
          carry = carry.slice(i + 1);
          if (!this.authenticated) {
            if (m.type === 'hello' && !nonce && /^[\da-f]{64}$/.test(m.nonce)) {
              nonce = m.nonce;
              challenge = randomBytes(32).toString('hex');
              this.send({ type: 'auth', challenge, proof: mac('core|' + nonce + '|' + challenge) });
              continue;
            }
            const expected = mac('agent|' + nonce + '|' + challenge);
            if (
              !nonce ||
              m.type !== 'ready' ||
              typeof m.proof !== 'string' ||
              !/^[\da-f]{64}$/.test(m.proof) ||
              !timingSafeEqual(Buffer.from(expected), Buffer.from(m.proof))
            )
              throw Error();
            this.authenticated = true;
            this.last = Date.now();
            continue;
          }
          if (m.type === 'status') {
            this.info = agentStatus.parse(m.data);
            this.workingSet =
              Number.isSafeInteger(m.workerMemoryMB) && m.workerMemoryMB >= 0 ? m.workerMemoryMB : null;
            this.last = Date.now();
            this.onStatus?.(this.info);
          } else if (m.type === 'incoming') {
            const e = incoming.parse(m.data);
            let rejected: string | undefined;
            try {
              this.ingest(e);
            } catch (err) {
              if (!(err instanceof Fault) || err.code !== 1403) throw err;
              rejected = err.message;
            }
            this.send({
              type: rejected ? 'reject' : 'ack',
              reason: rejected,
              account: e.account,
              conversation: e.conversation,
              nativeId: e.nativeId,
            });
          } else if (m.type === 'chat_result') {
            this.configuring.get(m.request)?.(chatReply.parse(m.data));
          } else if (m.type === 'result') {
            const resolve = this.pending.get(m.request);
            if (resolve) resolve(outcome.parse(m.data));
          } else throw Error();
        }
        if (carry.length > 131072) throw Error();
      } catch {
        s.destroy();
      }
    });
    s.on('error', () => {});
    s.on('close', () => {
      this.authenticated = false;
      this.info = null;
      this.workingSet = null;
      this.socket = undefined;
      for (const done of this.pending.values()) done({ state: 'unknown', reason: 'ipc_disconnected' });
      for (const done of this.configuring.values()) done({ ok: false, error: 'ipc_disconnected' });
      if (!this.stopped) this.reconnectTimer = setTimeout(() => this.start(), 1000);
    });
  }
  private send(o: unknown) {
    this.socket?.write(JSON.stringify(o) + '\n');
  }
  configure(command: ChatCommand): Promise<ChatReply> {
    const status = this.status;
    if (!status) return Promise.resolve({ ok: false, error: 'agent_offline' });
    if (!status.chats || !status.revision)
      return Promise.resolve({ ok: false, error: status.chats ? status.detail : 'managed_profile' });
    if (this.configuring.size) return Promise.resolve({ ok: false, error: 'configuration_busy' });
    const request = randomBytes(12).toString('hex');
    return new Promise((resolve) => {
      const finish = (reply: ChatReply) => {
        clearTimeout(timer);
        this.configuring.delete(request);
        resolve(reply);
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'agent_timeout' }), 15000);
      this.configuring.set(request, finish);
      this.send({ type: 'chat', request, command });
    });
  }
  execute(j: SendJob, reconcile: boolean): Promise<Outcome> {
    if (!this.status)
      return Promise.resolve({ state: reconcile ? 'unknown' : 'retry', reason: 'agent_offline' });
    const request = randomBytes(12).toString('hex');
    return new Promise((resolve) => {
      const finish = (r: Outcome) => {
        clearTimeout(timer);
        this.pending.delete(request);
        resolve(r);
      };
      const timer = setTimeout(() => {
        finish({ state: 'unknown', reason: 'agent_timeout' });
        this.socket?.destroy();
      }, 25000);
      this.pending.set(request, finish);
      this.send({
        type: reconcile ? 'inspect' : 'send',
        request,
        job: {
          id: j.id,
          account: j.account,
          contact: j.contact,
          conversation: j.conversation,
          sourceNativeId: j.sourceNativeId,
          text: j.text,
        },
      });
    });
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.socket?.destroy();
  }
}
