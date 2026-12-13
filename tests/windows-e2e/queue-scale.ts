// Seed a synthetic long-lived installation and check the hot queries. All data
// is local to this process. No service, files, windows or network are accessed.
import assert from 'node:assert/strict';
import { Store } from '../../packages/core/store.ts';

const now = Date.now();
const db = new Store(':memory:', () => now);
const account = 'visible:scale';
const contacts = Array.from({ length: 24 }, (_, i) => ({
  contact: 'sender' + i,
  conversation: 'conversation' + i,
  title: 'Person ' + i,
  enabled: true,
  bound: true,
  allowReplies: true,
  followBackground: true,
  detail: 'visible_waiting_for_conversation',
}));
const pairs = 100_000;
function measure(n: number, run: (i: number) => void) {
  const samples = [];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    run(i);
    samples.push(Math.round((performance.now() - t) * 1000) / 1000);
  }
  samples.sort((a, b) => a - b);
  return {
    n,
    median: samples[Math.floor(n / 2)],
    p95: samples[Math.ceil(n * 0.95) - 1],
    max: samples[n - 1],
  };
}
try {
  db.syncChats(account, contacts);
  db.setPolicy({ ...db.policy, enabled: true, perMinute: 60 });
  db.db.exec(
    'BEGIN;' +
      'WITH RECURSIVE old(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM old WHERE i<' +
      pairs +
      ') ' +
      "INSERT INTO messages(id,cid,native,direction,text,time,flow) SELECT i,1+(i-1)%24,'in-'||i,'in','synthetic',1000000,'handled' FROM old;" +
      'INSERT INTO messages(id,cid,native,direction,text,time,flow) SELECT id+' +
      pairs +
      ",cid,'out-'||id,'out','ack',1000001,'sent' FROM messages WHERE direction='in';" +
      "INSERT INTO outbox(source,text,state,created,next,outgoing) SELECT id,'ack','sent',1000000000,1000000000,id+" +
      pairs +
      " FROM messages WHERE direction='in';" +
      'COMMIT;',
  );
  const head = db.inbox().cursor;
  const tail = measure(30, () => assert.equal(db.inbox(head).items.length, 0));
  const byContact = measure(30, (i) => assert.equal(db.inbox(head, 1 + (i % 24)).items.length, 0));
  const recent = measure(30, (i) => assert.equal(db.history(1 + (i % 24), 20).length, 20));
  const latest = measure(30, () => assert.equal(db.logs({ limit: 25 }).length, 25));
  const ingest = measure(72, (i) => {
    const index = i % 24,
      c = contacts[index];
    const m = db.ingest({
      account,
      contact: c.contact,
      conversation: c.conversation,
      name: c.title,
      kind: 'private_text',
      direction: 'in',
      time: Math.floor(now / 1000),
      nativeId: 'new-' + i,
      text: 'same',
    });
    db.manualReply(m.id, index + 1, 'ack-' + i);
  });
  const schedule = measure(72, (i) => {
    const j = db.take(false, () => 'reply');
    assert.equal(j?.text, 'ack-' + i);
    db.finish(j!.id, { state: 'sent', nativeId: 'new-out-' + i });
  });
  const empty = measure(30, () => assert.equal(db.take(false), undefined));
  assert.equal(db.counts().sent, 72);
  assert.equal(db.inbox(head, undefined, 100).items.length, 72);
  assert.equal(db.one<{ quick_check: string }>('PRAGMA quick_check')?.quick_check, 'ok');
  console.log(
    JSON.stringify({
      result: 'pass',
      unit: 'ms',
      priorMessages: pairs * 2,
      contacts: 24,
      tail,
      byContact,
      recent,
      latest,
      ingest,
      schedule,
      empty,
    }),
  );
} finally {
  db.close();
}
