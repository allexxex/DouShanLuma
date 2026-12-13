import { useEffect, useRef, useState } from 'react';
import { clock, errorLabel, get, label, post, type Person, type Row } from './ui';

function Reply({ row, close, done }: { row: Row; close: () => void; done: (state: string) => void }) {
  const box = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const current = box.current!;
    current.showModal();
    return () => current.close();
  }, []);
  async function submit() {
    if (busy || !text.trim()) return;
    setError('');
    setBusy(true);
    try {
      const job = await post<{ id: number; state: string }>('messages/' + row.id + '/reply', {
        uid: row.uid,
        text,
      });
      done(job.state);
    } catch (err) {
      setError(errorLabel(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={box}
      aria-labelledby="reply-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <h2 id="reply-title">
        回复 {row.name} <small>#{row.uid}</small>
      </h2>
      <blockquote>{row.text}</blockquote>
      <small>
        消息 #{row.id} · {clock(row.time)}
      </small>
      <label>
        回复文字
        <input
          autoFocus
          type="text"
          maxLength={4096}
          autoComplete="off"
          placeholder="输入单行文字"
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={busy}
        />
      </label>
      <p className="hint">
        {row.replyDeferred
          ? '会话暂时不可用。提交后会保留这条回复，恢复并重新核对联系人后再发送。'
          : '将通过抖音聊天发给此联系人。这条消息只能回复一次。'}
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button type="button" onClick={submit} disabled={!text.trim() || busy}>
          {busy ? '正在提交…' : row.replyDeferred ? '确认排队' : '确认发送'}
        </button>
        <button type="button" className="secondary" onClick={close} disabled={busy}>
          取消
        </button>
      </div>
    </dialog>
  );
}

type Props = { people: Person[]; more?: () => void; revision: number; refresh: () => void; interval: number };
const pageSize = 30;
export function Messages({ people, more, revision, refresh, interval }: Props) {
  const [rows, setRows] = useState<Row[]>([]);
  const [q, setQ] = useState('');
  const [uid, setUid] = useState('');
  const [state, setState] = useState('');
  const [cursors, setCursors] = useState<number[]>([]);
  const [selected, setSelected] = useState<Row>();
  const [error, setError] = useState(false);
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const size = more ? 5 : pageSize;
  const before = cursors.at(-1);
  const lastQuery = useRef('');
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const query = new URLSearchParams({ limit: String(size + 1) });
    if (q.trim()) query.set('q', q.trim());
    if (uid) query.set('uid', uid);
    if (state) query.set('state', state);
    if (before) query.set('before', String(before));
    const load = async () => {
      try {
        const data = await get<Row[]>('messages?' + query);
        if (active) {
          setRows(data);
          setError(false);
        }
      } catch {
        if (active) setError(true);
      } finally {
        if (active) {
          setLoading(false);
          timer = setTimeout(load, interval);
        }
      }
    };
    const changed = lastQuery.current !== query.toString();
    lastQuery.current = query.toString();
    if (changed) setLoading(true);
    timer = setTimeout(load, changed && q ? 180 : 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [q, uid, state, size, before, revision, interval]);
  const reset = () => {
    setCursors([]);
    setNotice('');
  };
  return (
    <section className="log">
      <div className="section-head">
        <h2>{more ? '最近私聊' : '私聊记录'}</h2>
        {more && (
          <button className="link" onClick={more}>
            查看全部 →
          </button>
        )}
      </div>
      {!more && (
        <div className="filters">
          <input
            type="search"
            aria-label="搜索私聊"
            maxLength={256}
            placeholder="搜索联系人、收到的文字或回复"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              reset();
            }}
          />
          <select
            aria-label="按联系人筛选"
            value={uid}
            onChange={(e) => {
              setUid(e.target.value);
              reset();
            }}
          >
            <option value="">全部联系人</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · #{p.id}
              </option>
            ))}
          </select>
          <select
            aria-label="按状态筛选"
            value={state}
            onChange={(e) => {
              setState(e.target.value);
              reset();
            }}
          >
            <option value="">全部状态</option>
            <option value="open">尚未回复</option>
            <option value="busy">处理中</option>
            <option value="sent">已发送</option>
            <option value="failed">发送失败</option>
            <option value="unknown">待核实</option>
            <option value="relay_attempted">已尝试转发</option>
            <option value="reported">上报成功</option>
            <option value="later_outgoing">已有后续发言</option>
            <option value="unconfirmed">推送结果未知</option>
          </select>
        </div>
      )}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {error && <p role="alert">读取记录失败，正在重试。</p>}
      {rows.length ? (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {['联系人', '收到的文字', '回复', '接收 / 发送时间', '处理状态'].map((t) => (
                  <th key={t}>{t}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, size).map((row) => (
                <tr key={row.id}>
                  <td>
                    {row.name}
                    <small>用户 #{row.uid}</small>
                  </td>
                  <td data-label="收到">
                    {row.text}
                    <small>消息 #{row.id}</small>
                  </td>
                  <td data-label="回复">
                    {row.reply || '—'}
                    {row.origin && (
                      <small>
                        {row.origin === 'manual' ? '手动回复' : row.origin === 'test' ? '收发测试' : 'OneBot'}
                      </small>
                    )}
                  </td>
                  <td data-label="时间">
                    <small>{clock(row.time)}</small>
                    {row.sent && <small>{clock(row.sent)}</small>}
                  </td>
                  <td data-label="状态">
                    <span className={'tag ' + (row.state || '')}>{label(row.state || row.flow)}</span>
                    {row.reason && <small>{label(row.reason)}</small>}
                    {row.flow === 'later_outgoing' && <small>补读时已看到后续出站，未再回复</small>}
                    {row.replyDeferred && (
                      <small>{row.canReply ? '会话暂不可用，可排队回复' : '等待会话恢复并重新核对'}</small>
                    )}
                    {row.canReply && (
                      <button className="reply" disabled={error || loading} onClick={() => setSelected(row)}>
                        手动回复
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="empty">
          {loading ? '正在读取…' : q || uid || state || before ? '没有匹配的私聊记录' : '尚无私聊记录'}
        </div>
      )}
      {!more && (before || rows.length > size) && (
        <div className="pager">
          <button
            className="link"
            disabled={!before || loading}
            onClick={() => setCursors(cursors.slice(0, -1))}
          >
            ← 更新记录
          </button>
          <small>第 {cursors.length + 1} 页</small>
          <button
            className="link"
            disabled={rows.length <= size || loading}
            onClick={() => setCursors([...cursors, rows[size - 1].id])}
          >
            更早记录 →
          </button>
        </div>
      )}
      {selected && (
        <Reply
          row={selected}
          close={() => setSelected(undefined)}
          done={(jobState) => {
            setNotice('回复任务已记录 · ' + label(jobState) + '。请以消息日志中的最终状态为准。');
            setSelected(undefined);
            refresh();
          }}
        />
      )}
    </section>
  );
}
