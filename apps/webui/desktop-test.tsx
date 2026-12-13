import { useEffect, useRef, useState } from 'react';
import { clock, errorLabel, get, label, post } from './ui';
import { Icon } from './icon';
import './desktop-test.css';

type Contact = {
  uid: number;
  name: string;
  selected: boolean;
  switches: number;
  background: boolean;
  writable: boolean;
  detail: string;
};
type Item = {
  uid: number;
  round: number;
  code: string;
  reply: string;
  state: string;
  reason: string | null;
  sourceId: number | null;
  jobId: number | null;
  outgoingId: number | null;
  receivedAt: number | null;
  sentAt: number | null;
};
type Session = {
  id: string;
  startedAt: number;
  expiresAt: number;
  active: boolean;
  received: number;
  confirmed: number;
  items: Item[];
};
type Snapshot = {
  online: boolean;
  now: number;
  detail: string;
  contacts: Contact[];
  session: Session | null;
};
const states: Record<string, string> = {
  waiting: '等待来信',
  pending: '已收到，等待发送',
  working: '正在发送',
  unknown: '回执待核实',
  sent: '已确认发送',
  failed: '发送失败',
  cancelled: '已停止',
  expired: '已过期',
  blocked: '已拦截',
};

const duration = (ms: number) => (ms < 1000 ? Math.round(ms) + ' 毫秒' : (ms / 1000).toFixed(1) + ' 秒');
const countdown = (seconds: number) => Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');

