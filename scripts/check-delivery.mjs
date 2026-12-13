// Read-only companion to /test. Never create a session, submit a message or
// restart a service. Test codes and local identities stay in this process.
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline/promises';

const positive = (n) => Number.isSafeInteger(n) && n > 0;
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const options = {
  port: { type: 'string', default: '17631' },
  timeout: { type: 'string', default: '600' },
  watch: { type: 'boolean' }, restart: { type: 'boolean' }, multi: { type: 'boolean' },
  json: { type: 'boolean' }, interactive: { type: 'boolean' }, help: { type: 'boolean' },
};
const messages = {
  status: '已读取服务状态。还没有验证本轮收发。',
  unavailable: '没有连到本机服务。请确认托盘正在运行、端口正确。',
  parameters: '参数有误。使用 --help 查看示例。',
  incompatible: '服务返回格式不符。请确认连接的是 DouShanLuma 收发服务。',
  reconnect: '暂时无法连接。正在等待同一端口恢复。',
  waiting: '正在等新一轮收发测试。已结束的旧轮次不会计入。',
  progress: '正在核对本轮测试。',
  missing: '找不到所跟踪的测试。请检查是否打开了另一套数据目录。',
  incomplete: '测试有未确认项。请在收发测试页查看失败、过期或停止原因。',
  timeout: '等待结束，尚未核实本轮全部收发。',
  checking: '已读到重启后的记录，正在再次确认。',
  restart_timeout: '已核对本轮收发，但尚未核实重启后的记录。',
  mismatch: '来信、任务或出站回执不一致。请保留记录，先勿补发。',
  sequence: '本轮已确认收发，但没有记录到至少两人各发两次且交替入库。',
  switches: '本轮已确认收发，但没有观察到每位测试联系人各至少一次自动切回。',
  restart: '本轮核对通过。请在队列空闲后正常重启正式服务，保持此窗口打开。',
  verified: '本轮来信、任务和出站回执逐条一致。',
  restored: '已从重启后的服务重新核实同一轮记录，编号和尝试次数均未变化。',
};

// Do not echo arbitrary service details. Collapse only known readiness
// problems into suggestions, keeping contacts and messages out of the output.
const hints = {
  sidebar_unconfirmed: '展开抖音聊天，关闭搜索和资料弹窗，回到消息页。',
  visible_history_too_short: '展开对应私聊并滚至最新，确保至少两条连续文字消息可见。',
  visible_history_gap: '向上找到上次收信位置，再逐段向下滚动。请保留原记录。',
  visible_history_ambiguous: '相同文字过多，请展开窗口，让更多不同的上下文可见。',
  visible_source_ambiguous: '多个会话的最近消息相同，请展开聊天窗口，显示更早的文字和左侧会话。',
  target_row_missing: '让目标行回到左侧可见列表。常用联系人可以置顶。',
  target_row_unconfirmed: '展开左栏，确保昵称、时间和预览都完整显示。',
  target_row_ambiguous: '同名私聊无法区分。请核对身份和备注后再测试。',
  visible_window_minimized: '还原抖音聊天窗口后再测试自动切回。',
  visible_minimized_reading: '最小化时可读当前会话。还原窗口后再测试切回和回复。',
  account_mismatch: '接收号与本地记录不符，请核对登录账号和数据目录。',
  login_window: '请在抖音聊天完成登录。',
  client_absent: '请打开已登录的抖音聊天窗口。',
  test_blocked_by_receipt: '先在消息日志核对待确认的发送，勿重复提交。',
  test_route_missing: '在会话管理中核对绑定的私聊。',
  test_reply_required: '测试需要为获准的联系人开启「允许回复」。',
  reply_disabled_or_filtered: '请核对允许回复的联系人和名单。',
};

class CheckError extends Error {}
function ensure(condition, label = 'mismatch') {
  if (!condition) throw new CheckError(label);
}
function portOf(value) {
  const port = Number(value);
  ensure(/^\d{4,5}$/.test(String(value)) && positive(port) && port >= 1024 && port <= 65535, 'parameters');
  return port;
}

