import type { DesktopAdapter } from '../adapter-sdk/adapter.ts';
import { Fault, type Outcome } from '../shared/contracts.ts';
import type { Store, Delivery, Route } from './store.ts';

export class Engine {
  private busy = false;
  private closed = false;
  private draining = false;
  private readonly waiters = new Map<number, Set<() => void>>();
  private unsaved?: { id: number; outcome: Outcome };
  constructor(
    readonly store: Store,
    readonly adapter: DesktopAdapter,
  ) {}
  get online() {
    const s = this.adapter.status;
    return s?.state === 'ready' && (!this.store.account() || this.store.account() === s.account);
  }
  delivery(route: Route): Delivery {
    const status = this.adapter.status;
    if (!status || !this.online) return 'pause';
    if (!status.chats) return status.canSend === false ? 'relay' : 'reply';
    const chat = status.chats.find(
      (c) => c.contact === route.contact && c.conversation === route.conversation,
    );
    if (
      !chat?.enabled ||
      !chat.bound ||
      ![
        'visible_chat_ready',
        'visible_receive_only',
        'visible_waiting_for_conversation',
        'visible_switching_conversation',
      ].includes(chat.detail)
    )
      return 'pause';
    return chat.allowReplies && status.canSend !== false ? 'reply' : 'relay';
  }
  // Reserving work is independent of actuating the desktop. Only a bound
  // route for this login can wait, and the caller must verify the exact
  // incoming source or already-issued OneBot grant inside the transaction.
  canDeferReply(route: Route) {
    const s = this.adapter.status;
    if (!s?.account || s.account !== this.store.account() || !s.account.startsWith('visible:')) return false;
    const chat = s.chats?.find((c) => c.contact === route.contact && c.conversation === route.conversation);
    if (!chat?.bound || !chat.enabled || !chat.allowReplies) return false;
    if (
      s.state === 'degraded' &&
      ['visible_minimized_reading', 'visible_window_minimized'].includes(s.detail)
    )
      return ['visible_minimized_reading', 'visible_window_minimized'].includes(chat.detail);
    return (
      (s.state === 'ready' || s.state === 'degraded') &&
      s.canSend !== false &&
      chat.followBackground &&
      [
        'visible_switch_retry',
        'target_row_changed',
        'target_row_unconfirmed',
        'sidebar_unconfirmed',
        'target_row_ambiguous_or_missing',
        'target_row_missing',
        'incomplete_tree',
        'visible_history_changed',
        'visible_source_ambiguous',
        'conversation_changed',
      ].includes(chat.detail)
    );
  }
  manualAvailability(route: Route): 'ready' | 'deferred' | 'blocked' {
    const delivery = this.delivery(route);
    if (delivery === 'reply') return 'ready';
    if (delivery !== 'pause' || !this.canDeferReply(route)) return 'blocked';
    const chat = this.adapter.status?.chats?.find(
      (c) => c.contact === route.contact && c.conversation === route.conversation,
    );
    return chat?.followBackground ? 'deferred' : 'blocked';
  }
  // The inbox cursor may advance before the next status heartbeat. Report
  // whether an exact reply can be submitted, including a temporary hold.
  annotateReplies<T extends { uid: number; flow: string; state: string | null }>(rows: T[]) {
    const policy = this.store.policy;
    const modes = new Map<number, ReturnType<Engine['manualAvailability']>>();
    return rows.map((row) => {
      let mode = modes.get(row.uid);
      if (!mode) {
        const route = this.store.route(row.uid);
        mode = route && this.store.permits(row.uid, policy) ? this.manualAvailability(route) : 'blocked';
        modes.set(row.uid, mode);
      }
      const canReply =
        !row.state && mode !== 'blocked' && ['queued', 'filtered', 'expired', 'reported'].includes(row.flow);
      const waiting = mode === 'deferred' && (canReply || row.state === 'pending');
      return { ...row, canReply, ...(waiting ? { replyDeferred: true } : {}) };
    });
  }
  beginShutdown() {
    this.draining = true;
  }
  get settling() {
    return this.busy || this.unsaved !== undefined;
  }
  stop() {
    this.closed = true;
    for (const group of this.waiters.values())
      for (const wake of group) wake();
  }
  // Only wake the matching protocol waiters AFTER the SQLite transaction
  // commits. Re-read the job, since duplicate receipts can become unknown.
  // Policy changes also finish jobs outside this class, so retain a timer.
  private changed(id: number, ms: number) {
    return new Promise<void>((resolve) => {
      const group = this.waiters.get(id) ?? new Set<() => void>();
      this.waiters.set(id, group);
      const wake = () => {
        clearTimeout(timer);
        group.delete(wake);
        if (!group.size) this.waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      group.add(wake);
    });
  }
  private saveOutcome() {
    if (!this.unsaved) return;
    const { id, outcome } = this.unsaved;
    this.store.finish(id, outcome);
    this.unsaved = undefined;
    for (const wake of this.waiters.get(id) ?? []) wake();
  }
  async tick() {
    if (this.busy || this.closed) return;
    this.saveOutcome();
    if (this.draining || !this.online) return;
    this.busy = true;
    try {
      for (const inspect of [true, false]) {
        if (this.closed || this.draining) break;
        const status = this.adapter.status;
        const panes =
          !inspect && status?.account?.startsWith('visible:')
            ? status.chats?.filter((chat) => chat.selected)
            : undefined;
        const selected = panes?.length === 1 && panes[0].detail === 'visible_chat_ready' ? panes[0] : undefined;
        const job = this.store.take(inspect, (route) => this.delivery(route), selected);
        if (!job) continue;
        let result: Outcome;
        try {
          result = await this.adapter.execute(job, inspect);
        } catch {
          result = { state: 'unknown', reason: 'ipc_outcome_unknown' };
        }
        if (!this.closed) {
          // A transient busy disk after an actual click must not strand a
          // 'working' job, nor should a retry call the adapter a second time.
          this.unsaved = { id: job.id, outcome: result };
          this.saveOutcome();
        }
      }
    } finally {
      this.busy = false;
    }
  }
  async wait(id: number, timeout = 90000) {
    const until = performance.now() + timeout;
    while (!this.closed && performance.now() < until) {
      const job = this.store.job(id);
      if (job?.state === 'sent' && job.outgoing) return job.outgoing;
      if (job?.state === 'failed') throw new Fault(1500, job.reason);
      if (job?.state === 'unknown') throw new Fault(1502, 'send_outcome_unknown');
      await this.changed(id, Math.max(1, Math.min(100, until - performance.now())));
    }
    throw new Fault(1501, 'queued_result_pending');
  }
}
