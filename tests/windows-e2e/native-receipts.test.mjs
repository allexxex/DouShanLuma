import assert from 'node:assert/strict';
import test from 'node:test';
import { checkedElapsed, checkReceiptIds, verifyPersistedIds } from './native-receipts.mjs';

// Every incoming message has identical text. The fixture and worker use
// separate identifiers from the core's IDs, including for outgoing messages.
function sample() {
  const rows = [], attempts = [], wire = [{ post_type: 'message' }];
  const chats = { A: [], B: [] };
  for (const [index, sender] of ['A', 'A', 'B', 'B'].entries()) {
    const row = {
      id: 7 + index, jobId: 20 + index, outgoing: 150 + index, account: 'test',
      uid: sender === 'A' ? 41 : 42, sender, conversation: sender,
      sourceNative: String(90 + index), receiptNative: String(110 + index),
      input: '重复', answer: 'R' + (7 + index) + ' 重复',
    };
    rows.push(row);
    attempts.push({
      id: row.jobId,
      job: JSON.stringify({
        id: row.jobId, account: row.account, contact: sender, conversation: sender,
        sourceNativeId: row.sourceNative, text: row.answer,
      }),
      result: JSON.stringify({ state: 'sent', nativeId: row.receiptNative }),
    });
    wire.push({ echo: 'reply-' + row.id, data: { message_id: row.outgoing }, retcode: 0, status: 'ok' });
    chats[sender].push({ id: row.sourceNative, out: false }, { id: row.receiptNative, out: true });
  }
  return { rows, reread: structuredClone(rows), chats, attempts, wire: wire.reverse() };
}

test('Four identical inputs and out-of-order responses are correlated by ID', () => {
  const { rows, reread, chats, attempts, wire } = sample();
  checkReceiptIds(rows, chats, wire);
  assert.equal(verifyPersistedIds(rows, reread, attempts.reverse()), 4);
});

test('Confirmation read finishing outside the deadline fails even for sent rows', () => {
  assert.equal(checkedElapsed(0.25, 55000.25), 55000);
  assert.throws(() => checkedElapsed(0.25, 55000.26), /before timeout/);
});

const wrongWindow = [
  ['change sender', (s) => s.rows[0].sender = 'B', /Wrong native sender/],
  ['swap input IDs', (s) => [s.chats.A[0], s.chats.A[2]] = [s.chats.A[2], s.chats.A[0]], /input ID/],
  ['wrong chat reply', (s) => s.chats.B[3].id = s.chats.A[1].id, /window reply ID/],
  ['reuse source ID', (s) => s.rows[0].sourceNative = s.rows[1].sourceNative, /Repeated source/],
  ['reuse task', (s) => s.rows[0].jobId = s.rows[1].jobId, /Repeated job/],
  ['reuse output', (s) => s.rows[2].outgoing = s.rows[1].outgoing, /Repeated outgoing/],
  ['change conversation', (s) => s.rows[0].conversation = 'B', /Wrong native conversation/],
  ['lose OneBot response', (s) => s.wire.shift(), /OneBot result/],
  ['repeat OneBot response', (s) => s.wire.push(s.wire[0]), /OneBot result/],
  ['duplicate OneBot echo', (s) => s.wire[0].echo = s.wire[1].echo, /Repeated OneBot echo/],
  ['unknown OneBot echo', (s) => s.wire[0].echo = 'reply-999', /OneBot action/],
  ['failed OneBot action', (s) => s.wire[1].retcode = 1502, /Failed OneBot/],
  ['wrong OneBot message', (s) => s.wire[1].data.message_id++, /OneBot outgoing/],
];
for (const [name, change, error] of wrongWindow)
  test('Reject ' + name, () => {
    const s = sample();
    change(s);
    assert.throws(() => checkReceiptIds(s.rows, s.chats, s.wire), error);
  });

function changeAttempt(s, key, fields) {
  const a = s.attempts[1];
  a[key] = JSON.stringify({ ...JSON.parse(a[key]), ...fields });
}
const wrongDatabase = [
  ['changed UID', (s) => s.reread[0].uid++, /Stored receipt/],
  ['changed input ID', (s) => s.reread[1].id++, /Stored receipt/],
  ['changed output ID', (s) => s.reread[1].outgoing++, /Stored receipt/],
  ['lost row', (s) => s.reread.pop(), /Stored inbound/],
  ['additional attempt', (s) => s.attempts.push(s.attempts[1]), /Stored attempt/],
  ['repeated attempt', (s) => s.attempts[2].id = s.attempts[1].id, /Duplicate attempt/],
  ['wrong account', (s) => changeAttempt(s, 'job', { account: 'another' }), /Worker account/],
  ['wrong contact', (s) => changeAttempt(s, 'job', { contact: 'B' }), /Worker contact/],
  ['changed original message', (s) => changeAttempt(s, 'job', { sourceNativeId: '90' }), /Worker source/],
  ['changed reply text', (s) => changeAttempt(s, 'job', { text: 'changed' }), /Worker reply/],
  ['unresolved result', (s) => s.attempts[1].result = null, /not confirmed/],
  ['unknown result', (s) => changeAttempt(s, 'result', { state: 'unknown' }), /not confirmed/],
  ['changed receipt', (s) => changeAttempt(s, 'result', { nativeId: '110' }), /Worker receipt/],
];
for (const [name, change, error] of wrongDatabase)
  test('Reject ' + name + ' on reopening', () => {
    const s = sample();
    change(s);
    assert.throws(() => verifyPersistedIds(s.rows, s.reread, s.attempts), error);
  });
