'use strict';
const byId = (id) => document.getElementById(id);
const run = byId('run'),
  slow = byId('slow'),
  closeButton = byId('close');
const timeline = [...document.querySelectorAll('ol li')];
const bar = [...document.querySelectorAll('.meter div')];
const steps = ['first', 'restart', 'hidden', 'duplicate', 'recover', 'verify', 'done'];
const captions = {
  prepare: '启动模拟窗口',
  first: '交替收信',
  restart: '恢复旧编号',
  hidden: '等待会话恢复',
  duplicate: '核对无效码',
  recover: '切回原会话',
  verify: '核对记录',
  done: '全部通过',
  idle: '待自检',
};
const people = ['Alice', 'Bob', 'Cara'];
const rows = people.map((name, i) => {
  const row = document.createElement('tr');
  row.innerHTML =
    '<th scope="row"><div class="who"><span aria-hidden="true" class="avatar">' +
    name[0] +
    '</span><div>' +
    name +
    '<small hidden>当前会话</small></div></div></th><td></td><td></td>';
  byId('senders').append(row);
  return row;
});
let latest,
  busy = false,
  timer,
  closed = false;
const notice = (message = '') => {
  byId('notice').textContent = message;
  byId('notice').hidden = !message;
};
function applyControls() {
  const disabled = closed || busy || !latest || latest.result === 'running';
  run.disabled = disabled;
  closeButton.disabled = disabled;
  slow.disabled = disabled;
}
function slowLabel() {
  byId('delayNote').textContent = slow.checked
    ? '等待正文加载，再核对收件人。'
    : '原会话恢复时核对待办和收件人。';
}
slow.addEventListener('change', slowLabel);
function show(s) {
  const running = s.result === 'running',
    fail = s.result === 'failed',
    passed = s.result === 'pass';
  if (!latest || latest.revision !== s.revision || running) {
    slow.checked = s.slow;
    slowLabel();
  }
  latest = s;
  document.body.dataset.result = s.result;
  byId('version').textContent = 'v' + s.version;
  byId('status').textContent = fail ? '未通过' : captions[s.stage];
  run.querySelector('use').setAttribute('href', s.result === 'idle' ? '#play' : '#turn');
  run.querySelector('span').textContent = running ? '检查中…' : s.result === 'idle' ? '开始自检' : '重新自检';
  for (const id of ['received', 'confirmed', 'switches', 'ignored']) byId(id).textContent = s[id];
  const elapsed = s.started ? Math.max(0, Math.floor(((s.ended || Date.now()) - s.started) / 1000)) : 0;
  byId('elapsed').textContent = [Math.floor(elapsed / 60), elapsed % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
  bar.forEach((node, i) => {
    node.className = i < s.confirmed ? 'complete' : running && i === s.confirmed ? 'current' : '';
  });
  const active = s.stage === 'prepare' ? 0 : steps.indexOf(s.stage);
  timeline.forEach((item, i) => {
    item.className = i < active ? 'finished' : i !== active ? '' : fail ? 'interrupted' : 'current';
    if (i === active) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  });
  rows.forEach((row, i) => {
    row.querySelector('small').hidden = !(running && s.active === i + 1);
    for (const round of [1, 2]) {
      const cell = row.cells[round];
      const item = s.receipts.find((r) => r.uid === i + 1 && r.round === round);
      if (!item) {
        const incoming = s.inFlight.find((r) => r.uid === i + 1 && r.round === round);
        if (incoming) {
          const tag = incoming.sourceId + '-' + incoming.state + (fail ? '-interrupted' : '');
          if (cell.dataset.current !== tag) {
            cell.dataset.current = tag;
            const status = fail ? '未确认' : incoming.state === 'working' ? '发送中' : '已收待回';
            cell.innerHTML =
              '<span class="entry received"><i></i>' + status + '</span><span class="line"></span>';
            cell.querySelector('.line').textContent = '#' + incoming.sourceId;
            cell.title = '来信编号 ' + incoming.sourceId + '，' + status;
          }
          continue;
        }
        const label = fail
          ? '未确认'
          : running && round === 2 && i === 0 && ['hidden', 'duplicate'].includes(s.stage)
            ? '暂时隐藏'
            : '待接收';
        const tag = 'pending-' + label;
        if (cell.dataset.current !== tag) {
          cell.dataset.current = tag;
          cell.innerHTML = '<span class="entry"><i></i>' + label + '</span>';
          cell.removeAttribute('title');
        }
        continue;
      }
      const tag = item.sourceId + '-' + item.outgoingId;
      if (cell.dataset.current === tag) continue;
      cell.dataset.current = tag;
      cell.innerHTML =
        '<span class="checked"><svg aria-hidden="true"><use href="#tick"/></svg>已回复</span>' +
        '<span class="line"><span></span><svg aria-hidden="true"><use href="#arrow"/></svg><span></span></span>';
      const pair = cell.querySelectorAll('.line span');
      pair[0].textContent = '#' + item.sourceId;
      pair[1].textContent = '#' + item.outgoingId;
      cell.title = '来信编号 ' + item.sourceId + '，出站编号 ' + item.outgoingId;
    }
  });
  byId('resultNote').textContent = passed
    ? '三人各收到 2 条模拟回复。共 ' +
      s.typed +
      ' 批输入、' +
      s.clicks +
      ' 次点击，重启前的消息编号和回执保持一致。'
    : running
      ? '左侧编号代表来信，右侧编号代表对应的出站记录。刷新页面可继续查看本次进度。'
      : fail
        ? '本次检查未通过，表中只展示实际确认的模拟回复。'
        : '自检使用临时数据库，不读取真实私聊，也不会向真实联系人发消息。';
  byId('export').hidden = !s.ended;
  notice(fail ? '「' + captions[s.stage] + '」未完成。可以保存本次报告，稍后再试。' : '');
  applyControls();
  clearTimeout(timer);
  if (running) timer = setTimeout(refresh, 420);
}
async function request(path, value) {
  const res = await fetch('/api/' + path, {
    method: value ? 'POST' : 'GET',
    headers: value ? { 'X-DSL-Check': '1', 'Content-Type': 'application/json' } : {},
    body: value ? JSON.stringify(value) : undefined,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw Error('local status ' + res.status);
  return res.json();
}
async function refresh() {
  if (closed || busy) return;
  try {
    show(await request('status'));
  } catch {
    notice('暂时连不上自检服务。若已自动退出，请重新打开 DouShanLuma.Check.exe。');
    clearTimeout(timer);
    timer = setTimeout(refresh, 2600);
  }
}
async function action(quit) {
  if (!latest || busy || closed || latest.result === 'running') return;
  clearTimeout(timer);
  busy = true;
  applyControls();
  try {
    if (quit) {
      await request('close', { revision: latest.revision });
      closed = true;
      notice('已退出自检，可以关闭本页。正常收发服务不受影响。');
      byId('export').hidden = true;
      byId('status').textContent = '已退出';
    } else {
      show(await request('run', { revision: latest.revision, slow: slow.checked }));
    }
  } catch {
    notice('本次操作未确认，正在重新读取本机状态。');
    timer = setTimeout(refresh, 500);
  } finally {
    busy = false;
    applyControls();
  }
}
run.addEventListener('click', () => action(false));
closeButton.addEventListener('click', () => action(true));
window.addEventListener('pageshow', (e) => {
  if (e.persisted) refresh();
});
refresh();
