import type { AgentStatus, ChatStatus, Rules } from '../../packages/shared/contracts';

export type ManagedChat = ChatStatus & { uid?: number };
export type Network = {
  mode: 'forward' | 'reverse' | 'http';
  url: string;
  forwardPort: number;
  hasToken: boolean;
  reportUrl: string;
  hasReportSecret: boolean;
};
export type Settings = { rules: Rules; network: Network };
export type Status = {
  version: string;
  agent: (Omit<AgentStatus, 'chats'> & { chats?: ManagedChat[] }) | null;
  accountMismatch: boolean;
  online: boolean;
  network: { state: string; detail: string; api: boolean; events: boolean };
  mode: string;
  counts: { received: number; sent: number; failed: number; unknown: number };
  enabled: boolean;
};
export type Row = {
  id: number;
  uid: number;
  name: string;
  text: string;
  time: number;
  flow: string;
  reply: string | null;
  state: string | null;
  reason: string | null;
  sent: number | null;
  origin: 'manual' | 'onebot' | 'test' | null;
  canReply: boolean;
  replyDeferred?: boolean;
};
export type Person = { id: number; name: string };
const labels: Record<string, string> = {
  ready: '已就绪',
  login_required: '等待官方登录',
  client_closed: '客户端已退出',
  profile_required: '等待配置',
  desktop_unavailable: '交互桌面不可用',
  degraded: '控件读取受限',
  offline: '未连接',
  connected: '已连接',
  connecting: '连接中',
  listening: '等待连接',
  error: '连接失败',
  filtered: '仅记录',
  later_outgoing: '已有后续发言',
  queued: '待推送',
  issued: '等待 AstrBot 回复',
  expired: '回复已超时',
  unconfirmed: '事件推送结果未知',
  handled: '已接收回复',
  relay_attempted: '已尝试转发',
  reported: '上报成功',
  missing_report_url: '请在设置中填写 HTTP 上报地址',
  report_response_too_large: '上报响应过大，请让服务仅返回简短的快速操作',
  report_http_error: '上报地址未返回成功状态，请核对服务和路径',
  pending: '排队中',
  working: '发送中',
  unknown: '待核实',
  failed: '失败',
  sent: '已发送',
  rate_limited: '达到频率限制',
  policy_changed: '规则已变更',
  conversation_mismatch: '会话不匹配',
  agent_timeout: 'Agent 超时',
  receipt_missing: '缺少发送回执',
  uia_open_unavailable: '打开目标会话时控件暂不可用',
  uia_editor_unavailable: '编辑框暂不可用，尚未调用发送按钮',
  uia_recheck_unavailable: '发送前复核时控件暂不可用',
  uia_invoke_unconfirmed: '发送按钮调用结果不明，正在核对',
  uia_receipt_unavailable: '读取发送结果时控件暂不可用',
  target_changed_before_invoke: '发送前目标控件发生变化，已停止本次操作',
  editor_readonly: '暂时无法编辑输入框',
  editor_not_writable: '编辑框不支持写入',
  send_unavailable: '发送按钮暂不可用',
  receipt_anchor_missing: '找不到上次发送的位置',
  login_window: '客户端显示登录窗口',
  profile_missing: '还没有绑定会话，请前往会话管理',
  visible_receive_only: '可见会话收信已就绪',
  visible_chat_ready: '指定会话收发已就绪',
  visible_waiting_for_conversation: '正在等待指定会话来信',
  visible_switching_conversation: '正在切换到指定会话',
  visible_switch_retry: '切回尚未成功，稍后重试，其他会话继续收发',
  visible_minimized_reading: '窗口已最小化，当前会话可读取。展开窗口后继续切换和回复',
  visible_binding_in_progress: '正在核对会话，确认或取消后继续回复',
  test_in_progress: '已有一轮测试在进行，请等待完成或停止测试',
  test_not_found: '找不到该轮测试',
  test_background_required: '多联系人测试需要为每位联系人开启后台切回',
  test_reply_required: '请在会话管理中开启「允许回复」',
  test_blocked_by_receipt: '所选会话有尚未确认的发送，请先在消息日志核对',
  test_cancelled: '测试已停止',
  test_expired: '测试时间已到',
  test_ignored: '测试码已失效、重复或来自其他联系人',
  invalid_test_request: '请为不同联系人各选择一次测试',
  visible_editor_not_focused: '聊天编辑框尚未取得焦点，请将抖音聊天切到前台',
  visible_keyboard_busy: '请松开组合键，服务会自动重试',
  visible_keyboard_write_incomplete: '文字没有完整写入，请核对输入框',
  visible_action_unavailable: '聊天控件暂时不可用，请保持窗口展开',
  composer_pane_unconfirmed: '无法确认当前会话的编辑区，请关闭聊天面板上的弹窗',
  agent_storage_or_profile_error: '暂时无法打开本地数据或会话设置，正在重试',
  no_recorded_invoke: '尚未调用发送按钮，正在等待重新处理',
  open_chat_unconfirmed: '请在抖音聊天里打开一个可识别的单人私聊',
  visible_anchor_required: '请让一条你发出的、内容唯一的文字消息出现在聊天窗口中',
  visible_history_layout_unconfirmed: '最近消息的控件结构无法识别，此会话已暂停收发。请打开对应私聊，滚动到最新的文字消息。',
  visible_history_too_short: '至少需要两条连续可见的文字消息，请展开窗口并滚到最新消息',
  visible_history_gap: '找不到上次记录的位置，请展开会话，向上滚动到上次收信处再逐段向下滚动',
  visible_history_ambiguous: '有重复的文字片段，请展开窗口，显示更多不同的上下文',
  sidebar_unconfirmed: '看不到会话列表。请确认已登录，展开抖音聊天并切到消息页。',
  target_row_missing: '左侧列表里没有这位联系人。请找到并打开该私聊，或把它置顶。',
  target_row_ambiguous: '列表里有同名会话，已暂停操作。请为联系人设置不同的备注，并核对绑定名称。',
  test_route_missing: '未找到对应的会话绑定，请在会话管理中核对。',
  target_row_ambiguous_or_missing: '侧栏中未找到唯一的指定会话，请将其滚动到可见位置',
  target_row_unconfirmed: '会话行没有完整显示，请展开侧栏，确保昵称、时间和预览可见。',
  target_row_changed: '会话列表正在变化，正在重新确认',
  visible_window_minimized: '请展开抖音聊天窗口以继续收信',
  restore_failed: '无法自动展开窗口，请手动还原抖音聊天',
  incomplete_tree: '聊天界面尚未读取完整，正在重试',
  client_absent: '未检测到客户端窗口',
  agent_offline: '请先启动 Windows Agent',
  agent_not_ready: '会话还没有就绪，请检查抖音聊天窗口',
  account_mismatch: '当前账号与本地记录不一致，请检查登录账号和数据目录',
  managed_profile: '此环境使用专用控件配置，请通过配置文件管理',
  invalid_visible_chat: '会话配置无效，请检查 visible-chat.json',
  visible_chat_limit: '最多可管理 24 个会话',
  duplicate_chat_title: '已有相同名称的会话，无法可靠区分',
  duplicate_contact: '这个抖音号已经绑定',
  chat_settings_changed: '会话设置已经变化，请刷新后再试',
  visible_preview_expired: '读取结果已过期，请重新读取',
  recovery_pending: '此会话还有待处理的消息或发送任务，暂时无法重新定位',
  recovery_unnecessary: '已重新找到原来的消息位置，无需跳过记录',
  visible_latest_unconfirmed: '当前文字与侧栏预览不一致，请打开目标会话并滚到最后一条文字',
  visible_configuration_failed: '无法写入会话设置，请检查数据目录的写入权限',
  configuration_busy: '正在保存另一项设置，请稍后再试',
  contact_not_found: '找不到此联系人',
  conversation_changed: '聊天窗口或消息已变化，请重新读取',
  window_changed: '聊天窗口已变动，请重新读取',
  unverified_client: '无法验证官方客户端的身份',
  ambiguous_window: '检测到多个聊天窗口，请保留一个主窗口',
  visible_version_unsupported: '此客户端版本尚未验证，请检查版本和配置',
  visible_all_paused: '所有会话均已暂停',
  visible_open_to_bind: '请打开此私聊完成首次定位',
  visible_open_to_resume: '等待你打开此私聊',
  visible_paused: '已暂停',
  visible_partial: '部分会话需要检查，请查看会话管理',
  visible_multi_ready: '多个会话已就绪',
  visible_history_unavailable: '暂时无法读取消息，请保持窗口展开',
  visible_history_changed: '正在核对会话和最新消息，核对完成后再回复',
  visible_source_ambiguous: '多个会话的最近消息相同，暂时无法确认发信人。请展开聊天窗口，让更多历史文字和左侧会话可见。',
  visible_chat_receive_only: '本会话仅收信',
  visible_reply_requires_single_line: '当前客户端仅支持单行文字回复',
  visible_editor_unavailable: '无法定位聊天输入框',
  visible_uia_pane_missing: '聊天控件正在重新加载，等待恢复',
  visible_draft_unconfirmed: '正在核对已输入的文字，为避免重复不会再次输入',
  visible_send_unavailable: '未找到可用的发送按钮',
  desktop_inactive: '请解锁 Windows 并保持交互桌面可用',
  draft_changed: '输入框内容已变动，已停止操作',
  existing_draft: '输入框里有未发送的草稿，已保留原文',
  ambiguous_receipt: '存在多个相同的发送结果，请人工核对',
  duplicate_receipt: '同一个出站回执已用于另一条任务，等待核对',
  client_rejected: '客户端提示发送失败',
  unbound_source: '原消息与当前会话不匹配',
  core_restarted: '发送时服务重启，等待核实结果',
  chat_permission_changed: '会话权限已修改',
  chat_not_writable: '请在会话管理中检查是否允许回复',
  reply_disabled_or_filtered: '联系人被当前名单规则限制',
  reply_source_mismatch: '联系人与原消息不匹配',
  reply_already_reserved: '此消息已安排回复，未重复发送',
  reply_in_progress: '这条消息已交给自动回复或正在核实',
  ipc_disconnected: 'Agent 连接已中断，请检查消息日志',
  ipc_outcome_unknown: '未收到明确结果，已暂停重发',
  invalid_settings: '输入格式有误，请检查后重试',
  missing_endpoint: '请先在设置中填写 AstrBot 地址',
  already_connected: '通道已连接，无需重连',
  authentication_failed: '认证失败，请核对两端的 Access Token',
  endpoint_not_found: '接口不存在，请核对 WebSocket 地址中的路径',
  connection_refused: '服务拒绝连接，请检查地址、端口和服务状态',
  dns_failed: '域名解析失败，请检查域名和网络',
  certificate_failed: '证书校验失败，请检查域名和证书有效期',
  connection_timeout: '连接超时，请检查对端和网络',
  connection_failed: '连接失败，请检查服务地址和网络',
  listen_failed: '监听失败，请检查本机端口是否已占用',
  request_failed: '请求未完成，请刷新后检查结果',
  starting: '正在启动',
};
export const label = (s: string) => (Object.hasOwn(labels, s) ? labels[s] : s);
export const clock = (t: number) =>
  new Date(t * 1000).toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
export async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const r = await fetch('/api/' + path, { cache: 'no-store', signal });
  if (!r.ok) throw Error();
  return r.json();
}

export async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch('/api/' + path, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-DSL-Local': '1' },
    body: JSON.stringify(body),
  });
  const result = await r.json();
  if (!r.ok) throw new Error(result.error || 'request_failed');
  return result;
}
export const errorLabel = (e: unknown) =>
  label(e instanceof Error && Object.hasOwn(labels, e.message) ? e.message : 'request_failed');