function RunResults({
  run,
  snapshot,
  offline,
  busy,
  stop,
}: {
  run: Session;
  snapshot: Snapshot;
  offline: boolean;
  busy: boolean;
  stop: () => void;
}) {
  const [copied, setCopied] = useState('');
  const [copyError, setCopyError] = useState('');
  const [remainingOnly, setRemainingOnly] = useState(false);
  const [person, setPerson] = useState(0);
  const total = run.items.length;
  const complete = run.confirmed === total;
  const left = Math.max(0, Math.ceil((run.expiresAt - snapshot.now) / 1000));
  const uncertain = run.items.some((i) => i.state === 'unknown');
  const recipients = [...new Set(run.items.map((i) => i.uid))];
  const current = (uid: number) => snapshot.contacts.find((c) => c.uid === uid);
  const visible = run.items.filter(
    (i) => (!person || i.uid === person) && (!remainingOnly || complete || i.state !== 'sent'),
  );
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(''), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      setCopyError('');
    } catch {
      setCopyError('未能写入剪贴板，请选中测试码后手动复制。');
    }
  }
  return (
    <section className="test-run" aria-labelledby="test-run-title">
      <div className="section-head">
        <h2 id="test-run-title">
          {complete && <Icon name="confirmed" size={22} />}
          {run.active ? '等待测试完成' : complete ? '全部收发成功' : '本轮已结束'}
        </h2>
        {run.active ? (
          <button className="stop-test" disabled={busy || offline} onClick={stop}>
            停止测试
          </button>
        ) : (
          <small>开始于 {clock(run.startedAt / 1000)}</small>
        )}
      </div>
      <p className="hint">
        {run.active
          ? '请让每位联系人从自己的账号逐条发来对应测试码。要验证后台切回，可先打开另一个会话，并保持测试联系人在左栏可见。'
          : complete
            ? '每条测试消息都已在对应会话中确认发送。本轮测试码已失效。'
            : '未使用的测试码已失效。请查看下面的结果，排除问题后可重新测试。'}
      </p>
      {uncertain && <p className="notice">有回复正在核对发送回执，请勿重复发送。其他联系人仍可正常测试。</p>}
      <div className="run-meter">
        <div className="run-totals" role="status">
          <span>
            <Icon name="inbox" />
            已收到{' '}
            <strong>
              {run.received} / {total}
            </strong>
          </span>
          <span>
            <Icon name="send" />
            确认发送{' '}
            <strong>
              {run.confirmed} / {total}
            </strong>
          </span>
        </div>
        {run.active && (
          <span className="time-left" role="timer">
            <Icon name="clock" />
            {offline ? '正在重连' : left ? '剩余 ' + countdown(left) : '等待发送结果'}
          </span>
        )}
        <progress value={run.confirmed} max={total} aria-label="已确认回复的进度" />
      </div>
      {copyError && <p role="alert">{copyError}</p>}
      {total > 6 && (
        <div className="run-filters">
          <select
            aria-label="查看联系人结果"
            value={person}
            onChange={(e) => setPerson(Number(e.target.value))}
          >
            <option value={0}>全部测试联系人</option>
            {recipients.map((uid) => (
              <option key={uid} value={uid}>
                {current(uid)?.name} #{uid}
              </option>
            ))}
          </select>
          {!complete && (
            <label className="check">
              <input
                type="checkbox"
                checked={remainingOnly}
                onChange={(e) => setRemainingOnly(e.target.checked)}
              />
              隐藏已确认
            </label>
          )}
        </div>
      )}
      <div className="code-head" aria-hidden="true">
        <span>联系人</span>
        <span>测试码与预期回复</span>
        <span>收发结果</span>
      </div>
      {!visible.length && <p className="empty">当前筛选范围内没有待确认的回复。</p>}
      {visible.map((item) => {
        const contact = current(item.uid);
        const waiting = item.state === 'waiting';
        const delay = item.receivedAt !== null && item.sentAt !== null ? item.sentAt - item.receivedAt : -1;
        return (
          <article key={item.code} className="test-code">
            <div className="code-owner">
              <strong>{contact?.name || '联系人'}</strong>
              <small>
                #{item.uid} · 第 {item.round} 次
              </small>
            </div>
            <div>
              <div className="copy-area">
                <code>{item.code}</code>
                {waiting && run.active && left > 0 && (
                  <button className="reply" disabled={offline} onClick={() => void copy(item.code)}>
                    <Icon name={copied === item.code ? 'check' : 'copy'} size={15} />
                    {copied === item.code ? '已复制' : '复制测试码'}
                  </button>
                )}
              </div>
              <small>预期回复「{item.reply}」</small>
            </div>
            <div className="code-state">
              <span className={'tag ' + item.state}>{states[item.state] || label(item.state)}</span>
              {delay >= 0 && <span className="test-time">用时 {duration(delay)}</span>}
              {item.reason && <small>{label(item.reason)}</small>}
              {!item.reason && contact && !contact.writable && (waiting || item.state === 'pending') && (
                <small>{label(contact.detail)}</small>
              )}
              {item.receivedAt !== null && (
                <small>
                  收信 #{item.sourceId} · {clock(item.receivedAt / 1000)}
                </small>
              )}
              {item.sentAt !== null && (
                <small>
                  出站 #{item.outgoingId} · {clock(item.sentAt / 1000)}
                </small>
              )}
            </div>
          </article>
        );
      })}
      {run.active && (
        <p className="detail">停止测试会撤销未使用的测试码和排队中的测试回复。已点击发送的任务只核对回执。</p>
      )}
    </section>
  );
}

