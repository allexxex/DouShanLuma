import { useEffect, useState } from 'react';
import { label, clock, get, post, errorLabel, type Settings, type Status, type Person } from './ui';

const actions = [
  ['get_status', '运行状态'],
  ['get_login_info', '机器人身份'],
  ['get_version_info', '版本信息'],
  ['get_friend_list', '联系人列表'],
  ['get_stranger_info', '联系人信息'],
  ['get_friend_msg_history', '最近私聊'],
  ['get_msg', '单条消息'],
  ['can_send_image', '图片能力'],
  ['can_send_record', '语音能力'],
];
const names: Record<string, string> = {
  incoming: '收到私聊',
  onebot_reply: '收到 OneBot 回复',
  manual_reply: '提交手动回复',
  send_sent: '确认已发送',
  send_failed: '发送失败',
  send_unknown: '发送结果待核实',
  send_retry: '等待重试',
  send_waiting: '正在等待会话或输入焦点',
  test_started: '已开始收发测试',
  test_stopped: '已停止收发测试',
  test_matched: '已接收测试码',
  test_blocked: '未放行测试回复',
  policy_updated: '已更新规则',
  chat_bound: '已绑定会话',
  chat_updated: '已更新会话',
  chat_paused: '暂停会话',
  reconnect_requested: '手动重连',
  chat_rebased: '手动确认会话收信位置',
  chat_blocked: '会话暂时受限',
  chat_restored: '会话恢复',
  core_restarted: '本机服务已自动重启',
  worker_restarted: '桌面进程已自动重启',
  quick_reply_rejected: '已拦截无效的快速回复',
};
type EventRow = { id: number; time: number; event: string; ref: number | null; reason: string | null };
function describe(event: string) {
  if (event.startsWith('agent_')) return 'Windows Agent · ' + label(event.slice(6));
  if (event.startsWith('network_')) return 'OneBot · ' + label(event.slice(8));
  return names[event] || event;
}
function Activity({ revision, interval }: { revision: number; interval: number }) {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function reload() {
      try {
        const data = await get<EventRow[]>('activity');
        if (alive) {
          setEvents(data);
          setFailed(false);
        }
      } catch {
        if (alive) setFailed(true);
      } finally {
        if (alive) timer = setTimeout(reload, interval);
      }
    }
    void reload();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [revision, interval]);
  return (
    <section>
      <h2>运行记录</h2>
      <p className="hint">最近 60 个事件。这里不展示聊天正文或连接密钥。</p>
      {failed && <p role="alert">读取运行记录失败，正在重试。</p>}
      <ol className="activity">
        {events.map((e) => (
          <li key={e.id}>
            <small>{clock(e.time / 1000)}</small>
            <span>
              {describe(e.event)}
              {e.reason && ' · ' + label(e.reason)}
            </span>
            {e.ref != null && (
              <small>
                {['incoming', 'quick_reply_rejected', 'test_blocked'].includes(e.event)
                  ? '消息'
                  : e.event === 'core_restarted'
                    ? '重启次数'
                    : e.event.startsWith('chat_')
                      ? '用户'
                      : '任务'}{' '}
                #{e.ref}
              </small>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
type Reliability = {
  mode: string;
  now: number;
  startedAt: number;
  changedAt: number;
  heartbeatAgeMs: number | null;
  coreRestarts: number;
  workerRestarts: number;
  enabled: number;
  ready: number;
  writable: number;
  pending: number;
  working: number;
  unknown: number;
  oldestAgeMs: number | null;
  botRecovery?: { contacts: number; queued: number; nextAt: number | null };
  lastReceivedAt: number | null;
  lastConfirmedAt: number | null;
  serviceMemoryMB: number;
  workerMemoryMB: number | null;
  detail: string;
};
const modes: Record<string, string> = {
  offline: '桌面进程未连接',
  passive: '仅收当前会话',
  blocked: '暂时无法收发',
  partial: '部分会话受限',
  receive_only: '仅收信',
  ready: '收发就绪',
};
function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return seconds + ' 秒';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分钟';
  return Math.floor(seconds / 3600) + ' 小时 ' + Math.floor((seconds % 3600) / 60) + ' 分钟';
}
function ReliabilityPanel() {
  const [info, show] = useState<Reliability | null>();
  useEffect(() => {
    let active = true,
      timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const r = await get<Reliability>('reliability');
        if (active) show(r);
      } catch {
        if (active) show(null);
      } finally {
        if (active) timer = setTimeout(update, 3000);
      }
    }
    void update();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);
  return (
    <section>
      <div className="section-head">
        <h2>桌面收发状态</h2>
        {info && <small>服务已运行 {duration(info.now - info.startedAt)}</small>}
      </div>
      {!info ? (
        <p className="hint">{info === null ? '暂时无法取得服务状态，正在重试' : '正在读取服务状态'}</p>
      ) : (
        <>
          <div className="connections">
            <div>
              <small>桌面进程</small>
              <strong>{modes[info.mode] || info.mode}</strong>
            </div>
            <div>
              <small>已就绪 / 已启用</small>
              <strong>
                {info.ready} / {info.enabled}
              </strong>
            </div>
            <div>
              <small>排队 / 发送中</small>
              <strong>
                {info.pending} / {info.working}
              </strong>
            </div>
            <div>
              <small>回执待核实</small>
              <strong>{info.unknown}</strong>
            </div>
          </div>
          <p className="detail">
            {label(info.detail)} · 当前状态持续 {duration(info.now - info.changedAt)} · 心跳
            {info.heartbeatAgeMs === null ? '未收到' : '距今 ' + duration(info.heartbeatAgeMs)}
            {info.oldestAgeMs !== null && ' · 最早的未完成任务已等待 ' + duration(info.oldestAgeMs)}
          </p>
          {info.botRecovery?.nextAt != null && (
            <p className="detail" role="status">
              机器人正在恢复 {info.botRecovery.contacts} 个会话，已保留 {info.botRecovery.queued} 条新消息。
              约 {Math.max(1, Math.ceil((info.botRecovery.nextAt - info.now) / 1000))} 秒后开始按顺序推送，无需重发。
            </p>
          )}
          <p className="detail">
            可回复 {info.writable} 个会话 · 最近收信{' '}
            {info.lastReceivedAt ? clock(info.lastReceivedAt / 1000) : '暂无'}
            {' · '}最近确认发送 {info.lastConfirmedAt ? clock(info.lastConfirmedAt / 1000) : '暂无'}
          </p>
          <small>
            本次启动后自动恢复过 {info.workerRestarts} 次桌面进程、{info.coreRestarts} 次本机服务。服务内存{' '}
            {info.serviceMemoryMB} MiB
            {info.workerMemoryMB != null && ' · 桌面进程内存 ' + info.workerMemoryMB + ' MiB'}
          </small>
        </>
      )}
    </section>
  );
}
function Inspector({ people }: { people: Person[] }) {
  const [action, setAction] = useState('get_status');
  const [uid, setUid] = useState('');
  const [mid, setMid] = useState('');
  const [output, setOutput] = useState('');
  const [busy, setBusy] = useState(false);
  const person = ['get_stranger_info', 'get_friend_msg_history'].includes(action);
  const message = action === 'get_msg';
  async function inspect() {
    setBusy(true);
    try {
      const params = person ? { user_id: Number(uid) } : message ? { message_id: Number(mid) } : {};
      const result = await post('inspect', { action, params });
      setOutput(JSON.stringify(result, null, 2));
    } catch (e) {
      setOutput(errorLabel(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <h2>OneBot 接口测试</h2>
      <p className="hint">
        只查询本机记录，测试不会发送消息。外部 OneBot 只能查询当前允许转发的联系人及已交给它的消息。
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void inspect();
        }}
      >
        <label>
          只读接口
          <select
            value={action}
            disabled={busy}
            onChange={(e) => {
              setAction(e.target.value);
              setOutput('');
            }}
          >
            {actions.map(([id, name]) => (
              <option key={id} value={id}>
                {name} · {id}
              </option>
            ))}
          </select>
        </label>
        {person && (
          <label>
            选择联系人
            <select
              required
              value={uid}
              onChange={(e) => {
                setUid(e.target.value);
                setOutput('');
              }}
            >
              <option value="">请选择</option>
              {people.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name} · #{p.id}
                </option>
              ))}
            </select>
          </label>
        )}
        {message && (
          <label>
            本地消息 ID
            <input
              type="number"
              min="1"
              step="1"
              required
              value={mid}
              onChange={(e) => {
                setMid(e.target.value);
                setOutput('');
              }}
            />
          </label>
        )}
        <div className="actions">
          <button disabled={busy}>运行查询</button>
        </div>
        {output && <pre aria-label="接口返回">{output}</pre>}
      </form>
    </section>
  );
}

export function Diagnostics({
  status: s,
  config,
  people,
  interval,
  revision,
  refresh,
}: {
  status: Status;
  config: Settings;
  people: Person[];
  interval: number;
  revision: number;
  refresh: () => void;
}) {
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const net = s.network;
  const forward = config.network.mode === 'forward';
  const http = config.network.mode === 'http';
  const host = '127.0.0.1:' + config.network.forwardPort;
  async function retry() {
    setBusy(true);
    try {
      await post('reconnect', {});
      setFeedback('已发起连接，请查看通道状态。');
      refresh();
    } catch (e) {
      setFeedback(errorLabel(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <section>
        <div className="section-head">
          <h2>OneBot v11</h2>
          <span className="status">
            {http ? 'HTTP 上报' : forward ? '正向监听' : '反向连接'} · {label(net.state)}
          </span>
        </div>
        <div className="connections">
          {(
            [
              ['客户端', s.online],
              ['事件通道', net.events],
              http ? ['上报签名', config.network.hasReportSecret] : ['动作通道', net.api],
              ['转发开关', s.enabled],
            ] as [string, boolean][]
          ).map(([name, ok]) => (
            <div key={name}>
              <small>{name}</small>
              <strong>
                <i className={ok ? 'dot on' : 'dot'} />
                {ok ? '已就绪' : '未就绪'}
              </strong>
            </div>
          ))}
        </div>
        {http ? (
          <div className="detail">
            <p>上报地址 {config.network.reportUrl}</p>
            <p>
              对端可返回 <code>{'{"reply":"收到"}'}</code>{' '}
              回复原消息，或返回空响应跳过回复。本模式不开启本机动作监听。
            </p>
          </div>
        ) : forward ? (
          <div className="detail">
            <p>
              通用 WebSocket <code>ws://{host}/ws</code>，分离通道使用 <code>/event</code> 和{' '}
              <code>/api</code>。
            </p>
            <p>
              HTTP 接口示例 <code>http://{host}/get_status</code>。客户端需携带{' '}
              <code>Authorization: Bearer &lt;令牌&gt;</code>。
            </p>
            <p>HTTP 请求无需动作通道，接收实时推送仍需事件通道。</p>
          </div>
        ) : (
          <p className="detail">
            {config.network.url ? '目标地址 ' + config.network.url : label('missing_endpoint')}
          </p>
        )}
        {net.detail && <p role="alert">{label(net.detail)}</p>}
        {!net.api && !net.events && (forward || http || config.network.url) && net.state !== 'listening' && (
          <div className="actions">
            <button type="button" disabled={busy || net.state === 'connecting'} onClick={retry}>
              立即重连
            </button>
            <small role="status">{feedback}</small>
          </div>
        )}
      </section>
      <ReliabilityPanel />
      <div className="diagnostic-grid">
        <Inspector people={people} />
        <Activity revision={revision} interval={interval} />
      </div>
    </>
  );
}
