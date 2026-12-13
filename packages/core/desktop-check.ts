import { randomBytes } from 'node:crypto';
import { Fault, type Incoming } from '../shared/contracts.ts';
import type { Store, DeliveryPolicy } from './store.ts';

type Slot = {
  run: string;
  code: string;
  uid: number;
  round: number;
  started: number;
  expires: number;
  state: string;
  source: number | null;
  job: number | null;
  received: number | null;
};
const response = (code: string) => '已收到 ' + code;
const duration = 5 * 60 * 1000;

// Each row authorizes exactly one fixed reply to a fresh private input. These
// rows and the regular delivery queue live in the same SQLite transactions.
export class DesktopChecks {
  constructor(private readonly store: Store) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS desktop_checks(
        code TEXT PRIMARY KEY, run TEXT NOT NULL, uid INTEGER NOT NULL REFERENCES contacts(id),
        round INTEGER NOT NULL, started INTEGER NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL,
        source INTEGER UNIQUE REFERENCES messages(id), job INTEGER UNIQUE REFERENCES outbox(id), received INTEGER,
        confirmed INTEGER,
        UNIQUE(run,uid,round));
      CREATE INDEX IF NOT EXISTS check_waiting ON desktop_checks(state,expires);
    `);
    if (!store.one("SELECT 1 FROM pragma_table_info('desktop_checks') WHERE name='confirmed'"))
      store.db.exec('ALTER TABLE desktop_checks ADD COLUMN confirmed INTEGER');
  }

  awaitingReceipt() {
    const rows = this.store.all<{ uid: number }>(
      `SELECT DISTINCT c.uid FROM outbox o JOIN messages m ON m.id=o.source
       JOIN conversations c ON c.id=m.cid WHERE o.state='unknown'`,
    );
    return new Set(rows.map((r) => r.uid));
  }

  start(uids: number[], rounds: number, delivery: DeliveryPolicy) {
    if (
      !uids.length ||
      uids.length > 24 ||
      new Set(uids).size !== uids.length ||
      !Number.isInteger(rounds) ||
      rounds < 1 ||
      rounds > 3
    )
      throw new Fault(1409, 'invalid_test_request');
    const db = this.store;
    return db.transaction(() => {
      this.expire();
      const current = this.status();
      if (current?.active) throw new Fault(1409, 'test_in_progress');
      const pendingReceipts = this.awaitingReceipt();
      const started = db.now();
      const run = randomBytes(16).toString('hex');
      for (const uid of uids) {
        const route = db.route(uid);
        if (!route || delivery(route) !== 'reply' || !db.permits(uid))
          throw new Fault(1403, 'chat_not_writable');
        if (pendingReceipts.has(uid)) throw new Fault(1409, 'test_blocked_by_receipt');
        for (let i = 1; i <= rounds; i++) {
          const code = 'DSL-' + randomBytes(6).toString('hex').toUpperCase();
          db.run(
            `INSERT INTO desktop_checks(code,run,uid,round,started,expires,state)
             VALUES (?,?,?,?,?,?,'waiting')`,
            code,
            run,
            uid,
            i,
            started,
            started + duration,
          );
        }
      }
      db.audit('test_started');
      return this.status(run)!;
    });
  }

  // Called by Store.ingest only for a new, deduplicated row. Never re-route
  // repeated, expired, blocked or wrong-contact test messages to a second bot.
  accept(e: Incoming, uid: number, source: number, writable: boolean) {
    if (!/^DSL-[0-9A-F]{12}$/.test(e.text)) return;
    const db = this.store;
    const slot = db.one<Slot>('SELECT * FROM desktop_checks WHERE code=?', e.text);
    if (!slot) return;
    db.run("UPDATE messages SET flow='test_ignored' WHERE id=?", source);
    const now = db.now();
    if (
      slot.uid !== uid ||
      slot.state !== 'waiting' ||
      slot.expires <= now ||
      now < slot.started ||
      e.time < Math.floor(slot.started / 1000)
    )
      return;
    if (!writable || e.receiveOnly || e.laterOutgoingVisible || !db.permits(uid)) {
      db.run(
        "UPDATE desktop_checks SET state='blocked',source=?,received=? WHERE code=?",
        source,
        now,
        slot.code,
      );
      db.audit('test_blocked', source);
      return;
    }
    const result = db.run(
      `INSERT INTO outbox(source,text,state,next,created,origin)
      VALUES(?,?,'pending',?,?,'test')`,
      source,
      response(slot.code),
      now,
      now,
    );
    const job = Number(result.lastInsertRowid);
    db.run("UPDATE messages SET flow='handled' WHERE id=?", source);
    db.run(
      "UPDATE desktop_checks SET state='matched',source=?,job=?,received=? WHERE code=?",
      source,
      job,
      now,
      slot.code,
    );
    db.audit('test_matched', job);
  }

  // Do not allow a temporarily revoked permission to reactivate a test.
  revoke(uid: number) {
    this.store.run(
      "UPDATE desktop_checks SET state='blocked' WHERE uid=? AND state IN ('waiting','matched')",
      uid,
    );
  }

  confirm(job: number) {
    this.store.run(
      "UPDATE desktop_checks SET state='confirmed',confirmed=? WHERE job=?",
      this.store.now(),
      job,
    );
  }

  expire() {
    const db = this.store;
    db.run(
      "UPDATE desktop_checks SET state='expired' WHERE state IN ('waiting','matched') AND expires<=?",
      db.now(),
    );
    db.run(`UPDATE outbox SET state='failed',reason=COALESCE((SELECT CASE state
      WHEN 'cancelled' THEN 'test_cancelled' WHEN 'expired' THEN 'test_expired'
      ELSE 'chat_permission_changed' END FROM desktop_checks WHERE job=outbox.id),'test_cancelled')
      WHERE origin='test' AND state='pending' AND NOT EXISTS(
        SELECT 1 FROM desktop_checks WHERE job=outbox.id AND state='matched')`);
  }

  stop(run: string) {
    const db = this.store;
    return db.transaction(() => {
      this.expire();
      if (!this.status(run)) throw new Fault(1404, 'test_not_found');
      const changed = db.run(
        "UPDATE desktop_checks SET state='cancelled' WHERE run=? AND state IN ('waiting','matched')",
        run,
      );
      this.expire();
      if (changed.changes) db.audit('test_stopped');
      return this.status(run)!;
    });
  }

  status(run?: string) {
    const db = this.store;
    const id =
      run ?? db.one<{ run: string }>('SELECT run FROM desktop_checks ORDER BY rowid DESC LIMIT 1')?.run;
    if (!id) return null;
    const rows = db.all<
      Slot & { delivery: string | null; reason: string | null; outgoing: number | null; sent: number | null }
    >(
      `SELECT d.*,o.state delivery,o.reason,o.outgoing,COALESCE(d.confirmed,s.time*1000) sent FROM desktop_checks d
       LEFT JOIN outbox o ON d.job=o.id LEFT JOIN messages s ON s.id=o.outgoing
       WHERE d.run=? ORDER BY d.round,d.rowid`,
      id,
    );
    if (!rows.length) return null;
    const now = db.now();
    const items = rows.map((r) => {
      const expired = now >= r.expires && (r.delivery === 'pending' || r.state === 'waiting');
      const state =
        r.delivery === 'failed' && r.reason === 'test_cancelled'
          ? 'cancelled'
          : expired || (r.delivery === 'failed' && r.reason === 'test_expired')
            ? 'expired'
            : (r.delivery ?? r.state);
      return {
        uid: r.uid,
        round: r.round,
        code: r.code,
        reply: response(r.code),
        state,
        sourceId: r.source,
        jobId: r.job,
        reason: r.reason || null,
        outgoingId: r.outgoing,
        receivedAt: r.received,
        sentAt: r.sent,
      };
    });
    return {
      id,
      startedAt: rows[0].started,
      expiresAt: rows[0].expires,
      active: items.some((i) => ['waiting', 'pending', 'working'].includes(i.state)),
      received: items.filter((i) => i.sourceId !== null).length,
      confirmed: items.filter((i) => i.state === 'sent').length,
      items,
    };
  }
}