export function reader(value) {
  const base = 'http://127.0.0.1:' + portOf(value) + '/api/';
  return async (path) => {
    ensure(/^(?:health|reliability|test(?:\/[0-9a-f]{32})?|outbox\/\d+|inbox\?uid=\d+&after=\d+&limit=1)$/.test(path), 'parameters');
    let res;
    try {
      res = await fetch(base + path, {
        method: 'GET', headers: { 'X-DSL-Local': '1' }, redirect: 'error', signal: AbortSignal.timeout(4000),
      });
    } catch {
      throw new CheckError('unavailable');
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new CheckError(res.status === 404 ? 'missing' : 'unavailable');
    }
    try { return await res.json(); } catch { throw new CheckError('incompatible'); }
  };
}

export async function preflight(get) {
  const [test, health, status] = await Promise.all([get('test'), get('health'), get('reliability')]);
  ensure(typeof test?.version === 'string' && /^\d+\.\d+\.\d+$/.test(test.version) &&
    test.version === health?.version && Array.isArray(test.contacts) && positive(status?.startedAt) &&
    [status.pending, status.working, status.unknown].every(count), 'incompatible');
  // Messages blocked by a missing WebSocket result are still in the inbox.
  // Their outgoing jobs do not exist yet, so outbox.pending can be zero.
  const waiting = status.botRecovery;
  let recovery;
  if (waiting !== undefined) {
    ensure(count(waiting?.contacts) && count(waiting.queued) && waiting.queued >= waiting.contacts &&
      (waiting.queued === 0 ? waiting.nextAt === null :
        positive(waiting.contacts) && positive(waiting.nextAt) && positive(status.now)), 'incompatible');
    recovery = { contacts: waiting.contacts, queued: waiting.queued,
      earliestSeconds: waiting.queued ? Math.max(0, Math.ceil((waiting.nextAt - status.now) / 1000)) : 0 };
  }
  const ready = test.contacts.filter((c) => c.writable === true);
  const details = test.contacts.filter((c) => !c.writable).map((c) => c.detail);
  if (!test.online) details.push(test.detail);
  const suggestions = [...new Set(details.filter((key) => typeof key === 'string' && Object.hasOwn(hints, key)))];
  return {
    version: test.version, online: test.online === true && health.online === true,
    contacts: test.contacts.length, ready: ready.length,
    background: ready.filter((c) => c.background === true).length,
    forwarding: health.enabled === true, events: health.network?.events === true, api: health.network?.api === true,
    pending: status.pending, working: status.working, unknown: status.unknown,
    ...(recovery ? { botRecovery: recovery } : {}),
    active: test.session?.active === true, suggestions,
  };
}

