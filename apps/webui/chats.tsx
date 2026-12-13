import { useEffect, useRef, useState } from 'react';
import type { ChatCommand, ChatReply } from '../../packages/shared/contracts';
import { errorLabel, label, post, type ManagedChat, type Status } from './ui';

type Preview = { proof: string; title: string; count: number; revision: string; recovery?: string };
const configure = (command: ChatCommand) => post<ChatReply>('chats', command);
const cancel = (proof: string) => configure({ operation: 'cancel', proof }).catch(() => {});

export function Chats({ status, refresh }: { status: Status; refresh: () => void }) {
  const agent = status.agent;
  const list = agent?.chats;
  const owner = agent?.account?.startsWith('visible:') ? agent.account.slice(8) : '';
  const [account, setAccount] = useState('my-bot');
  const [contact, setContact] = useState('');
  const [follow, setFollow] = useState(true);
  const [allow, setAllow] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const proof = useRef('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (proof.current) void cancel(proof.current);
    };
  }, []);
  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(() => {
      proof.current = '';
      setPreview(undefined);
      setError(label('visible_preview_expired'));
    }, 120000);
    return () => clearTimeout(timer);
  }, [preview]);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(errorLabel(err));
    } finally {
      setBusy(false);
      refresh();
    }
  }
  function clear() {
    if (proof.current) void cancel(proof.current);
    proof.current = '';
    setPreview(undefined);
    setError('');
    setAllow(false);
    setFollow(true);
    setContact('');
  }
  function detect(recovery?: string) {
    void run(async () => {
      if (!agent?.revision) throw Error('agent_offline');
      const result = await configure(
        recovery
          ? { operation: 'recover', revision: agent.revision, contact: recovery }
          : { operation: 'detect' },
      );
      if (!result.proof || !result.title || !result.count || !agent?.revision) throw Error('request_failed');
      if (!mounted.current) {
        await cancel(result.proof);
        return;
      }
      proof.current = result.proof;
      setPreview({
        proof: result.proof,
        title: result.title,
        count: result.count,
        revision: agent.revision,
        recovery,
      });
      if (recovery) window.scrollTo(0, 0);
    });
  }
  function bind() {
    if (!preview) return;
    void run(async () => {
      try {
        if (preview.recovery) {
          if (preview.recovery !== contact.trim()) throw Error('conversation_mismatch');
          await configure({
            operation: 'rebase',
            revision: preview.revision,
            proof: preview.proof,
            contact: contact.trim(),
          });
        } else
          await configure({
            operation: 'add',
            revision: preview.revision,
            proof: preview.proof,
            contact: contact.trim(),
            account: owner || account.trim(),
            followBackground: follow,
            allowReplies: allow,
          });
        proof.current = '';
        setNotice((preview.recovery ? '已重新定位 ' : '已绑定 ') + preview.title + '，从当前位置开始收信。');
      } finally {
        clear();
      }
    });
  }
  function toggle(chat: ManagedChat, field: 'enabled' | 'followBackground' | 'allowReplies') {
    if (!agent?.revision || preview) return;
    const revision = agent.revision;
    void run(async () => {
      await configure({
        operation: 'update',
        revision,
        contact: chat.contact,
        enabled: chat.enabled,
        followBackground: chat.followBackground,
        allowReplies: chat.allowReplies,
        [field]: !chat[field],
      });
      setNotice('已保存 ' + chat.title + ' 的会话设置。');
    });
  }
  const warning = !agent
    ? 'agent_offline'
    : status.accountMismatch
      ? 'account_mismatch'
      : !list
        ? 'managed_profile'
        : !agent.revision
          ? agent.detail
          : agent.state === 'client_closed' ||
              agent.state === 'desktop_unavailable' ||
              agent.state === 'login_required' ||
              [
                'visible_window_minimized',
                'visible_minimized_reading',
                'visible_version_unsupported',
                'unverified_client',
              ].includes(agent.detail)
            ? agent.detail
            : '';
  return (
    <>
      <section className="setup">
        <div className="section-head">
          <h2>绑定私聊</h2>
          {list && <span className="subtle">{list.length} / 24 个会话</span>}
        </div>
        {warning && <p role="alert">{label(warning)}</p>}
        {list && !preview && (
          <>
            <p className="hint">
              在抖音聊天中打开目标私聊，滚到最下方。窗口里需有至少两条连续文字，其中有一条你发出的独特消息。
            </p>
            <div className="actions">
              <button
                type="button"
                disabled={busy || !!warning || list.length >= 24}
                onClick={() => detect()}
              >
                {busy ? '正在处理…' : '读取当前会话'}
              </button>
              <small>只读取当前窗口。绑定时不会转发或回复历史消息。</small>
            </div>
          </>
        )}
        {preview && (
          <form
            className="preview"
            onSubmit={(e) => {
              e.preventDefault();
              if (!preview.recovery) bind();
            }}
          >
            <h3>{preview.title}</h3>
            {preview.recovery && (
              <p role="alert">
                重新定位会跳过从上次记录到当前最新消息之间尚未读取的内容。已有记录不会删除。请确认已滚到最后一条，并重新输入对方抖音号。
              </p>
            )}
            <p className="hint">
              读到 {preview.count}{' '}
              条可见文字。请核对联系人资料中的抖音号，并在两分钟内完成确认。期间请保持此会话打开。
            </p>
            <div className="columns">
              <label>
                对方抖音号
                <input
                  required
                  autoFocus
                  autoComplete="off"
                  maxLength={220}
                  value={contact}
                  onChange={(e) => setContact(e.target.value)}
                  placeholder="按联系人名片填写"
                />
              </label>
              {!preview.recovery && (
                <label>
                  本机账号别名
                  <input
                    required
                    readOnly={!!owner}
                    maxLength={220}
                    value={owner || account}
                    onChange={(e) => setAccount(e.target.value)}
                  />
                </label>
              )}
            </div>
            {!preview.recovery && (
              <div className="options">
                <label className="check">
                  <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
                  后台来信时自动切回
                </label>
                <label className="check">
                  <input type="checkbox" checked={allow} onChange={(e) => setAllow(e.target.checked)} />
                  允许回复
                </label>
              </div>
            )}
            {allow && status.enabled && (
              <p role="alert">已开启 OneBot 转发，新来信可能立即收到自动回复。请确认对方身份。</p>
            )}
            <div className="actions">
              <button
                type={preview.recovery ? 'button' : 'submit'}
                onClick={preview.recovery ? bind : undefined}
                disabled={
                  busy ||
                  !!warning ||
                  !contact.trim() ||
                  !(owner || account.trim()) ||
                  (!!preview.recovery && contact.trim() !== preview.recovery)
                }
              >
                {preview.recovery ? '确认跳过并重新定位' : '确认绑定'}
              </button>
              <button className="secondary" type="button" disabled={busy} onClick={clear}>
                取消
              </button>
            </div>
          </form>
        )}
        {notice && (
          <p role="status" className="notice">
            {notice}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
      {!!list?.length && (
        <section>
          <div className="section-head">
            <h2>已绑定会话</h2>
            {owner && <small>账号别名 {owner}</small>}
          </div>
          <p className="hint">
            保持客户端展开，并让目标联系人出现在左侧列表。关闭回复后仍可收信。暂停会话会取消尚未开始的回复。
          </p>
          <label className="check">
            <input
              type="checkbox"
              checked={!!agent?.restoreMinimized}
              disabled={busy || !!preview || !agent?.revision || status.accountMismatch}
              onChange={(e) => {
                const restoreMinimized = e.target.checked;
                const revision = agent?.revision;
                if (revision)
                  void run(async () => {
                    await configure({ operation: 'options', revision, restoreMinimized });
                    setNotice(restoreMinimized ? '已允许自动展开窗口。' : '已关闭自动展开窗口。');
                  });
              }}
            />
            收信时自动展开最小化的抖音聊天窗口
          </label>
          {agent?.auditBackground !== undefined && (
            <>
              <label className="check">
                <input
                  type="checkbox"
                  checked={agent.auditBackground}
                  disabled={busy || !!preview || !agent.revision || status.accountMismatch}
                  onChange={(e) => {
                    const auditBackground = e.target.checked,
                      revision = agent.revision;
                    if (revision)
                      void run(async () => {
                        await configure({
                          operation: 'options',
                          revision,
                          restoreMinimized: !!agent.restoreMinimized,
                          auditBackground,
                        });
                        setNotice(
                          auditBackground ? '已开启空闲复查。' : '已关闭空闲复查，仍按新消息提示切回。',
                        );
                      });
                  }}
                />
                桌面空闲时复查后台会话
              </label>
              <p className="hint">
                至少两人开启后台切回、桌面空闲 1 分钟后，轮流核对超过 90
                秒没查看的私聊。可补收预览和角标均无变化的同文消息。复查会切换当前会话。
              </p>
            </>
          )}
          {list.map((chat) => (
            <article className="session" key={chat.conversation} aria-label={chat.title}>
              <div>
                <h3>
                  <i
                    className={
                      'dot' +
                      (chat.enabled &&
                      chat.bound &&
                      [
                        'visible_chat_ready',
                        'visible_receive_only',
                        'visible_waiting_for_conversation',
                        'visible_switching_conversation',
                      ].includes(chat.detail)
                        ? ' on'
                        : '')
                    }
                  />
                  {chat.title}
                  {chat.uid && <span className="tag">ID {chat.uid}</span>}
                </h3>
                <small>抖音号 {chat.contact}</small>
                <p className="hint">{label(chat.detail)}</p>
                {chat.bound && ['visible_history_gap', 'visible_history_ambiguous'].includes(chat.detail) && (
                  <button
                    type="button"
                    className="reply"
                    disabled={!!preview || busy || !!warning}
                    onClick={() => detect(chat.contact)}
                  >
                    核对当前位置
                  </button>
                )}
              </div>
              <div className="options">
                {(
                  [
                    ['enabled', '启用收信'],
                    ['followBackground', '后台切回'],
                    ['allowReplies', '允许回复'],
                  ] as const
                ).map(([key, caption]) => (
                  <label className="check" key={key}>
                    <input
                      type="checkbox"
                      checked={chat[key]}
                      disabled={
                        busy ||
                        !!preview ||
                        !agent?.revision ||
                        status.accountMismatch ||
                        (key !== 'enabled' && !chat.enabled)
                      }
                      onChange={() => toggle(chat, key)}
                    />
                    {caption}
                  </label>
                ))}
              </div>
            </article>
          ))}
          <p className="detail">
            开启「允许回复」后，可以在消息日志中手动回复。自动回复还需在设置中启用并连接
            OneBot。两种方式共用一次回复机会。
          </p>
        </section>
      )}
    </>
  );
}
