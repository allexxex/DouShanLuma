import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Rules } from '../../packages/shared/contracts';
import './style.css';

import { get, label, type Network, type Person, type Settings, type Status } from './ui';
import { Chats } from './chats';
import { Messages } from './messages';
import { Diagnostics } from './diagnostics';
import { DesktopTest } from './desktop-test';
import { Icon, type SymbolName } from './icon';

const navigation = [
  ['总览', 'home'],
  ['会话管理', 'users'],
  ['消息日志', 'message'],
  ['收发测试', 'switch'],
  ['连接诊断', 'pulse'],
  ['设置', 'settings'],
] as const satisfies readonly (readonly [string, SymbolName])[];

function Marker({ on = false }: { on?: boolean }) {
  return <i className={on ? 'dot on' : 'dot'} />;
}
function Editor({
  initial,
  people,
  done,
  receiveOnly,
}: {
  initial: Settings;
  people: Person[];
  done: () => void;
  receiveOnly: boolean;
}) {
  const [r, R] = useState(initial.rules),
    [n, N] = useState(initial.network),
    [token, T] = useState(''),
    [signingKey, setSigningKey] = useState(''),
    [clearKey, setClearKey] = useState(false),
    [feedback, F] = useState(''),
    [busy, B] = useState(false);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    B(true);
    try {
      const { hasToken, hasReportSecret, ...network } = n;
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-DSL-Local': '1' },
        body: JSON.stringify({
          rules: r,
          network: {
            ...network,
            ...(n.mode !== 'http' && token ? { token } : {}),
            ...(n.mode === 'http' && (clearKey || signingKey)
              ? { reportSecret: clearKey ? '' : signingKey }
              : {}),
          },
        }),
      });
      if (!res.ok) throw Error();
      T('');
      if (n.mode === 'http') N({ ...n, hasReportSecret: !clearKey && (!!signingKey || hasReportSecret) });
      setClearKey(false);
      setSigningKey('');
      F('设置已保存');
      done();
    } catch {
      F('保存失败，请核对地址、端口及输入值。');
    } finally {
      B(false);
    }
  }
  return (
    <form onSubmit={save}>
      <section>
        <h2>{receiveOnly ? '私聊转发' : '自动回复'}</h2>
        <label className="check">
          <input
            type="checkbox"
            checked={r.enabled}
            onChange={(e) => R({ ...r, enabled: e.target.checked })}
          />
          {receiveOnly ? '向 OneBot 转发私聊' : '启用自动回复'}
        </label>
        <p className="hint">
          {receiveOnly
            ? '当前会话仅收信。启用后将新私聊转发至 OneBot。'
            : '启用后向 OneBot 转发新私聊。只有允许回复的会话才会执行自动回复。关闭后仍可手动回复。'}
        </p>
        {!receiveOnly && (
          <label>
            每位联系人每分钟最多发送
            <input
              type="number"
              required
              min="1"
              max="60"
              value={r.perMinute}
              onChange={(e) => R({ ...r, perMinute: Number(e.target.value) })}
            />
          </label>
        )}
        <div className="columns">
          {(['allow', 'block'] as const).map((k) => (
            <fieldset key={k}>
              <legend>{k === 'allow' ? '联系人白名单' : '联系人黑名单'}</legend>
              <p>
                {k === 'allow'
                  ? '留空时不限定联系人。设置名单后，仅允许所选联系人转发和回复。'
                  : '选中后禁止转发、自动和手动回复，优先于白名单。'}
              </p>
              {people.length ? (
                people.map((p) => (
                  <label className="check" key={p.id}>
                    <input
                      type="checkbox"
                      checked={r[k].includes(p.id)}
                      onChange={(e) =>
                        R({ ...r, [k]: e.target.checked ? [...r[k], p.id] : r[k].filter((i) => i !== p.id) })
                      }
                    />
                    {p.name} <small>#{p.id}</small>
                  </label>
                ))
              ) : (
                <small>尚无联系人</small>
              )}
            </fieldset>
          ))}
        </div>
      </section>
      <section>
        <h2>OneBot 连接</h2>
        <label>
          连接方式
          <select value={n.mode} onChange={(e) => N({ ...n, mode: e.target.value as Network['mode'] })}>
            <option value="reverse">反向 WebSocket · 连接 AstrBot</option>
            <option value="forward">正向 WebSocket + HTTP · 本机监听</option>
            <option value="http">HTTP POST · 事件上报与快速回复</option>
          </select>
        </label>
        {n.mode === 'http' ? (
          <>
            <label>
              HTTP 上报地址
              <input
                type="url"
                required
                placeholder="https://bot.example.org/onebot"
                value={n.reportUrl}
                onChange={(e) => N({ ...n, reportUrl: e.target.value })}
              />
            </label>
            <p className="hint">
              保存后将发送连接事件及心跳。启用转发后，只把新私聊上报给此服务。跨主机须使用 HTTPS。
            </p>
            <label>
              上报签名密钥
              <input
                type="password"
                autoComplete="new-password"
                value={signingKey}
                disabled={clearKey}
                placeholder={n.hasReportSecret ? '已设置，留空保留' : '可选，用于 X-Signature 验签'}
                onChange={(e) => setSigningKey(e.target.value)}
              />
            </label>
            {n.hasReportSecret && (
              <label className="check">
                <input type="checkbox" checked={clearKey} onChange={(e) => setClearKey(e.target.checked)} />
                移除上报签名密钥
              </label>
            )}
          </>
        ) : n.mode === 'reverse' ? (
          <label>
            AstrBot 地址
            <input
              type="url"
              placeholder="wss://bot.example.org/ws"
              value={n.url}
              onChange={(e) => N({ ...n, url: e.target.value })}
            />
          </label>
        ) : (
          <label>
            本机 WebSocket 和 HTTP 端口
            <input
              type="number"
              min="1024"
              max="65535"
              required
              value={n.forwardPort}
              onChange={(e) => N({ ...n, forwardPort: Number(e.target.value) })}
            />
          </label>
        )}
        {n.mode !== 'http' && (
          <>
            <p className="hint">
              {n.mode === 'reverse'
                ? '同机可用 ws://127.0.0.1 开头的地址。跨主机请使用 wss:// 并填写完整路径。'
                : '仅在本机监听。请在连接诊断页查看具体接口地址。'}
            </p>
            <label>
              Access Token
              <input
                type="password"
                autoComplete="new-password"
                placeholder={n.hasToken ? '已保存，留空保留现值' : '请输入令牌'}
                value={token}
                onChange={(e) => T(e.target.value)}
              />
            </label>
          </>
        )}
        {n.mode !== 'forward' && (
          <label className="check">
            <input
              type="checkbox"
              checked={r.reconnect}
              onChange={(e) => R({ ...r, reconnect: e.target.checked })}
            />
            {n.mode === 'http' ? '上报失败后自动检查服务是否恢复' : '反向连接断开后自动重连 AstrBot'}
          </label>
        )}
      </section>
      <div className="actions">
        <button disabled={busy}>{busy ? '保存中…' : '保存设置'}</button>
        <span role="status">{feedback}</span>
      </div>
    </form>
  );
}
function App() {
  const [tab, setTab] = useState(window.location.pathname === '/test' ? '收发测试' : '总览'),
    [s, S] = useState<Status>(),
    [cfg, C] = useState<Settings>(),
    [people, P] = useState<Person[]>([]),
    [error, E] = useState(false),
    [live, setLive] = useState(false),
    [seq, U] = useState(0);
  const refresh = () => U((n) => n + 1);
  useEffect(() => {
    if (!window.EventSource) return;
    const stream = new EventSource('/api/changes');
    let pending: ReturnType<typeof setTimeout> | undefined;
    const invalidate = () => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        refresh();
      }, 100);
    };
    stream.addEventListener('ready', () => {
      setLive(true);
      invalidate();
    });
    stream.onmessage = invalidate;
    stream.onerror = () => {
      setLive(false);
      invalidate();
    };
    return () => {
      clearTimeout(pending);
      stream.close();
    };
  }, []);
  const interval = live ? 15000 : 2500;
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const [s, p, c] = await Promise.all([
          get<Status>('status'),
          get<Person[]>('contacts'),
          get<Settings>('settings'),
        ]);
        if (alive) {
          S(s);
          P(p);
          C(c);
          E(false);
        }
      } catch {
        if (alive) E(true);
      } finally {
        if (alive) timer = setTimeout(load, interval);
      }
    }
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [seq, interval]);
  const navigate = (tab: string) => {
    setTab(tab);
    const path = tab === '收发测试' ? '/test' : '/';
    if (location.pathname !== path) history.replaceState(null, '', path);
    refresh();
    window.scrollTo(0, 0);
  };
  const readOnly =
    s?.agent?.canSend === false &&
    s.agent.chats?.length !== 0 &&
    !s.agent.chats?.some((c) => c.enabled && c.allowReplies);
  const agent = s?.agent;
  const list = agent?.chats;
  const help = s?.accountMismatch
    ? label('account_mismatch')
    : !agent
      ? '启动 Windows Agent 后可在这里查看客户端状态。'
      : agent.detail
        ? label(agent.detail)
        : '';
  return (
    <>
      <header>
        <div className="brand">
          <svg className="brand-mark" aria-hidden="true" viewBox="0 0 36 36">
            <path
              fill="currentColor"
              d="M10 2h16a8 8 0 0 1 8 8v13a8 8 0 0 1-8 8H15l-7 4v-4a8 8 0 0 1-6-8V10a8 8 0 0 1 8-8Z"
            />
            <path
              fill="none"
              stroke="#12392f"
              strokeWidth="3"
              strokeLinecap="round"
              d="M9.5 15q4-6 9-1.8T27 11m-17.5 11q4-6 9-1.8T27 18"
            />
          </svg>
          DouShanLuma
        </div>
        <span>
          <Marker on={!error && !!s} />
          <span className="console-version">本地控制台 {s?.version}</span>
          <span>{error ? '正在重连' : live ? '实时更新' : '定时刷新'}</span>
        </span>
      </header>
      <main>
        <nav aria-label="页面">
          {navigation.map(([t, icon]) => (
            <button aria-current={t === tab ? 'page' : undefined} key={t} onClick={() => navigate(t)}>
              <Icon name={icon} size={17} />
              {t}
            </button>
          ))}
        </nav>
        <div className="title">
          <h1>{tab === '总览' ? '运行总览' : tab}</h1>
          {tab === '总览' && s && (
            <div className="overview-actions">
              <span className="status">
                <Marker on={s.enabled && s.online && s.network.events && !error} />
                {readOnly ? '私聊转发' : '自动回复'}
                {s.enabled ? '已启用' : '已关闭'}
              </span>
              <button className="open-test" onClick={() => navigate('收发测试')}>
                <Icon name="switch" size={17} />
                测试收发
              </button>
            </div>
          )}
        </div>
        {error && <p role="alert">本机服务连接中断，正在重试。页面暂时显示上一次读取的状态。</p>}
        {tab === '设置' ? (
          cfg && <Editor initial={cfg} people={people} receiveOnly={readOnly} done={refresh} />
        ) : tab === '会话管理' ? (
          s && <Chats status={s} refresh={refresh} />
        ) : tab === '收发测试' ? (
          <DesktopTest manage={() => navigate('会话管理')} />
        ) : tab === '连接诊断' ? (
          s &&
          cfg && (
            <Diagnostics
              status={s}
              config={cfg}
              people={people}
              refresh={refresh}
              revision={seq}
              interval={interval}
            />
          )
        ) : tab === '消息日志' ? (
          <Messages key="logs" people={people} revision={seq} refresh={refresh} interval={interval} />
        ) : (
          <>
            <div className="metrics">
              {(
                [
                  ['今日接收', s?.counts.received, 'inbox'],
                  ['今日发送', s?.counts.sent, 'send'],
                  ['发送失败', s?.counts.failed, 'failed'],
                  ['待核实', s?.counts.unknown, 'clock'],
                ] as const
              ).map(([k, v, icon]) => (
                <div key={k} className={'metric-' + icon + (v ? ' has-count' : '')}>
                  <span>{k}</span>
                  <Icon name={icon} size={20} />
                  <strong>{v ?? '—'}</strong>
                </div>
              ))}
            </div>
            <section>
              <div className="section-head">
                <h2>连接状态</h2>
                <button className="link" onClick={() => navigate('连接诊断')}>
                  查看诊断 →
                </button>
              </div>
              <div className="connections">
                {[
                  [
                    '抖音聊天',
                    s?.accountMismatch
                      ? '账号不一致'
                      : agent?.detail === 'visible_minimized_reading'
                        ? '最小化，仅收当前会话'
                        : agent
                          ? label(agent.state)
                          : '状态未知',
                    s?.online,
                  ],
                  ['Windows Agent', agent ? '在线' : s ? '离线' : '读取中', !!agent],
                  [
                    s?.mode === 'http' ? 'OneBot HTTP' : 'OneBot WebSocket',
                    s?.mode === 'reverse' && cfg && !cfg.network.url && !s.network.events
                      ? '未配置'
                      : s
                        ? label(s.network.state)
                        : '读取中',
                    s?.network.state === 'connected',
                  ],
                  [
                    'AstrBot',
                    s?.mode === 'reverse'
                      ? s.network.events && s.network.api
                        ? '已连接'
                        : cfg?.network.url
                          ? '未连接'
                          : '未配置'
                      : s?.mode === 'http'
                        ? '使用 HTTP 服务'
                        : '正向模式 · 对端身份未知',
                    s?.mode === 'reverse' && s.network.events && s.network.api,
                  ],
                ].map(([a, b, c]) => (
                  <div key={String(a)}>
                    <small>{a}</small>
                    <strong>
                      <Marker on={!!c} />
                      {b}
                    </strong>
                  </div>
                ))}
              </div>
              <div className={'agent-guidance section-head' + (s && !s.online ? ' limited' : '')}>
                <div>
                  <Icon name={s?.online ? 'confirmed' : 'tip'} />
                  <p>
                    {s ? help || '服务正在读取桌面会话。' : '正在读取本机状态…'}
                    {agent?.version && <small>客户端 {agent.version}</small>}
                  </p>
                </div>
                {list && (
                  <button className="link" onClick={() => navigate('会话管理')}>
                    {list.length ? '管理 ' + list.length + ' 个会话' : '绑定第一个会话'} →
                  </button>
                )}
              </div>
              {s?.network.detail && <p role="alert">{label(s.network.detail)}</p>}
              {s && !s.enabled && !s.network.events && (
                <p className="hint">
                  本机收发测试无需连接机器人。日常自动回复需在设置中连接 OneBot 并启用转发。
                </p>
              )}
              {s?.enabled && !s.network.events && !s.network.detail && (
                <p className="hint">尚未连接事件通道，自动回复暂时不可用。</p>
              )}
            </section>
            <Messages
              key="recent"
              interval={interval}
              people={people}
              revision={seq}
              refresh={refresh}
              more={() => navigate('消息日志')}
            />
          </>
        )}
      </main>
    </>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
