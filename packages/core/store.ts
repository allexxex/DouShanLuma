import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { DesktopChecks } from './desktop-check.ts';
import {
  defaults,
  Fault,
  incoming,
  rules,
  selfId,
  type Incoming,
  type ChatStatus,
  type Outcome,
  type Rules,
  type SendJob,
} from '../shared/contracts.ts';

export type InRow = { id: number; uid: number; text: string; time: number; name: string; flow: string };
export type LogRow = InRow & {
  reply: string | null;
  state: string | null;
  reason: string | null;
  origin: string | null;
  sent: number | null;
};
export type LogQuery = { q?: string; before?: number; uid?: number; state?: string; limit?: number };
export type Job = SendJob & {
  uid: number;
  origin: string;
  state: string;
  reason: string;
  attempts: number;
  created: number;
  source: number;
  next: number;
  outgoing: number | null;
};
type Contact = { id: number; account: string; native: string; name: string };
export type Route = { uid: number; contact: string; conversation: string };
export type Delivery = 'reply' | 'relay' | 'pause';
export type DeliveryPolicy = (route: Route) => Delivery;
const replyGrantMs = 120_000;
// AstrBot's OneBot client may keep a per-session lock for 180 s if its
// action result is lost. Do not spend the next grant behind that lock.
// A successful result write releases the contact immediately.
const websocketRecoveryMs = 190_000;
const schema = `
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
PRAGMA synchronous=FULL;
PRAGMA busy_timeout=3000;
CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY CHECK(id=1), native TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS contacts(id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(native), native TEXT NOT NULL, name TEXT NOT NULL, UNIQUE(account,native));
CREATE TABLE IF NOT EXISTS conversations(id INTEGER PRIMARY KEY, uid INTEGER NOT NULL UNIQUE REFERENCES contacts(id), native TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, cid INTEGER NOT NULL REFERENCES conversations(id), native TEXT NOT NULL, direction TEXT NOT NULL, text TEXT NOT NULL, time INTEGER NOT NULL, flow TEXT NOT NULL, issued INTEGER, UNIQUE(cid,direction,native));
CREATE INDEX IF NOT EXISTS delivery_queue ON messages(flow,cid,id);
CREATE INDEX IF NOT EXISTS daily_messages ON messages(direction,time);
CREATE INDEX IF NOT EXISTS inbox_cursor ON messages(direction,id);
CREATE INDEX IF NOT EXISTS thread_cursor ON messages(cid,id);
CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY, source INTEGER NOT NULL UNIQUE REFERENCES messages(id), text TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL, created INTEGER NOT NULL, outgoing INTEGER REFERENCES messages(id), echo TEXT UNIQUE);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox(state,next);
CREATE INDEX IF NOT EXISTS outbox_outgoing ON outbox(outgoing);
CREATE INDEX IF NOT EXISTS outstanding_jobs ON outbox(source,id) WHERE state IN ('pending','working','unknown');
CREATE TABLE IF NOT EXISTS delivery_turns(turn INTEGER PRIMARY KEY AUTOINCREMENT,uid INTEGER NOT NULL UNIQUE REFERENCES contacts(id));
CREATE TABLE IF NOT EXISTS websocket_turns(
 uid INTEGER PRIMARY KEY REFERENCES contacts(id),
 source INTEGER NOT NULL UNIQUE REFERENCES messages(id),
 job INTEGER UNIQUE REFERENCES outbox(id),
 resume INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_logs(id INTEGER PRIMARY KEY, time INTEGER NOT NULL, event TEXT NOT NULL, ref INTEGER, reason TEXT);
`;
// Keep local-only records private even if an authenticated peer guesses a numeric ID.
// issued is set on event handoff and survives later changes to the flow label.
const sharedMessage = `((m.direction='in' AND m.issued IS NOT NULL) OR (m.direction='out' AND
  EXISTS(SELECT 1 FROM outbox shared WHERE shared.outgoing=m.id AND shared.origin='onebot')))`;