// Read only the single expected inbox record per test slot. Match each back to
// the outbox independently. A terminal "sent" badge alone is insufficient.
async function verify(get, run) {
  const sources = new Set(), jobs = new Set(), receipts = new Set(), codes = new Set();
  const rounds = new Map(), data = [];
  for (const i of run.items) {
    ensure(i.state === 'sent' && [i.sourceId, i.jobId, i.outgoingId, i.uid, i.round].every(positive) &&
      i.round <= 3 && i.outgoingId > i.sourceId && typeof i.code === 'string' && /^DSL-[0-9A-F]{12}$/.test(i.code) &&
      i.reply === '已收到 ' + i.code && positive(i.receivedAt) && positive(i.sentAt) &&
      run.startedAt <= i.receivedAt && i.receivedAt < run.expiresAt && i.sentAt >= i.receivedAt);
    const seen = rounds.get(i.uid) ?? new Set();
    ensure(!seen.has(i.round) && !codes.has(i.code) && !sources.has(i.sourceId) &&
      !jobs.has(i.jobId) && !receipts.has(i.outgoingId));
    seen.add(i.round);
    rounds.set(i.uid, seen);
    sources.add(i.sourceId); jobs.add(i.jobId); receipts.add(i.outgoingId); codes.add(i.code);
  }
  const perSender = run.items.length / rounds.size;
  ensure(rounds.size <= 24 && positive(perSender) && [...rounds.values()].every((s) =>
    s.size === perSender && Math.max(...s) === perSender));
  ensure(![...sources].some((n) => receipts.has(n)));
  for (const i of run.items) {
    const [batch, job] = await Promise.all([
      get('inbox?uid=' + i.uid + '&after=' + (i.sourceId - 1) + '&limit=1'),
      get('outbox/' + i.jobId),
    ]);
    const row = batch?.items?.[0];
    ensure(batch?.items?.length === 1 && row?.id === i.sourceId && row.uid === i.uid &&
      row.text === i.code && row.jobId === i.jobId && row.state === 'sent' && row.flow === 'handled');
    ensure(job?.id === i.jobId && job.uid === i.uid && job.origin === 'test' && job.state === 'sent' &&
      job.sourceId === i.sourceId && job.outgoingId === i.outgoingId && positive(job.attempts));
    data.push([i.sourceId, i.uid, i.round, i.code, i.jobId, i.outgoingId, job.attempts, i.receivedAt, i.sentAt]);
  }
  data.sort((a, b) => a[0] - b[0]);
  const turns = data.filter((r, index) => index === 0 || data[index - 1][1] !== r[1]).length;
  return {
    ids: [...rounds.keys()], identity: JSON.stringify([run.id, run.startedAt, run.expiresAt, data]),
    stats: { senders: rounds.size, perSender, turns, matched: data.length,
      alternating: rounds.size >= 2 && perSender >= 2 && turns === data.length,
      maxReplyMs: Math.max(...run.items.map((i) => i.sentAt - i.receivedAt)) },
  };
}