export function DesktopTest({ manage }: { manage: () => void }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [picked, choose] = useState<number[]>([]);
  const [rounds, repeat] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [refresh, update] = useState(0);
  const [query, setQuery] = useState('');
  const submitting = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    async function poll() {
      clearTimeout(timer);
      if (submitting.current) return;
      controller?.abort();
      const request = (controller = new AbortController());
      const epoch = generation.current;
      const current = () => mounted && request === controller && epoch === generation.current;
      const timeout = setTimeout(() => request.abort(), 8000);
      let active = false;
      try {
        const next = await get<Snapshot>('test', request.signal);
        if (current()) {
          setSnapshot(next);
          setOffline(false);
          active = !!next.session?.active;
        }
      } catch {
        if (current()) setOffline(true);
      } finally {
        clearTimeout(timeout);
        if (current()) timer = setTimeout(poll, document.hidden ? 15000 : active ? 1000 : 2500);
      }
    }
    const visible = () => {
      if (!document.hidden && !submitting.current) void poll();
    };
    document.addEventListener('visibilitychange', visible);
    void poll();
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', visible);
      controller?.abort();
      clearTimeout(timer);
    };
  }, [refresh]);
  const run = snapshot?.session;
  const contacts = snapshot?.contacts ?? [];
  const ready = contacts.filter((c) => c.writable);
  const selected = contacts.filter((c) => picked.includes(c.uid));
  const needBackground = selected.length > 1 && selected.some((c) => !c.background);
  const lost = selected.length !== picked.length || selected.some((c) => !c.writable);
  const allowed = !!snapshot?.online && !offline && selected.length > 0 && !lost && !needBackground;
  const needle = query.trim().toLowerCase();
  const visible = contacts.filter((c) =>
    run?.active
      ? run.items.some((i) => i.uid === c.uid)
      : contacts.length <= 6 || !needle || (c.name.toLowerCase() + ' #' + c.uid).includes(needle),
  );
  async function submit(stop: boolean) {
    if (submitting.current || offline || !snapshot || (stop ? !run?.active : !allowed || run?.active)) return;
    submitting.current = true;
    generation.current++;
    setBusy(true);
    setError('');
    try {
      const response: Session = stop
        ? await post('test/' + run!.id + '/stop', {})
        : await post('test', { uids: picked, rounds });
      generation.current++;
      setSnapshot((s) => s && { ...s, session: response, now: stop ? s.now : response.startedAt });
      setQuery('');
    } catch (e) {
      setError(errorLabel(e));
    } finally {
      submitting.current = false;
      setBusy(false);
      update((x) => x + 1);
    }
  }
  const handleSelection = (id: number, checked: boolean) => {
    setError('');
    choose((before) => (checked ? [...new Set([...before, id])] : before.filter((n) => n !== id)));
  };
  const active = !!run?.active;
  const results = run && snapshot && (
    <RunResults
      key={run.id}
      run={run}
      snapshot={snapshot}
      offline={offline}
      busy={busy}
      stop={() => void submit(true)}
    />
  );
  return (
    <div className="desktop-test">
      {offline && <p role="alert">暂时连不上本机服务，显示上次读取的状态。正在重连。</p>}
      {snapshot && !snapshot.online && !offline && (
        <div className="test-advice" role="status">
          <Icon name="tip" size={20} />
          <span>
            <strong>桌面暂时无法收发</strong>
            {label(snapshot.detail)}
          </span>
        </div>
      )}
      {active && results}
      {error && active && <p role="alert">{error}</p>}
      <section className="test-controls" aria-labelledby="contacts-heading">
        <div className="section-head">
          <h2 id="contacts-heading">{active ? '本轮联系人' : '选择测试联系人'}</h2>
          <button className="link" onClick={manage}>
            管理会话 →
          </button>
        </div>
        {!active && (
          <p className="hint">
            每人每次生成一个专属测试码，5 分钟内原样发来，就会收到一条真实回复。无需连接
            AstrBot，不改变日常自动回复设置。
          </p>
        )}
        {snapshot && !active && contacts.length > 0 && (
          <div className="roster-tools">
            <span>
              可测试{' '}
              <b>
                {ready.length} / {contacts.length}
              </b>{' '}
              人
            </span>
            <span>
              已选 <b>{picked.length}</b> 人
            </span>
            {picked.length > 0 && (
              <button
                className="link"
                disabled={busy}
                onClick={() => {
                  choose([]);
                  setError('');
                }}
              >
                清空选择
              </button>
            )}
            {contacts.length > 6 && (
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="筛选测试联系人"
                placeholder="搜索昵称或编号"
              />
            )}
          </div>
        )}
        {visible.length > 0 && (
          <div className="test-people">
            {visible.map((c) => (
              <label
                key={c.uid}
                className={'test-person' + (active ? ' in-run' : '') + (c.writable ? '' : ' unavailable')}
              >
                {active ? (
                  <Icon name={c.writable ? 'confirmed' : 'tip'} size={19} />
                ) : (
                  <input
                    type="checkbox"
                    aria-label={'选择 ' + c.name + ' #' + c.uid}
                    checked={picked.includes(c.uid)}
                    disabled={busy || offline || (!c.writable && !picked.includes(c.uid))}
                    onChange={(e) => handleSelection(c.uid, e.target.checked)}
                  />
                )}
                <span className="test-name">
                  <strong>{c.name}</strong> <small>#{c.uid}</small>
                  <small>
                    {!c.writable
                      ? label(c.detail)
                      : c.selected
                        ? '当前会话'
                        : c.background
                          ? '等待后台来信'
                          : '仅当前会话可用'}
                  </small>
                </span>
                {c.background && (
                  <span className="switch-total" title="本次 Agent 运行期间已核实的切回次数">
                    <Icon name="switch" size={15} />
                    切回 {c.switches} 次
                  </span>
                )}
              </label>
            ))}
          </div>
        )}
        {!snapshot && !offline && <p className="empty">正在读取本机状态…</p>}
        {snapshot && !contacts.length && (
          <div className="test-empty">
            <Icon name="users" size={26} />
            <strong>还没有可测试的联系人</strong>
            <p>打开一位联系人的私聊，在会话管理中绑定并开启「允许回复」。</p>
            <button className="reply" onClick={manage}>
              前往绑定会话
            </button>
          </div>
        )}
        {!active && !!contacts.length && !visible.length && (
          <p className="empty">没有匹配的联系人，请换个昵称或编号。</p>
        )}
        {!active && needBackground && <p className="notice">{label('test_background_required')}</p>}
        {!active && lost && (
          <p className="notice">所选会话的状态发生了变化，请取消暂时不可用的联系人，或等其恢复。</p>
        )}
        {!active && contacts.length > 0 && (
          <div className="actions test-start">
            <label>
              每人测试次数
              <select
                value={rounds}
                disabled={busy || offline}
                onChange={(e) => repeat(Number(e.target.value))}
              >
                {[1, 2, 3].map((n) => (
                  <option key={n} value={n}>
                    {n} 次
                  </option>
                ))}
              </select>
            </label>
            <span>
              {picked.length === 0
                ? ready.length
                  ? '请选择联系人'
                  : '请先恢复可用会话'
                : '最多回复 ' + picked.length * rounds + ' 条'}
            </span>
            <button onClick={() => void submit(false)} disabled={!allowed || busy}>
              开始收发测试
              <Icon name="arrow" size={17} />
            </button>
          </div>
        )}
        {error && !active && <p role="alert">{error}</p>}
      </section>
      {!active && results}
      <details className="test-reference">
        <summary>
          <Icon name="code" />
          本机接入 <small>HTTP 接口</small>
        </summary>
        <p className="hint">
          当前地址为 <code>{location.origin}</code>，请求头使用 <code>X-DSL-Local: 1</code>。
        </p>
        <div className="test-api">
          <code>GET /api/reliability</code>
          <span>查看桌面状态与待处理任务</span>
          <code>GET /api/inbox?after=消息编号</code>
          <span>从上次读取的位置继续收信</span>
          <code>POST /api/messages/消息编号/reply</code>
          <span>对指定入站消息提交一次回复</span>
          <code>GET /api/outbox/任务编号</code>
          <span>核对实际发送结果</span>
          <code>GET /api/test</code>
          <span>查看本轮测试和每位联系人的可用状态</span>
        </div>
      </details>
    </div>
  );
}
