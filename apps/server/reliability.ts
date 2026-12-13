import type { AgentStatus } from '../../packages/shared/contracts.ts';
import type { Store } from '../../packages/core/store.ts';
import type { Engine } from '../../packages/core/engine.ts';

const available = new Set([
  'visible_chat_ready',
  'visible_receive_only',
  'visible_waiting_for_conversation',
  'visible_switching_conversation',
]);
const reason = (value?: string) => (value && /^[a-z][a-z_0-9]{0,79}$/.test(value) ? value : 'agent_offline');

// Persist transitions, not every poll or switch. Codes and local numeric IDs
// only. Operational history remains useful after restarting the web service.
export class ServiceMonitor {
  private previous = '';
  private changedAt: number;
  private readonly started: number;
  private readonly impaired = new Map<string, string>();
  private workerRestarts?: number;
  constructor(
    private readonly db: Store,
    private readonly coreRestarts = 0,
  ) {
    this.started = this.changedAt = db.now();
    if (coreRestarts > 0) db.audit('core_restarted', coreRestarts);
  }
  observe(s: AgentStatus | null) {
    if (s?.workerRestarts !== undefined && this.workerRestarts !== s.workerRestarts) {
      if (s.workerRestarts > 0 && (this.workerRestarts !== undefined || !this.coreRestarts))
        this.db.audit('worker_restarted', s.workerRestarts);
      this.workerRestarts = s.workerRestarts;
    }
    const state = s?.state ?? 'offline';
    const detail = reason(s?.detail || s?.state);
    const healthy =
      state === 'ready' && (available.has(detail) || detail === 'visible_multi_ready' || !s?.chats);
    const signature = healthy ? 'ready' : state + '/' + detail;
    if (signature !== this.previous) {
      this.db.audit('agent_' + state, null, healthy ? undefined : detail);
      this.previous = signature;
      this.changedAt = this.db.now();
    }
    if (!s?.chats || s.account !== this.db.account()) return;
    // A window-wide problem is already captured above. Do not repeat it once
    // per chat. Track individual route loss when the other routes still work.
    for (const chat of s.chats) {
      const key = chat.conversation;
      if (!chat.enabled) {
        this.impaired.delete(key);
        continue;
      }
      const problem = available.has(chat.detail) ? undefined : reason(chat.detail);
      const old = this.impaired.get(key);
      if (problem === old || (problem && problem === detail)) continue;
      const uid = this.db.uid(chat.contact, chat.conversation);
      if (!uid) continue;
      if (problem) {
        this.db.audit('chat_blocked', uid, problem);
        this.impaired.set(key, problem);
      } else {
        this.db.audit('chat_restored', uid);
        this.impaired.delete(key);
      }
    }
  }
  snapshot(engine: Engine, heartbeatAgeMs: number | null) {
    const now = this.db.now(),
      status = engine.adapter.status;
    const online = engine.online;
    const account = this.db.account();
    const mismatch = !!(account && status?.account && status.account !== account);
    const enabled = status?.chats?.filter((c) => c.enabled) ?? [];
    const ready = online ? enabled.filter((c) => c.bound && available.has(c.detail)) : [];
    const writable = ready.filter((c) => {
      const uid = this.db.uid(c.contact, c.conversation);
      return c.allowReplies && !!uid && this.db.permits(uid);
    });
    const queue = this.db.one<{ pending: number; working: number; unknown: number; oldest: number | null }>(
      `SELECT COUNT(*) FILTER (WHERE state='pending') pending,
              COUNT(*) FILTER (WHERE state='working') working,
              COUNT(*) FILTER (WHERE state='unknown') unknown, MIN(created) oldest
       FROM outbox WHERE state IN ('pending','working','unknown')`,
    )!;
    const mode = !status
      ? 'offline'
      : !mismatch && status.detail === 'visible_minimized_reading'
        ? 'passive'
        : !online
          ? 'blocked'
          : ready.length < enabled.length
            ? 'partial'
            : status.canSend === false || (status.chats && !writable.length)
              ? 'receive_only'
              : 'ready';
    return {
      now,
      mode,
      startedAt: this.started,
      changedAt: this.changedAt,
      heartbeatAgeMs,
      serviceMemoryMB: Math.round(process.memoryUsage.rss() / 1048576),
      detail: mismatch ? 'account_mismatch' : reason(status?.detail || status?.state),
      coreRestarts: this.coreRestarts,
      workerRestarts: status?.workerRestarts ?? this.workerRestarts ?? 0,
      enabled: enabled.length,
      ready: ready.length,
      writable: status?.canSend === false ? 0 : writable.length,
      followBackground: enabled.filter((c) => c.followBackground).length,
      auditBackground: !!status?.auditBackground,
      restoreMinimized: !!status?.restoreMinimized,
      ...queue,
      botRecovery: this.db.botRecovery(),
      oldestAgeMs: queue.oldest == null ? null : Math.max(0, now - queue.oldest),
      lastReceivedAt:
        this.db.one<{ time: number | null }>(
          "SELECT MAX(time) * 1000 time FROM messages WHERE direction='in'",
        )?.time ?? null,
      lastConfirmedAt:
        this.db.one<{ time: number | null }>(
          "SELECT MAX(time) * 1000 time FROM messages WHERE direction='out'",
        )?.time ?? null,
    };
  }
}