// Follow the active or next session only. Never substitute another session if
// the selected run is replaced, even while the service is offline.
export async function observe(get, { multi = false, restart = false, timeout = 600 } = {},
  notify = () => {}, { now = () => performance.now(), sleep = delay } = {}) {
  ensure(positive(timeout) && timeout <= 1800, 'parameters');
  let until = now() + timeout * 1000;
  let previous, since, sessionId, signature, identity, baseline, epoch, proof, progress;
  let restoredEpoch;
  const switches = new Map(), before = new Map(), slots = new Map();
  const send = (phase, data = {}) => notify({ phase, ...data });
  while (now() < until) {
    try {
      const service = await get('reliability');
      ensure(positive(service?.startedAt) && count(service?.workerRestarts), 'incompatible');
      const snapshot = await get('test');
      ensure(Array.isArray(snapshot?.contacts), 'incompatible');
      const latest = snapshot.session;
      if (previous === undefined) {
        ensure(positive(snapshot.now), 'incompatible');
        previous = latest && !latest.active ? latest.id : null;
        since = latest?.active ? latest.startedAt : snapshot.now;
      }
      if (!sessionId && latest && latest.id !== previous) {
        ensure(typeof latest.id === 'string' && /^[a-f0-9]{32}$/.test(latest.id), 'incompatible');
        ensure(latest.startedAt >= since, 'missing');
        sessionId = latest.id;
      }
      if (!sessionId) {
        send('waiting');
      } else if (identity && service.startedAt === baseline) {
        send('restart', proof);
      } else {
        const run = latest?.id === sessionId ? latest : await get('test/' + sessionId);
        ensure(run?.id === sessionId && positive(run.startedAt) && run.expiresAt > run.startedAt &&
          positive(run.expiresAt) && Array.isArray(run.items) && run.items.length > 0 && run.items.length <= 72 &&
          typeof run.active === 'boolean' && count(run.received) && count(run.confirmed) &&
          run.received === run.items.filter((r) => positive(r.sourceId)).length &&
          run.confirmed === run.items.filter((r) => r.state === 'sent').length &&
          run.confirmed <= run.received, 'mismatch');
        const current = JSON.stringify([run.startedAt, run.expiresAt, run.items.map((r) => [r.uid, r.round, r.code])]);
        signature ??= current;
        ensure(signature === current);
        for (const i of run.items) {
          const ids = [i.sourceId, i.jobId, i.outgoingId];
          const saved = slots.get(i.code);
          if (saved) ensure(saved.every((id, n) => id === null || id === ids[n]));
          slots.set(i.code, ids);
        }
        const currentEpoch = service.startedAt + '-' + service.workerRestarts;
        if (currentEpoch !== epoch) before.clear();
        epoch = currentEpoch;
        if (!identity && latest?.id === sessionId) {
          const participants = new Set(run.items.map((i) => i.uid));
          for (const c of snapshot.contacts) {
            if (!participants.has(c.uid) || !count(c.switches)) continue;
            const from = before.get(c.uid);
            if (from !== undefined && c.switches > from)
              switches.set(c.uid, (switches.get(c.uid) ?? 0) + c.switches - from);
            before.set(c.uid, c.switches);
          }
        }
        progress = { total: run.items.length, received: run.received, confirmed: run.confirmed,
          switchedSenders: switches.size, switches: [...switches.values()].reduce((sum, n) => sum + n, 0) };
        if (run.active) {
          ensure(!identity);
          send('progress', progress);
        } else if (run.confirmed !== run.items.length) {
          return { result: 'incomplete', ...progress };
        } else {
          const verified = await verify(get, run);
          const after = await get('reliability');
          if (after.startedAt !== service.startedAt) throw new CheckError('unavailable');
          if (identity) {
            ensure(service.startedAt > baseline && verified.identity === identity);
            // Wait for consecutive online samples from the same restarted
            // service. A startup page with no selected chat is not proof.
            if (snapshot.online === true && restoredEpoch === currentEpoch)
              return { result: 'restored', ...proof };
            restoredEpoch = snapshot.online === true ? currentEpoch : undefined;
            send(restoredEpoch ? 'checking' : 'reconnect', proof);
          } else {
            proof = { ...progress, ...verified.stats };
            if (multi && !proof.alternating) return { result: 'sequence', ...proof };
            if (multi && verified.ids.some((id) => !switches.has(id))) return { result: 'switches', ...proof };
            if (!restart) return { result: 'verified', ...proof };
            identity = verified.identity;
            baseline = service.startedAt;
            until = now() + timeout * 1000;
            send('restart', proof);
          }
        }
      }
    } catch (error) {
      restoredEpoch = undefined;
      if (!(error instanceof CheckError)) return { result: 'incompatible' };
      if (error.message !== 'unavailable') return { result: error.message, ...(proof ?? progress) };
      send('reconnect', proof ?? progress);
    }
    await sleep(Math.min(950, Math.max(0, until - now())));
  }
  return { result: identity ? 'restart_timeout' : 'timeout', ...(proof ?? progress) };
}

