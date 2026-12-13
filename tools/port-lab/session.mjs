import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { boot, names } from './desktop.mjs';

export const capacity = 96;
export class Problem extends Error {
  constructor(status, code) { super(code); this.status = status; }
}
function requireInput(ok) { if (!ok) throw new Problem(400, 'invalid_parameters'); }
const validUid = (n) => Number.isSafeInteger(n) && n >= 1 && n <= names.length;
const name = (uid) => names[uid - 1];
const sameShape = (obj, fields) => Object.keys(obj).sort().join() === fields;
const counts = (snap) => ({
  switches: snap.switches,
  inputs: snap.inputs,
  clicks: snap.clicks.length,
});
const merge = (a, b) => Object.fromEntries(Object.keys(a).map(k => [k, a[k] + b[k]]));
const keys = (rows) => rows.map(r => [r.id, r.uid, r.jobId, r.state, r.outgoingId, r.text, r.reply]);

export async function createSession(home, version) {
  let desktop = await boot(home, version);
  const instance = randomUUID();
  let stage = 'ready', hidden = 0, restarts = 0, previous = { switches: 0, clicks: 0, inputs: 0 };
  let current, writing = 0, tail = Promise.resolve(), updating = false, failures = 0;
  const plans = [], receipts = new Map(), accepted = new Map();
  const serial = (fn) => {
    const p = tail.then(fn);
    tail = p.catch(() => {});
    return p;
  };
  function ready() {
    if (stage !== 'ready') throw new Problem(503, 'desktop_' + stage);
  }

  // No lookup by message text. Every send is scoped to a source ID, its
  // verified local UID and this run's synthetic desktop.
  async function snapshot(allowAuto = true) {
    const inbox = await desktop.api('inbox?after=0&limit=100');
    const log = await desktop.api('messages?limit=150');
    const fixture = await desktop.command('state');
    const trace = merge(previous, counts(fixture));
    const rows = [];
    if (inbox.more || inbox.items.length > plans.length) throw Error('unexpected_input');
    for (const item of inbox.items) {
      let plan = plans.find(p => p.sourceId === item.id);
      if (!plan) {
        // There is only one producer per synthetic contact. Keep a separate
        // FIFO for each so identical bodies are never used as identifiers.
        plan = plans.find(p => !p.sourceId && p.uid === item.uid);
        if (!plan || plan.text !== item.text) throw Error('unexpected_contact_order');
        plan.sourceId = item.id;
      }
      assert.equal(item.uid, plan.uid);
      assert.equal(item.text, plan.text);
      const entry = log.find(m => m.id === item.id);
      assert.equal(entry?.uid, item.uid);
      let outgoingId = null;
      if (item.state === 'sent') {
        if (!receipts.has(item.jobId)) {
          const found = await desktop.api('outbox/' + item.jobId);
          assert.equal(found.state, 'sent');
          assert.equal(found.uid, item.uid);
          assert.equal(found.sourceId, item.id);
          assert.ok(found.outgoingId > 0);
          receipts.set(item.jobId, found);
        }
        outgoingId = receipts.get(item.jobId).outgoingId;
      }
      if (allowAuto && plan.auto && !plan.attempted && !item.jobId && item.canReply) {
        plan.attempted = true;
        const text = '收到，' + name(item.uid) + ' · ' + item.text;
        try {
          const result = await desktop.request('messages/' + item.id + '/reply', { uid: item.uid, text });
          if (result.status !== 202) plan.error = 'reply_rejected';
        } catch { plan.error = 'check_receipt'; }
      }
      rows.push({
        id: item.id, uid: item.uid, text: item.text, time: item.time, flow: item.flow,
        state: item.state, jobId: item.jobId, outgoingId, canReply: item.canReply,
        reply: entry.reply, deferred: !!item.replyDeferred, auto: plan.auto,
        rateLimited: item.state === 'pending' && entry.reason === 'rate_limited',
        openAtArrival: plan.openAtArrival, error: item.jobId ? null : plan.error || null,
      });
    }
    const sent = rows.filter(r => r.state === 'sent');
    const outstanding = plans.filter(p => !p.sourceId).map(p => ({ uid: p.uid, text: p.text }));
    const waiting = rows.some(r => r.state && !['sent', 'failed'].includes(r.state)
      || (!r.state && r.auto && !r.error && !r.flow.startsWith('test_')));
    const matches = names.every((title, i) => {
      const expected = sent.filter(r => r.uid === i + 1).sort((a, b) => a.outgoingId - b.outgoingId);
      const actual = fixture.replies[title];
      return expected.length === actual.length && expected.every((r, j) => r.reply === actual[j]);
    });
    const autoPending = plans.some(p => p.auto && p.attempted && !p.error
      && !rows.find(r => r.id === p.sourceId)?.jobId);
    // Check actual window output, independently of the queued HTTP reply.
    const checked = !outstanding.length && !waiting && matches && !fixture.pending && !autoPending
      && sent.length === trace.clicks && trace.inputs === trace.clicks
      && new Set(sent.map(r => r.outgoingId)).size === sent.length;
    return {
      version, instance, synthetic: true, contacts: names, hidden, active: names.indexOf(fixture.open) + 1,
      capacity, restarts, ...trace, submitted: plans.length, received: rows.length, confirmed: sent.length,
      checked, canRestart: checked && !hidden && !writing,
      pending: outstanding, rows, sampled: Date.now(),
    };
  }
  const update = async () => {
    if (stage !== 'ready' || updating) return;
    updating = true;
    try {
      await serial(async () => {
        if (stage === 'ready') { current = await snapshot(); failures = 0; }
      });
    } catch {
      if (++failures >= 3) stage = 'unavailable';
    } finally { updating = false; }
  };
  try { current = await snapshot(); }
  catch (e) { await desktop.stop(false); throw e; }
  async function restart() {
    if (writing || hidden) throw new Problem(409, 'still_busy');
    // Close the submission window before checking the final snapshot.
    stage = 'restarting';
    let before;
    try {
      before = await snapshot(false);
      if (!before.canRestart) throw new Problem(409, 'still_busy');
    } catch (e) { stage = 'ready'; throw e; }
    try {
      await desktop.stop();
      desktop = await boot(home, version);
      previous = countsFromState(before);
      restarts++;
      receipts.clear();
      const after = await snapshot(false);
      assert.deepEqual(keys(after.rows), keys(before.rows));
      assert.equal(after.clicks, before.clicks);
      assert.equal(after.inputs, before.inputs);
      assert.ok(after.checked);
      current = after;
      stage = 'ready';
    } catch (e) { stage = 'unavailable'; throw e; }
  }
  function countsFromState({ switches, clicks, inputs }) { return { switches, clicks, inputs }; }

  // Revision-free polling must never execute a command twice on a dropped
  // HTTP response. The browser retries only with its original action ID.
  function control(op, body) {
    requireInput(body && typeof body === 'object' && !Array.isArray(body)
      && typeof body.requestId === 'string' && /^[a-f0-9-]{36}$/.test(body.requestId));
    const key = body.requestId, data = JSON.stringify({ op, body });
    const old = accepted.get(key);
    if (old) {
      if (old.data !== data) throw new Problem(409, 'request_conflict');
      return old.result;
    }
    if (accepted.size >= 2048) throw new Problem(429, 'session_limit');
    ready();
    const result = serial(async () => {
      ready();
      if (op === 'deliver') {
        const { uids, text, auto } = body;
        requireInput(sameShape(body, 'auto,requestId,text,uids') && Array.isArray(uids)
          && uids.length >= 1 && uids.length <= 3 && uids.every(validUid)
          && new Set(uids).size === uids.length && typeof auto === 'boolean' && typeof text === 'string'
          && text === text.trim() && text.length > 0 && text.length <= 240
          && text.isWellFormed() && !/\p{Cc}/u.test(text));
        if (plans.length + uids.length > capacity) throw new Problem(409, 'session_limit');
        if (uids.some(uid => plans.filter(p => p.uid === uid && !p.sourceId).length >= 4))
          throw new Problem(409, 'waiting_for_window');
        const messages = uids.map(uid => ({ title: name(uid), text }));
        const view = await desktop.command('in', { messages });
        const openAtArrival = names.indexOf(view.open) + 1;
        assert.ok(validUid(openAtArrival));
        for (const uid of uids) plans.push({ uid, text, auto, openAtArrival });
      } else if (op === 'hide' || op === 'select') {
        const { uid } = body;
        requireInput(sameShape(body, 'requestId,uid') && (validUid(uid) || (op === 'hide' && uid === 0)));
        const state = await desktop.command('state');
        if (op === 'select') {
          if (uid === hidden) throw new Problem(409, 'hidden_contact');
          await desktop.command('open', { title: name(uid) });
        } else {
          if (name(uid) === state.open)
            await desktop.command('open', { title: names.find(n => n !== state.open && n !== name(hidden)) });
          await desktop.command('hide', { title: name(uid) || '' });
          hidden = uid;
        }
      } else if (op === 'restart') {
        requireInput(sameShape(body, 'requestId'));
        await restart();
      } else throw new Problem(404, 'not_found');
      return { accepted: true, requestId: key };
    });
    accepted.set(key, { data, result });
    void result.then(update, () => {});
    return result;
  }
  return {
    instance, control, update,
    state: () => ({ ...current, stage, canRestart: current.canRestart && !writing && stage === 'ready' }),
    async proxy(path, data, signal) {
      ready();
      if (data !== undefined) writing++;
      try { return await desktop.request(path, data, signal); }
      finally { if (data !== undefined) { writing--; void update(); } }
    },
    close: async () => {
      await serial(async () => {
        stage = 'closing';
        await desktop.stop(false);
      });
    },
  };
}