export class Store {
  readonly db: DatabaseSync;
  readonly checks: DesktopChecks;
  private readonly workInState: StatementSync;
  // Startup and recovery have no idle observation. Always preserve the
  // persisted turn order until all earlier work has drained.
  private idleObserved = false;
  private readonly queuedOrExpired: StatementSync;
  constructor(
    path: string,
    readonly now = () => Date.now(),
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(schema);
    const columns = this.all<{ name: string }>('PRAGMA table_info(outbox)').map((c) => c.name);
    if (!columns.includes('origin'))
      this.db.exec("ALTER TABLE outbox ADD COLUMN origin TEXT NOT NULL DEFAULT 'onebot'");
    if (!columns.includes('retry_blocked'))
      this.db.exec('ALTER TABLE outbox ADD COLUMN retry_blocked TEXT');
    if (!this.all<{ name: string }>('PRAGMA table_info(audit_logs)').some((c) => c.name === 'reason'))
      this.db.exec('ALTER TABLE audit_logs ADD COLUMN reason TEXT');
    this.db.exec("UPDATE outbox SET state='unknown',reason='core_restarted',next=0 WHERE state='working'");
    // An idle service can skip the writer lock and the full routing queries.
    // These probes grant nothing. Recheck all eligibility inside the original
    // transaction when work exists, including timeouts and reconciliation.
    this.workInState = this.db.prepare('SELECT 1 FROM outbox WHERE state=? LIMIT 1');
    this.queuedOrExpired = this.db.prepare(`SELECT 1 WHERE
      EXISTS(SELECT 1 FROM messages m JOIN conversations c ON c.id=m.cid
        WHERE m.flow='queued' AND NOT EXISTS(
          SELECT 1 FROM websocket_turns w WHERE w.uid=c.uid AND w.resume>?)) OR
      EXISTS(SELECT 1 FROM messages WHERE flow='issued' AND issued<?)`);
    this.checks = new DesktopChecks(this);
    this.checks.expire();
  }
  one<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const v = fn();
      this.db.exec('COMMIT');
      return v;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  audit(event: string, ref: number | null = null, reason?: string) {
    const safeReason = reason && /^[a-z][a-z_0-9]{0,79}$/.test(reason) ? reason : null;
    this.run(
      'INSERT INTO audit_logs(time,event,ref,reason) VALUES(?,?,?,?)',
      this.now(),
      event,
      ref,
      safeReason,
    );
  }
  get policy(): Rules {
    const row = this.one<{ value: string }>("SELECT value FROM settings WHERE key='rules'");
    return row ? rules.parse(JSON.parse(row.value)) : structuredClone(defaults);
  }
  allows(uid: number, p = this.policy) {
    return p.enabled && this.permits(uid, p);
  }
  permits(uid: number, p = this.policy) {
    return !p.block.includes(uid) && (!p.allow.length || p.allow.includes(uid));
  }
  // Once dispatched, a job might already have been clicked. Preserve its
  // receipt path but remember the revocation even across re-enable/restart.
  private revokeReplies(uid: number, reason: 'policy_changed' | 'chat_permission_changed', botOnly = false) {
    this.run(
      `UPDATE outbox SET retry_blocked=COALESCE(retry_blocked,?),
         reason=CASE WHEN state='pending' THEN ? ELSE reason END,
         state=CASE WHEN state='pending' THEN 'failed' ELSE state END
       WHERE state IN ('pending','working','unknown') AND (origin='onebot' OR ?=0)
         AND EXISTS (SELECT 1 FROM messages m JOIN conversations c ON c.id=m.cid
           WHERE m.id=outbox.source AND c.uid=?)`,
      reason, reason, Number(botOnly), uid,
    );
  }
  setPolicy(raw: Rules) {
    const p = rules.parse(raw);
    this.transaction(() => {
      this.run("INSERT OR REPLACE INTO settings VALUES('rules',?)", JSON.stringify(p));
      for (const { id } of this.all<Contact>('SELECT id FROM contacts'))
        if (!this.allows(id, p)) {
          if (!this.permits(id, p)) this.checks.revoke(id);
          this.run(
            "UPDATE messages SET flow=CASE WHEN flow='issued' THEN 'unconfirmed' ELSE 'filtered' END WHERE cid=(SELECT id FROM conversations WHERE uid=?) AND flow IN ('queued','issued')",
            id,
          );
          this.revokeReplies(id, 'policy_changed', this.permits(id, p));
        }
      this.audit('policy_updated');
    });
  }
  account() {
    return this.one<{ native: string }>('SELECT native FROM accounts WHERE id=1')?.native;
  }
  route(uid: number) {
    return this.one<Route>(
      'SELECT p.id uid,p.native contact,c.native conversation FROM contacts p JOIN conversations c ON c.uid=p.id WHERE p.id=?',
      uid,
    );
  }
  conversation(contact: string) {
    return this.one<{ native: string }>(
      'SELECT c.native FROM conversations c JOIN contacts p ON c.uid=p.id WHERE p.native=?',
      contact,
    )?.native;
  }
  uid(contact: string, conversation: string) {
    return this.one<{ id: number }>(
      'SELECT p.id FROM contacts p JOIN conversations c ON c.uid=p.id WHERE p.native=? AND c.native=?',
      contact,
      conversation,
    )?.id;
  }
  canRecover(uid: number) {
    return !this.one(
      `SELECT 1 FROM messages m JOIN conversations c ON c.id=m.cid LEFT JOIN outbox o ON o.source=m.id
       WHERE c.uid=? AND (m.flow IN ('queued','issued') OR o.state IN ('pending','working','unknown')) LIMIT 1`,
      uid,
    );
  }
  private lastDelivery(uid: number) {
    return this.one<{ value: Delivery }>('SELECT value FROM settings WHERE key=?', 'chat.mode.' + uid)?.value;
  }
  private bind(e: Pick<Incoming, 'account' | 'contact' | 'name' | 'conversation'>) {
    this.run('INSERT OR IGNORE INTO accounts VALUES(1,?)', e.account);
    if (this.account() !== e.account) throw new Fault(1403, 'account_mismatch');
    // Leave the bot numeric ID outside the contact ID sequence by skipping it on allocation.
    let c = this.one<Contact>('SELECT * FROM contacts WHERE account=? AND native=?', e.account, e.contact);
    if (!c) {
      const last = this.one<{ n: number }>('SELECT COALESCE(MAX(id),0) n FROM contacts')!.n;
      const id = last + 1 === selfId ? last + 2 : last + 1;
      this.run('INSERT INTO contacts VALUES(?,?,?,?)', id, e.account, e.contact, e.name);
      c = { id, account: e.account, native: e.contact, name: e.name };
    } else this.run('UPDATE contacts SET name=? WHERE id=?', e.name, c.id);
    this.run('INSERT OR IGNORE INTO conversations(uid,native) VALUES(?,?)', c.id, e.conversation);
    const conv = this.one<{ id: number; native: string }>(
      'SELECT id,native FROM conversations WHERE uid=?',
      c.id,
    );
    if (!conv || conv.native !== e.conversation) throw new Fault(1403, 'conversation_mismatch');
    return { c, conv };
  }
  // Only the authenticated Agent can declare a verified baseline. Do not insert a
  // synthetic incoming message just to make a new contact selectable in settings.
  syncChats(account: string, chats: ChatStatus[]) {
    if (!account.startsWith('visible:') || (this.account() && this.account() !== account)) return;
    this.transaction(() => {
      for (const chat of chats) {
        if (!chat.bound || chat.contact === account) continue;
        const existing = this.conversation(chat.contact);
        if (existing && existing !== chat.conversation) continue;
        const { c, conv } = this.bind({
          account,
          contact: chat.contact,
          name: chat.title,
          conversation: chat.conversation,
        });
        if (!existing) this.audit('chat_bound', c.id);
        // Save the permission boundary with the queue. A reconnect or restart
        // must never upgrade read-only backlog to automatic replies.
        const mode: Delivery = !chat.enabled ? 'pause' : chat.allowReplies ? 'reply' : 'relay';
        const previous = this.lastDelivery(c.id);
        this.run('INSERT OR REPLACE INTO settings VALUES(?,?)', 'chat.mode.' + c.id, mode);
        if (mode === 'reply') {
          if (previous && previous !== 'reply')
            this.run("UPDATE messages SET flow='filtered' WHERE cid=? AND flow='queued'", conv.id);
          continue;
        }
        // No old grants or unsent replies may spring back to life on re-enable.
        this.checks.revoke(c.id);
        this.run("UPDATE messages SET flow='unconfirmed' WHERE cid=? AND flow='issued'", conv.id);
        if (!chat.enabled)
          this.run("UPDATE messages SET flow='filtered' WHERE cid=? AND flow='queued'", conv.id);
        this.revokeReplies(c.id, 'chat_permission_changed');
      }
    });
  }
  ingest(raw: Incoming) {
    const e = incoming.parse(raw);
    if (e.contact === e.account) throw new Fault(1403, 'self_message');
    return this.transaction(() => {
      const { c, conv } = this.bind(e);
      const mode = this.lastDelivery(c.id);
      const forward = this.allows(c.id) && mode !== 'pause' && (!e.receiveOnly || mode === 'relay');
      const saved = this.run(
        "INSERT OR IGNORE INTO messages(cid,native,direction,text,time,flow) VALUES(?,?,'in',?,?,?)",
        conv.id,
        e.nativeId,
        e.text,
        e.time,
        e.laterOutgoingVisible ? 'later_outgoing' : forward ? 'queued' : 'filtered',
      );
      if (saved.changes === 1) {
        this.audit('incoming', Number(saved.lastInsertRowid));
        this.checks.accept(e, c.id, Number(saved.lastInsertRowid), mode === undefined || mode === 'reply');
      }
      return {
        inserted: saved.changes === 1,
        id: this.one<{ id: number }>(
          "SELECT id FROM messages WHERE cid=? AND direction='in' AND native=?",
          conv.id,
          e.nativeId,
        )!.id,
      };
    });
  }
  private holdWebSocket(uid: number, source: number, job: number | null, t: number) {
    // The reservation and its recovery deadline commit together. Keep only
    // the latest turn per contact. A delayed callback cannot free a new job.
    this.run(
      `INSERT INTO websocket_turns(uid,source,job,resume) VALUES(?,?,?,?)
       ON CONFLICT(uid) DO UPDATE SET source=excluded.source,job=excluded.job,resume=excluded.resume`,
      uid, source, job, t + websocketRecoveryMs,
    );
  }
  responseWritten(job: number) {
    this.run('DELETE FROM websocket_turns WHERE job=?', job);
  }
  botRecovery() {
    // Count queued messages only after loss of a grant or a completed action
    // without a result write. Never expose contact IDs, job IDs or content.
    return this.one<{ contacts: number; queued: number; nextAt: number | null }>(
      `SELECT COUNT(DISTINCT w.uid) contacts, COUNT(q.id) queued, MIN(w.resume) nextAt
       FROM websocket_turns w JOIN messages m ON m.id=w.source
       JOIN messages q ON q.cid=m.cid AND q.flow='queued'
       LEFT JOIN outbox o ON o.id=w.job
       WHERE w.resume>? AND (m.flow IN ('expired','unconfirmed') OR o.state IN ('sent','failed','unknown'))`,
      this.now(),
    )!;
  }
  claimEvents(limit = 16, reserveReply: boolean | DeliveryPolicy = true, transport: 'websocket' | 'direct' = 'direct') {
    const now = this.now();
    if (!this.queuedOrExpired.get(now, now - replyGrantMs)) return [];
    return this.transaction(() => {
      const t = this.now();
      this.run("UPDATE messages SET flow='expired' WHERE flow='issued' AND issued<?", t - replyGrantMs);
      const routes = this.all<Route & { waiting: number }>(
        `SELECT c.uid,p.native contact,c.native conversation,
          EXISTS(SELECT 1 FROM messages x WHERE x.cid=c.id AND x.flow='issued') waiting
          FROM conversations c JOIN contacts p ON p.id=c.uid
          WHERE EXISTS(SELECT 1 FROM messages m WHERE m.cid=c.id AND m.flow='queued')
            AND NOT EXISTS(SELECT 1 FROM websocket_turns w WHERE w.uid=c.uid AND w.resume>?)`,
        t,
      );
      const modes = new Map<number, Delivery>();
      for (const r of routes) {
        const mode = typeof reserveReply === 'function' ? reserveReply(r) : reserveReply ? 'reply' : 'relay';
        if (mode !== 'pause' && !(mode === 'reply' && r.waiting)) modes.set(r.uid, mode);
      }
      if (!modes.size) return [];
      const rows = this.all<InRow>(
        `SELECT m.id,c.uid,m.text,m.time,p.name,m.flow FROM messages m JOIN conversations c ON c.id=m.cid JOIN contacts p ON p.id=c.uid
        JOIN json_each(?) route ON CAST(route.key AS INTEGER)=c.uid
        WHERE m.flow='queued' AND (route.value='relay' OR NOT EXISTS(
          SELECT 1 FROM messages x WHERE x.cid=m.cid AND x.flow='queued' AND x.id<m.id))
        ORDER BY m.id LIMIT ?`,
        JSON.stringify(Object.fromEntries(modes)),
        limit,
      );
      for (const r of rows) {
        const flow = modes.get(r.uid) === 'reply' ? 'issued' : 'relay_attempted';
        this.run('UPDATE messages SET flow=?,issued=? WHERE id=?', flow, t, r.id);
        if (transport === 'websocket' && flow === 'issued') this.holdWebSocket(r.uid, r.id, null, t);
      }
      return rows;
    });
  }
  // OneBot has no event acknowledgement. Commit the grant before attempting a push.
  retireGrants() {
    this.run("UPDATE messages SET flow='unconfirmed' WHERE flow='issued'");
  }
  finishReport(id: number, confirmed: boolean) {
    this.run(
      "UPDATE messages SET flow=? WHERE id=? AND flow IN ('issued','relay_attempted')",
      confirmed ? 'reported' : 'unconfirmed',
      id,
    );
  }
  reserve(uid: number, text: string, echo: string | null, source?: number, viaWebSocket = false) {
    return this.transaction(() => {
      if (echo !== null) {
        const old = this.one<{ id: number; uid: number; text: string; source: number }>(
          `SELECT o.id,c.uid,o.text,o.source FROM outbox o JOIN messages m ON m.id=o.source JOIN conversations c ON c.id=m.cid WHERE o.echo=?`,
          echo,
        );
        if (old) {
          if (old.uid !== uid || old.text !== text || (source !== undefined && old.source !== source))
            throw new Fault(1409, 'echo_conflict');
          return old.id;
        }
      }
      if (!this.allows(uid)) throw new Fault(1403, 'reply_disabled_or_filtered');
      const m = this.one<{ id: number }>(
        `SELECT m.id FROM messages m JOIN conversations c ON c.id=m.cid WHERE c.uid=? AND m.flow='issued' AND m.issued>=?`,
        uid,
        this.now() - replyGrantMs,
      );
      if (!m) throw new Fault(1403, 'no_pending_incoming_for_recipient');
      if (source !== undefined && m.id !== source) throw new Fault(1403, 'reply_source_mismatch');
      const t = this.now();
      this.run("UPDATE messages SET flow='handled' WHERE id=?", m.id);
      const r = this.run(
        "INSERT INTO outbox(source,text,state,next,created,echo) VALUES(?,?,'pending',?,?,?)",
        m.id,
        text,
        t,
        t,
        echo,
      );
      const job = Number(r.lastInsertRowid);
      if (viaWebSocket) this.holdWebSocket(uid, m.id, job, t);
      else this.run('DELETE FROM websocket_turns WHERE source=?', m.id);
      this.audit('onebot_reply', job);
      return job;
    });
  }
  manualReply(source: number, uid: number, text: string) {
    return this.transaction(() => {
      const message = this.message(source);
      if (!message || message.direction !== 'in' || message.uid !== uid)
        throw new Fault(1403, 'reply_source_mismatch');
      if (!this.permits(uid)) throw new Fault(1403, 'reply_disabled_or_filtered');
      const prior = this.one<{ id: number; origin: string; text: string }>(
        'SELECT id,origin,text FROM outbox WHERE source=?',
        source,
      );
      if (prior) {
        if (prior.origin === 'manual' && prior.text === text) return prior.id;
        throw new Fault(1409, 'reply_already_reserved');
      }
      if (!['queued', 'filtered', 'expired', 'reported'].includes(message.flow))
        throw new Fault(1409, 'reply_in_progress');
      const now = this.now();
      this.run("UPDATE messages SET flow='handled' WHERE id=?", source);
      const r = this.run(
        "INSERT INTO outbox(source,text,state,next,created,origin) VALUES(?,?,'pending',?,?,'manual')",
        source,
        text,
        now,
        now,
      );
      const id = Number(r.lastInsertRowid);
      this.audit('manual_reply', id);
      return id;
    });
  }
  private jobsSql = `SELECT o.id,c.uid,o.origin,o.source,o.created,p.account,p.native contact,c.native conversation,m.native sourceNativeId,o.text,o.state,o.reason,o.attempts,o.next,o.outgoing
    FROM outbox o JOIN messages m ON m.id=o.source JOIN conversations c ON c.id=m.cid JOIN contacts p ON p.id=c.uid`;
  job(id: number) {
    return this.one<Job>(this.jobsSql + ' WHERE o.id=?', id);
  }
  take(reconcile: boolean, delivery?: DeliveryPolicy, selected?: Pick<Route, 'contact' | 'conversation'>) {
    if (!this.workInState.get(reconcile ? 'unknown' : 'pending')) {
      if (!reconcile && !this.idleObserved)
        this.idleObserved = !this.workInState.get('working') && !this.workInState.get('unknown');
      return;
    }
    const firstAfterIdle = !reconcile && this.idleObserved;
    if (!reconcile) this.idleObserved = false;
    return this.transaction(() => {
      const t = this.now();
      if (reconcile) {
        const job = this.one<Job>(
          this.jobsSql + " WHERE o.state='unknown' AND o.next<=? ORDER BY o.next,o.id LIMIT 1",
          t,
        );
        if (job) this.run('UPDATE outbox SET next=? WHERE id=?', t + 30000, job.id);
        return job;
      }
      if (this.one("SELECT 1 FROM outbox WHERE state='pending' AND origin='test' LIMIT 1"))
        this.checks.expire();
      const jobs = this.all<Job>(
        this.jobsSql +
          ` JOIN (
          SELECT MIN(active.id) firstId FROM outbox active INDEXED BY outstanding_jobs
          CROSS JOIN messages source ON source.id=active.source
          WHERE active.state IN ('pending','working','unknown') GROUP BY source.cid
        ) heads ON heads.firstId=o.id
        LEFT JOIN delivery_turns turn ON turn.uid=c.uid WHERE o.state='pending' AND o.next<=?
        ORDER BY COALESCE(turn.turn,0),o.next,o.id`,
        t,
      );
      // A new simultaneous burst can start in the pane that is already
      // selected. This is only a scheduling preference. Apply it once per
      // observed idle period, never ahead of a retry or a waiting head.
      if (
        firstAfterIdle &&
        selected &&
        jobs.length > 1 &&
        jobs.every((j) => !j.attempts && !j.reason && t >= j.created && t - j.created <= 1000)
      ) {
        const index = jobs.findIndex(
          (j) => j.contact === selected.contact && j.conversation === selected.conversation,
        );
        if (index > 0) jobs.unshift(...jobs.splice(index, 1));
      }
      for (const j of jobs) {
        const c = this.one<Contact>(
          'SELECT * FROM contacts WHERE account=? AND native=?',
          j.account,
          j.contact,
        )!;
        const mode = delivery?.(j);
        if (mode === 'pause') continue;
        const local = j.origin === 'manual' || j.origin === 'test';
        if (mode === 'relay' || !(local ? this.permits(c.id) : this.allows(c.id))) {
          this.finish(j.id, { state: 'failed', reason: 'policy_changed' });
          continue;
        }
        const used = this.one<{ n: number }>(
          `SELECT (
            SELECT COUNT(*) FROM messages sent INDEXED BY daily_messages
            CROSS JOIN outbox o ON o.outgoing=sent.id
            WHERE sent.direction='out' AND sent.time>? AND sent.cid=c.id AND o.state='sent'
          ) + (
            SELECT COUNT(*) FROM outbox o INDEXED BY outbox_due
            CROSS JOIN messages m ON m.id=o.source
            WHERE o.state IN ('working','unknown') AND o.created>? AND m.cid=c.id
          ) n FROM conversations c WHERE c.uid=?`,
          Math.floor((t - 60000) / 1000),
          t - 60000,
          c.id,
        )!.n;
        if (used >= this.policy.perMinute) {
          this.run("UPDATE outbox SET next=?,reason='rate_limited' WHERE id=?", t + 1000, j.id);
          continue;
        }
        // Only a conversation head can be eligible. After the initial
        // preference, least recently served wins until the whole queue
        // drains, including across restarts. Blocked routes consume no turn.
        this.run('INSERT OR REPLACE INTO delivery_turns(uid) VALUES(?)', j.uid);
        this.run("UPDATE outbox SET state='working',attempts=attempts+1 WHERE id=?", j.id);
        return j;
      }
    });
  }
  finish(id: number, r: Outcome) {
    const save = () => {
      const j = this.job(id);
      if (!j || ['sent', 'failed'].includes(j.state)) return;
      if (j.state === 'unknown' && r.state === 'retry' && r.reason !== 'no_recorded_invoke') {
        // A timeout during reconciliation is not proof that no click occurred.
        r = { state: 'unknown', reason: r.reason };
      }
      if (r.state === 'retry') {
        // A test may also have been stopped or expired while the adapter
        // was busy. Never publish a fresh pending job for a withdrawn turn.
        const blocked = this.one<{ reason: string | null }>(
          `SELECT COALESCE(o.retry_blocked, CASE
             WHEN d.state='cancelled' THEN 'test_cancelled'
             WHEN d.state='expired' OR d.expires<=? THEN 'test_expired' END) reason
           FROM outbox o LEFT JOIN desktop_checks d ON d.job=o.id WHERE o.id=?`,
          this.now(), id,
        );
        if (blocked?.reason) r = { state: 'failed', reason: blocked.reason };
      }
      if (r.state === 'sent') {
        const m = this.one<{ cid: number }>(
          'SELECT cid FROM messages WHERE id=(SELECT source FROM outbox WHERE id=?)',
          id,
        )!;
        const existing = this.one<{ id: number }>(
          "SELECT id FROM messages WHERE cid=? AND direction='out' AND native=?",
          m.cid,
          r.nativeId,
        );
        if (existing) {
          this.run(
            "UPDATE outbox SET state='unknown',reason='duplicate_receipt',next=? WHERE id=?",
            this.now() + 30000,
            id,
          );
          this.audit('send_unknown', id, 'duplicate_receipt');
          return;
        }
        const ins = this.run(
          "INSERT INTO messages(cid,native,direction,text,time,flow) VALUES(?,?,'out',?,?,'sent')",
          m.cid,
          r.nativeId,
          j.text,
          Math.floor(this.now() / 1000),
        );
        this.run(
          "UPDATE outbox SET state='sent',reason='',outgoing=? WHERE id=?",
          Number(ins.lastInsertRowid),
          id,
        );
        if (j.origin === 'test') this.checks.confirm(id);
      } else if (
        r.state === 'retry' &&
        j.account.startsWith('visible:') &&
        this.now() - j.created < 120_000 &&
        [
          'visible_switching_conversation',
          'visible_switch_retry',
          'visible_binding_in_progress',
          'visible_history_changed',
          'visible_source_ambiguous',
          'target_row_changed',
          'open_chat_unconfirmed',
          'conversation_changed',
          'incomplete_tree',
          'visible_editor_not_focused',
          'visible_keyboard_busy',
          'visible_window_minimized',
          'visible_editor_unavailable',
          'visible_send_unavailable',
          'visible_uia_pane_missing',
          'visible_draft_unconfirmed',
          'target_row_ambiguous_or_missing',
          'target_row_missing',
          'target_row_unconfirmed',
          'sidebar_unconfirmed',
          'window_changed',
          'desktop_inactive',
          'agent_offline',
        ].includes(r.reason)
      ) {
        // Waiting for focus or a verified contact is not an attempted send.
        // Retry soon without starving the other contacts. An ambiguous click
        // always goes through the separate, read-only reconciliation path.
        this.run(
          "UPDATE outbox SET state='pending',reason=?,next=?,attempts=MAX(0,attempts-1) WHERE id=?",
          r.reason,
          this.now() + 650,
          id,
        );
        if (j.reason !== r.reason) this.audit('send_waiting', id, r.reason);
        return;
      } else {
        const state = r.state === 'retry' ? (j.attempts >= 6 ? 'failed' : 'pending') : r.state;
        this.run(
          'UPDATE outbox SET state=?,reason=?,next=? WHERE id=?',
          state,
          r.reason,
          this.now() +
            (state === 'unknown'
              ? this.now() - j.created < 180_000
                ? 15_000
                : this.now() - j.created < 900_000
                  ? 90_000
                  : 300_000
              : Math.min(60000, 500 * 2 ** j.attempts)),
          id,
        );
      }
      if (j.state === 'unknown' && r.state === 'unknown' && j.reason === r.reason) return;
      this.audit(
        'send_' + (r.state === 'retry' && j.attempts >= 6 ? 'failed' : r.state),
        id,
        r.state === 'sent' ? undefined : r.reason,
      );
    };
    if (this.db.isTransaction) save();
    else this.transaction(save);
  }
  message(id: number, sharedOnly = false) {
    return this.one<InRow & { direction: string }>(
      `SELECT m.*,c.uid,p.name FROM messages m JOIN conversations c ON c.id=m.cid JOIN contacts p ON p.id=c.uid
        WHERE m.id=? ${sharedOnly ? 'AND ' + sharedMessage : ''}`,
      id,
    );
  }
  // Cursor is the local incoming message ID. Outgoing rows never appear in the
  // stream and a first read without an explicit cursor starts at the live edge.
  inbox(after?: number, uid?: number, limit = 50) {
    if (after === undefined) {
      const cursor = this.one<{ id: number }>(
        "SELECT COALESCE(MAX(id),0) id FROM messages WHERE direction='in'",
      )!.id;
      return { cursor, more: false, items: [] };
    }
    const rows = this.all<InRow & { jobId: number | null; state: string | null }>(
      `SELECT m.id,c.uid,m.time,p.name,m.text,m.flow,o.id jobId,o.state
       FROM messages m JOIN conversations c ON c.id=m.cid JOIN contacts p ON p.id=c.uid
       LEFT JOIN outbox o ON o.source=m.id WHERE m.direction='in' AND m.id>?
       AND (? IS NULL OR c.uid=?) ORDER BY m.id ASC LIMIT ?`,
      after,
      uid ?? null,
      uid ?? null,
      limit + 1,
    );
    const items = rows.slice(0, limit);
    return { cursor: items.at(-1)?.id ?? after, more: rows.length > limit, items };
  }
  history(uid: number, count: number, before?: number, sharedOnly = false) {
    return this.all<InRow & { direction: string }>(
      `SELECT m.id,c.uid,p.name,m.time,m.direction,m.text,m.flow FROM messages m
       JOIN conversations c ON c.id=m.cid JOIN contacts p ON p.id=c.uid
       WHERE c.uid=? AND m.id<? ${sharedOnly ? 'AND ' + sharedMessage : ''}
       ORDER BY m.id DESC LIMIT ?`,
      uid,
      before ?? Number.MAX_SAFE_INTEGER,
      count,
    ).reverse();
  }
  contacts() {
    return this.all<{ id: number; name: string }>('SELECT id,name FROM contacts ORDER BY id');
  }
  logs(query: LogQuery = {}) {
    const filters = ["m.direction='in'"];
    const params: SQLInputValue[] = [];
    if (query.before) {
      filters.push('m.id<?');
      params.push(query.before);
    }
    if (query.uid) {
      filters.push('c.uid=?');
      params.push(query.uid);
    }
    if (query.state) {
      if (query.state === 'open')
        filters.push("o.id IS NULL AND m.flow IN ('filtered','queued','expired','reported')");
      else if (query.state === 'busy') filters.push("o.state IN ('pending','working') OR m.flow='issued'");
      else {
        filters.push('COALESCE(o.state,m.flow)=?');
        params.push(query.state);
      }
    }
    if (query.q) {
      filters.push(
        "instr(lower(p.name || ' ' || c.uid || ' ' || m.text || ' ' || COALESCE(o.text,'')),lower(?))>0",
      );
      params.push(query.q);
    }
    return this.all<LogRow>(
      `SELECT m.id,c.uid,p.name,m.text,m.time,m.flow,o.text reply,o.state,o.reason,o.origin,s.time sent
       FROM messages m JOIN conversations c ON c.id=m.cid JOIN contacts p ON p.id=c.uid
       LEFT JOIN outbox o ON o.source=m.id LEFT JOIN messages s ON s.id=o.outgoing
       WHERE (${filters.join(') AND (')}) ORDER BY m.id DESC LIMIT ?`,
      ...params,
      query.limit ?? 150,
    );
  }
  activity(limit = 60) {
    return this.all<{ id: number; time: number; event: string; ref: number | null; reason: string | null }>(
      'SELECT id,time,event,ref,reason FROM audit_logs ORDER BY id DESC LIMIT ?',
      limit,
    );
  }
  counts() {
    const since = new Date(this.now());
    since.setHours(0, 0, 0, 0);
    return this.one<{ received: number; sent: number; failed: number; unknown: number }>(
      `SELECT
      (SELECT COUNT(*) FROM messages WHERE direction='in' AND time>=?) received,
      (SELECT COUNT(*) FROM messages WHERE direction='out' AND time>=?) sent,
      (SELECT COUNT(*) FROM outbox WHERE state='failed') failed,(SELECT COUNT(*) FROM outbox WHERE state='unknown') unknown`,
      since.valueOf() / 1000,
      since.valueOf() / 1000,
    )!;
  }
  close() {
    this.db.close();
  }
}