function display(entry) {
  console.log('\n' + messages[entry.phase ?? entry.result]);
  if (entry.total) {
    console.log('已收 ' + entry.received + '/' + entry.total + '    已确认 ' + entry.confirmed +
      '/' + entry.total + '    观察到自动切回 ' + entry.switches + ' 次，覆盖 ' + entry.switchedSenders + ' 人');
  }
  if (entry.matched) {
    console.log('逐条核对 ' + entry.matched + ' 条    ' + entry.senders + ' 人 × ' + entry.perSender +
      ' 条    最长用时 ' + (entry.maxReplyMs / 1000).toFixed(2) + ' 秒');
  }
}
function status(data, port) {
  console.log('\n  DouShanLuma    收发核对    ' + data.version + '    端口 ' + port + '\n');
  console.log('桌面' + (data.online ? '在线' : '尚未就绪') + '    可回复 ' + data.ready + '/' + data.contacts +
    ' 人    可后台切回 ' + data.background + ' 人');
  console.log('发信排队 ' + data.pending + '    处理中 ' + data.working + '    待核实 ' + data.unknown);
  if (data.botRecovery?.queued) {
    const recovery = data.botRecovery;
    console.log('已收到 ' + recovery.contacts + ' 位联系人的 ' + recovery.queued +
      ' 条来信，正在等待机器人恢复。最早约 ' + recovery.earliestSeconds + ' 秒后重新尝试推送。');
    console.log('这部分来信还未生成发信任务。请勿补发，实时进度可在「连接诊断」查看。');
  }
  console.log('日常机器人转发' + (!data.forwarding ? '已关闭' :
    data.events && data.api ? '已开启，OneBot 已连接' : '已开启，连接尚未就绪') + '。收发测试可以独立运行。');
  for (const key of data.suggestions) console.log('· ' + hints[key]);
  if (!data.ready && !data.suggestions.length) console.log('先在「会话管理」核对窗口、联系人绑定和回复权限。');
  if (data.background < 2) console.log('多人切回需要两位已绑定且允许后台切回、允许回复的联系人。');
  console.log('\n本工具只读，不生成测试码、不发送消息、不重启服务。');
  console.log('收发测试页    http://127.0.0.1:' + port + '/test');
}
async function main() {
  const json = process.argv.includes('--json');
  let ui;
  try {
    let args;
    try { args = parseArgs({ options }).values; } catch { throw new CheckError('parameters'); }
    if (args.help) {
      console.log('node scripts/check-delivery.mjs [--port 17631] [--watch] [--multi] [--restart] [--timeout 600] [--json]');
      console.log('默认仅检查状态。--watch 核对当前或下一轮。--multi 另查两人或以上的交替记录与切回。');
      console.log('--restart 在核对后等待服务重新启动并比较原记录。每段最多等待 1 至 1800 秒。');
      return;
    }
    const port = portOf(args.port), timeout = Number(args.timeout);
    ensure(positive(timeout) && timeout <= 1800 && !(json && args.interactive), 'parameters');
    const get = reader(port);
    let info;
    try { info = await preflight(get); }
    finally {
      // Start consuming stdin only once the first question can actually be read.
      if (args.interactive) ui = createInterface({ input: process.stdin, output: process.stdout });
    }
    if (!json) status(info, port);
    if (ui) {
      console.log('\n  1    核对一轮收发\n  2    核对多人交替和自动切回\n  3    核对一轮收发与重启后的原记录\n  4    核对多人交替、切回与重启后的原记录');
      const choice = (await ui.question('\n输入编号后回车，直接回车退出  ')).trim();
      if (!choice) { ui.close(); ui = undefined; return; }
      ensure(['1', '2', '3', '4'].includes(choice), 'parameters');
      args.watch = true;
      args.multi = choice === '2' || choice === '4';
      args.restart = choice === '3' || choice === '4';
    }
    let result = { result: 'status' };
    if (args.watch || args.restart || args.multi) {
      if (!json) {
        console.log('\n请在上述页面手动开始测试。正式服务会向参与者发送真实回复，只使用已获同意的联系人。');
        if (args.multi) {
          console.log('每人选 2 次。让两人按 A、B、A、B 的顺序发各自的码，每条确认后再发下一条。');
          console.log('测试时让程序自行切回。切回次数只统计观察期间对应会话的计数增量。');
        }
        console.log('按 Ctrl+C 停止核对。已启动的测试需在收发测试页单独停止。');
      }
      let last;
      result = await observe(get, { ...args, timeout }, (entry) => {
        const mark = JSON.stringify(entry);
        if (!json && last !== mark) display(entry);
        last = mark;
      });
    }
    if (json) console.log(JSON.stringify({ ...info, ...result }));
    else display(result);
    if (!['status', 'verified', 'restored'].includes(result.result)) process.exitCode = 2;
  } catch (error) {
    const result = error instanceof CheckError ? error.message : 'incompatible';
    if (json) console.log(JSON.stringify({ result }));
    else display({ result });
    process.exitCode = 1;
  } finally {
    if (ui) {
      await ui.question('\n按回车关闭  ').catch(() => {});
      ui.close();
    }
  }
}
if (import.meta.main) await main();
