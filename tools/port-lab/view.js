'use strict';
const $ = id => document.getElementById(id);
const put = (id, value) => { if ($(id).textContent !== String(value)) $(id).textContent = value; };
const el = (tag, text, cls = '') => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
let state, instance, locked = false, ended = false, filter = 'all', updating = false;
let previousList, warningTimer, offline = false;
const descriptions = {
  still_busy: '请恢复所有侧栏会话，并等当前消息核对完成再重启。',
  hidden_contact: '这位发信人暂时隐藏，请先恢复侧栏。',
  waiting_for_window: '该会话还有四条来信未读，请先恢复会话。',
  session_limit: '本次联调已到容量上限。请先保存记录，再退出并重新打开。',
  chat_not_writable: '该会话暂时无法回复。请恢复侧栏并等待窗口就绪。',
  agent_not_ready: '桌面窗口尚未就绪，请稍后查看。',
  invalid_parameters: '请使用 1 至 240 字的单行文字。',
  new_session: '联调实例已更换，请刷新页面核对。',
  desktop_restarting: '临时服务正在重启。请等它恢复就绪。',
  desktop_unavailable: '联调已中断，请保存记录后退出。',
  temporarily_unavailable: '连接暂时中断，请核对当前消息的结果。',
};
function say(msg) {
  clearTimeout(warningTimer);
  put('toast', msg);
  $('toast').hidden = false;
  warningTimer = setTimeout(() => { $('toast').hidden = true; }, 3900);
}
async function get(path, data) {
  const resp = await fetch(path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {
      'X-DSL-Local': '1',
      ...(instance ? { 'X-DSL-Instance': instance } : {}),
      ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    redirect: 'error', signal: AbortSignal.timeout(path === '/lab/restart' ? 66000 : 18000),
  });
  if (resp.headers.get('x-dsl-mode') !== 'isolated-lab') throw Error('new_session');
  const value = await resp.json();
  if (!resp.ok) throw Error(value.error || 'request_failed');
  return value;
}
const control = (op, value = {}) => get('/lab/' + op, { ...value, requestId: crypto.randomUUID() });
const reason = e => descriptions[e.message] || '本次操作未确认，请先查看消息记录，避免重复提交。';
function finish(title, note) {
  ended = true;
  $('dialog').close();
  $('app').hidden = true;
  document.querySelector('.top').hidden = true;
  $('end').hidden = false;
  $('toast').hidden = true;
  if (title) put('endTitle', title);
  if (note) put('endNote', note);
}
function controls() {
  const blocked = offline || locked || state?.stage !== 'ready';
  const length = $('message').value.trim().length;
  put('length', $('message').value.length + ' / 240');
  for (const id of ['selected', 'hidden']) $(id).disabled = blocked;
  $('one').disabled = blocked || !length || state.submitted >= state.capacity;
  $('all').disabled = blocked || !length || state.submitted + 3 > state.capacity;
  $('reboot').disabled = blocked || !state.canRestart || !state.received;
  $('reboot').title = !state?.received ? '先发来至少一条模拟消息' : state.canRestart ? '重启联调服务并检查历史回复编号' : descriptions.still_busy;
  $('download').disabled = !state || !state.submitted;
  $('exit').disabled = locked;
  for (const b of document.querySelectorAll('[data-reply]')) b.disabled = blocked;
  put('method', $('auto').checked
    ? '按来信编号回复一次，也可关闭后接入自己的程序。'
    : '接下来的来信由你或接入的程序回复。');
}
function modal(title, ...nodes) {
  put('dialogTitle', title);
  $('dialogBody').replaceChildren(...nodes);
  $('dialogError').hidden = true;
  $('actions').replaceChildren();
  $('dialog').showModal();
}
function action(label, handler, primary = false) {
  const b = el('button', label, primary ? 'primary' : '');
  b.onclick = async () => {
    if (b.disabled) return;
    b.disabled = true;
    $('dialogError').hidden = true;
    try { await handler(); }
    catch (e) { put('dialogError', reason(e)); $('dialogError').hidden = false; }
    finally { b.disabled = false; }
  };
  $('actions').append(b);
}
const dismiss = () => $('dialog').close();
$('dismiss').onclick = dismiss;
async function run(f, message) {
  if (locked || ended) return;
  locked = true;
  controls();
  try {
    await f();
    if (message) say(message);
  } catch (e) {
    if (e.message === 'new_session') finish('已切换联调实例', descriptions.new_session);
    else if ($('dialog').open) throw e;
    else say(reason(e));
  } finally { locked = false; await refresh(); controls(); }
}
function reply(row) {
  const input = el('input');
  input.type = 'text';
  input.maxLength = 4096;
  input.autocomplete = 'off';
  input.id = 'draft';
  input.value = '已收到你的消息。';
  const title = el('label', '回复内容');
  title.htmlFor = 'draft';
  modal('回复 ' + state.contacts[row.uid - 1], el('p', '来信 #' + row.id + ' · ' + row.text), title, input);
  action('取消', dismiss);
  action('确认回复', () => run(async () => {
    if (!input.value.trim()) { input.focus(); return; }
    const job = await get('/api/messages/' + row.id + '/reply', { uid: row.uid, text: input.value.trim() });
    dismiss();
    say('已提交任务 #' + job.id + '，等待窗口确认。');
  }), true);
  input.focus();
  input.select();
}
function receipt(row) {
  const from = state.contacts[row.openAtArrival - 1], target = state.contacts[row.uid - 1];
  const route = row.state === 'sent' && state.checked ? '，已在 ' + target + ' 的窗口核对回复。' : '。';
  modal('收发编号', el('p', target + ' · ' + row.text), el('p', '来信时打开的是 ' + from + route),
    el('pre', JSON.stringify({
      uid: row.uid, sourceId: row.id, jobId: row.jobId, outgoingId: row.outgoingId, state: row.state,
      ...(row.jobId ? { url: location.origin + '/api/outbox/' + row.jobId } : {}),
    }, null, 2)),
    el('p', '来信编号用于提交回复。任务编号用于查询回执。出站编号在窗口确认发送后生成。'));
  if (row.jobId) action('复制回执地址', async () => {
    await navigator.clipboard.writeText(location.origin + '/api/outbox/' + row.jobId);
    dismiss(); say('已复制回执地址');
  });
  action('完成', dismiss, true);
}
function status(row) {
  if (row.state === 'sent') return ['已确认', ''];
  if (row.state === 'unknown') return ['待核实', 'busy'];
  if (row.state === 'failed' || row.error) return ['请核对', 'error'];
  if (row.deferred) return ['等候会话', 'busy'];
  if (row.rateLimited) return ['等候发送额度', 'busy'];
  if (row.state === 'working') return ['正在发送', 'busy'];
  if (row.state === 'pending' || (row.auto && row.canReply)) return ['排队中', 'busy'];
  if (row.flow === 'test_ignored') return ['已忽略', 'muted'];
  return row.canReply ? ['待回复', 'muted'] : ['暂不可回', 'muted'];
}
function drawRow(row) {
  const item = el('article', undefined, 'row');
  item.dataset.source = row.id;
  const title = state.contacts[row.uid - 1], who = el('div', undefined, 'identity');
  const time = new Date(row.time * 1000).toLocaleTimeString('zh-CN', { hour12: false });
  who.append(el('i', title[0], 'avatar a' + row.uid), el('b', title), el('span', time, 'time'));
  const first = el('div', undefined, 'line'), [label, style] = status(row);
  first.append(who, el('span', label, 'tag ' + style));
  item.append(first, el('div', row.text, 'text'));
  if (row.reply) {
    const answer = el('div', undefined, 'answer');
    answer.append(el('b', row.state === 'sent' ? '已回' : '回复'), el('span', row.reply));
    item.append(answer);
  }
  const detail = el('div', undefined, 'detail');
  detail.append(el('span', '来信 #' + row.id));
  if (row.jobId) detail.append(el('span', '任务 #' + row.jobId));
  if (row.outgoingId) detail.append(el('span', '出站 #' + row.outgoingId));
  if (row.openAtArrival && row.openAtArrival !== row.uid)
    detail.append(el('span', '来信时在 ' + state.contacts[row.openAtArrival - 1], 'via'));
  const ids = el('button', '编号详情');
  ids.onclick = () => receipt(row);
  detail.append(ids);
  if (row.canReply && (!row.auto || row.error)) {
    const respond = el('button', '回复');
    respond.dataset.reply = row.id;
    respond.onclick = () => reply(row);
    detail.append(respond);
  }
  item.append(detail);
  return item;
}
function render() {
  const s = state;
  put('version', 'DouShanLuma ' + s.version + ' · 模拟环境');
  const active = !offline && s.stage === 'ready';
  $('health').classList.toggle('busy', !active);
  put('health', offline ? '暂时离线' : active ? '模拟端在线' : s.stage === 'restarting' ? '重启中' : '已中断');
  const msg = offline ? '无法连接本次联调。若已退出，请重新启动联调程序。'
    : s.stage === 'unavailable' ? descriptions.desktop_unavailable
    : s.stage === 'restarting' ? '正在重启临时服务并逐条核对收发编号。'
    : s.submitted === s.capacity ? descriptions.session_limit
    : s.hidden ? s.contacts[s.hidden - 1] + ' 已从模拟侧栏隐藏。恢复为「全部可见」后，会继续收取来信。'
    : s.rows.some(r => r.rateLimited) ? '同一会话每分钟最多回复 6 次。已受理的任务会按顺序继续发送，无需重复提交。' : '';
  $('notice').hidden = !msg;
  put('notice', msg);
  for (const k of ['received', 'confirmed', 'switches', 'restarts']) put(k, s[k]);
  if (!locked) {
    $('selected').value = String(s.active);
    $('hidden').value = String(s.hidden);
    for (const o of $('selected').options) o.disabled = +o.value === s.hidden;
  }
  $('unread').hidden = !s.pending.length;
  if (s.pending.length) put('unread', s.pending.length + ' 条等待收取 · ' +
    [...new Set(s.pending.map(p => s.contacts[p.uid - 1]))].join('、'));
  put('trace', '已输入 ' + s.inputs + ' 次 · 点击 ' + s.clicks + ' 次');
  put('match', !s.submitted ? '等待收发' : s.checked
    ? (s.confirmed ? '已核对所有已发回复的收件人和内容' : '已核对来信')
    : '等待核对收发结果');
  $('match').classList.toggle('ok', !!s.submitted && s.checked);
  const visible = s.rows.filter(r => filter === 'all' || (filter === 'sent' && r.state === 'sent')
    || (filter === 'waiting' && !r.state && r.canReply)).reverse();
  const key = JSON.stringify([filter, visible]);
  if (key !== previousList) {
    previousList = key;
    $('list').replaceChildren(...visible.map(drawRow));
    $('empty').hidden = visible.length > 0;
    $('list').hidden = !visible.length;
    put('emptyTitle', !s.submitted ? '等待第一条来信' : s.pending.length ? '正在等待会话' : '这个分类下暂无消息');
    put('emptyHelp', !s.submitted ? '选择发信人发送消息，或点「三人同发」测试同时收信。'
      : s.pending.length ? '恢复侧栏后，服务会继续检查来信。' : '切换到「全部」查看收发记录。');
  }
  controls();
}
async function refresh() {
  if (updating || ended) return;
  updating = true;
  try {
    const v = await get('/lab/state');
    if (ended) return;
    if (!v.synthetic || (instance && instance !== v.instance)) throw Error('new_session');
    if (!instance) {
      try { $('auto').checked = sessionStorage.getItem('mode-' + v.instance) !== 'external'; } catch {}
    }
    instance = v.instance;
    state = v;
    offline = false;
    render();
  } catch (e) {
    if (e.message === 'new_session') return finish('联调实例已变化', descriptions.new_session);
    offline = true;
    if (state) render();
    else { put('health', '连接中断'); controls(); }
  } finally { updating = false; }
}
function deliver(all) {
  const uids = all ? [1, 2, 3] : [Number($('sender').elements.uid.value)];
  const text = $('message').value.trim(), auto = $('auto').checked;
  if (!text || !state) return;
  filter = 'all';
  setFilter();
  void run(() => control('deliver', { uids, text, auto }));
}
$('sender').onsubmit = e => { e.preventDefault(); if (!$('one').disabled) deliver(false); };
$('all').onclick = () => deliver(true);
$('message').oninput = controls;
function rememberMode() {
  try { sessionStorage.setItem('mode-' + instance, $('auto').checked ? 'auto' : 'external'); } catch {}
  controls();
}
$('auto').onchange = rememberMode;
$('selected').onchange = () => run(() => control('select', { uid: Number($('selected').value) }));
$('hidden').onchange = () => run(() => control('hide', { uid: Number($('hidden').value) }));
$('reboot').onclick = () => run(() => control('restart'), '重启验证通过，历史消息和回复编号都没变。');
function setFilter() {
  for (const b of document.querySelectorAll('[data-filter]')) b.setAttribute('aria-pressed', b.dataset.filter === filter);
  if (state) render();
}
for (const b of document.querySelectorAll('[data-filter]')) b.onclick = () => { filter = b.dataset.filter; setFilter(); };
put('address', location.host);
$('copyOrigin').onclick = async () => {
  try { await navigator.clipboard.writeText(location.origin); say('已复制本机联调地址'); }
  catch { say('请手动复制 ' + location.origin); }
};
$('example').onclick = () => {
  const cmd = '.\\engine\\runtime\\node.exe .\\lab\\example.mjs ' + location.port;
  modal('用自己的程序联调',
    el('p', '在联调包目录打开 PowerShell。关闭「收到后自动回复」，运行下方示例。看到“已就绪”后，在页面发送一条来信。'),
    el('pre', cmd),
    el('p', '本次模拟地址为 ' + location.origin + '。示例只处理一条新消息，收到确认后退出。'),
    el('pre', 'X-DSL-Local: 1\nGET  /api/inbox\nGET  /api/inbox?after={cursor}&waitMs=15000\nPOST /api/messages/{id}/reply\n     {"uid":1,"text":"已收到"}\nGET  /api/outbox/{任务编号}'),
    el('p', '提交回复时请使用对应来信的 uid 和 id。请求体采用 JSON。先查任务回执，再判断是否成功。'));
  action('复制命令', async () => { await navigator.clipboard.writeText(cmd); dismiss(); say('已复制 PowerShell 命令'); });
  action('关闭自动回复', () => { $('auto').checked = false; rememberMode(); dismiss(); }, true);
};
$('download').onclick = () => {
  const { version, sampled, submitted, received, confirmed, clicks, inputs, switches, restarts, checked, stage } = state;
  const report = { version, synthetic: true, sampled, submitted, received, confirmed, clicks, inputs, switches,
    restarts, checked, stage, receipts: state.rows.map(({ uid, id, jobId, outgoingId, state, openAtArrival }) =>
      ({ uid, sourceId: id, jobId, outgoingId, state, openAtArrival })) };
  const a = el('a');
  a.download = 'DouShanLuma-lab-' + sampled + '.json';
  a.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
};
$('exit').onclick = () => {
  modal('退出本次联调？', el('p', '临时消息将被清除，已保存的记录不受影响。正在运行的正式服务会保持原状。'));
  action('取消', dismiss);
  action('退出联调', async () => { await get('/lab/close', {}); finish(); }, true);
};
controls();
void refresh();
setInterval(() => { if (!document.hidden) void refresh(); }, 650);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
