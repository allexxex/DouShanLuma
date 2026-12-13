# 本机收发联调

要自己输入内容、切换不同发信人，或接程序测试收发，用独立的 **DouShanLuma-PortLab-win-x64-v0.4.12.zip**。完整解压后双击 **DouShanLuma.Lab.exe**。浏览器通常会打开 [本机端口 17633](http://127.0.0.1:17633/)，若已被占用，以打开页面显示的实际端口为准。端口旁的按钮可以复制地址。

联调使用与 Windows 0.4.12 一致的服务端和桌面组件。实际发送目标是三个临时模拟会话，模拟窗口通过 Windows 辅助功能接口提供消息，输入和点击在窗口内模拟。程序不需要抖音登录，不连接外部机器人。请使用测试文本。退出时删除本次临时记录，连续 30 分钟没有操作后也会退出。

## 看到一次切回和回复

1. 在「模拟桌面」把当前会话切到 Bob。
2. 选择 Alice，保持「收到后自动回复」开启，输入一条消息并点「发送来信」。请在「消息记录」查看这条来信的状态。
3. 点「编号详情」可核对来信时的会话、回复给谁、来信编号、任务编号和出站编号。这里的「已确认」表示服务已在模拟窗口看到预期回复。
4. 点击「三人同发」。同一段文字会以三位不同发信人的身份分别送达。应看到三条新增的确认回复，各有独立编号。
5. 等全部核对完成后点「重启验证」。临时服务和模拟桌面重新启动，先前收到的消息和回执编号会再次核对，输入与点击次数应保持不变。再次发送一条，确认新消息继续处理。

也可以在「侧栏隐藏」中选择 Alice，然后点「三人同发」。Bob 和 Cara 应分别收到回复。把侧栏改回「全部可见」，Alice 的新来信随即恢复处理。等候期间无需再次发给 Alice。模拟器只允许隐藏一人。

每次联调最多送入 96 条来信。单条来信最多 240 个 UTF-16 代码单元，使用单行文字。每人最多有 4 条尚未被读到的消息，同一会话每分钟默认最多回复 6 次。限速时只需等待。消息过多或重复内容挤掉了可辨认的历史时，桌面会保护性暂停。可先导出编号记录，再开新实例。

## 接上自己的程序

在「接入示例」关闭自动回复，或手动关闭开关。此前已经进入的消息继续按送入时的规则处理。使用下方示例时，先在联调包目录启动命令，再从页面送入一条新消息。端口请按页面替换。

```powershell
.\engine\runtime\node.exe .\lab\example.mjs 17633
```

示例先核对联调实例，跳过之前的消息，等待一条新来信，沿用它的 `uid` 和 `id` 回复，然后查询对应任务。输出的 `sourceId` 是入站编号，`jobId` 是本次回复任务编号，`outgoingId` 是确认后的出站编号。首次请求不要手工填入历史编号。示例代码位于 [example.mjs](../tools/port-lab/example.mjs)。

接入已有程序时，使用联调页显示的根地址。所有请求建议带 `X-DSL-Local: 1`，POST 另加 `Content-Type: application/json`。测试端口返回 `X-DSL-Mode: isolated-lab`。读取状态后，也可带上 `X-DSL-Instance` 防止误用另一次联调的编号。

| 请求 | 用法 |
| --- | --- |
| `GET /api/inbox` | 首次只取得末尾游标。已读游标只在同一联调实例内有效。 |
| `GET /api/inbox?after=15&waitMs=15000` | 从编号 15 后开始长轮询。读完一页要保存其游标，`more` 为真时继续翻页。 |
| `POST /api/messages/{id}/reply` | 对可回复的新入站提交 `{"uid":1,"text":"收到了"}`。用实际发信人的编号替换 1。相同编号和内容重复提交会返回同一任务。 |
| `GET /api/outbox/{jobId}` | 如果只收到 202，回复还未确认。查询原任务，检查 `uid`、`sourceId`、`state` 和 `outgoingId`。回执不明时不要改内容另发。 |
| `GET /api/health`、`GET /api/reliability` | 查询服务和窗口状态。机器人转发保持关闭，示例和内置自动回复均使用 HTTP。 |
| `GET /api/test`、`POST /api/test`、`GET /api/test/{id}`、`POST /api/test/{id}/stop` | 使用同一套收发测试接口。可为选中的模拟发信人生成测试码，再用他们各自的身份送入。 |

联调页只允许访问收发相关接口。没有账号绑定、连接设置、凭据或机器人配置入口。内置自动回复是本机 HTTP 示例。测试 AstrBot 的生成质量需要单独运行集成验证。

## 已验证的范围

[0.4.10 联调检查](evidence/20261213-port-lab-v0410.json)用 16 种页面宽度验证手动发送、隐藏和恢复、重启保留记录、接入示例与重复提交。[同文连续发信](evidence/20261213-port-lab-burst-v0410.json)分 8 轮各 12 条，96 次点击和 96 条回复逐一对应，经历两次重启和正常的发送频率限制。

[0.4.9 发布包测试](evidence/20261213-port-lab-v049.json) 覆盖两次重启、双开、隐藏和恢复发信人、程序接入、重复提交、输入内容原样显示及 16 种页面宽度。[连续同文复测](evidence/20261213-port-lab-burst-v049.json) 覆盖默认频率限制、96 条来信与回执、重启后保持编号，以及拒绝超过容量的第 97 条来信。这些数字只来自本机模拟会话。

## 用脚本模拟来信

下方 PowerShell 只向已确认的联调实例提交一条 Alice 的模拟来信，并让联调页自动回复。改为 `auto=$false` 就可交给独立接入程序。提交超时时复用原 `requestId`，新消息应使用新编号。

```powershell
$base = 'http://127.0.0.1:17633'
$headers = @{ 'X-DSL-Local'='1' }
$s = Invoke-RestMethod "$base/lab/state" -Headers $headers -MaximumRedirection 0
if ($s.synthetic -ne $true -or $s.stage -ne 'ready' -or !$s.instance) { throw '未识别到就绪的联调实例' }
$headers['X-DSL-Instance'] = $s.instance
$body = @{ requestId=[Guid]::NewGuid().ToString()
           uids=@(1)
           text='后台收信测试'
           auto=$true } | ConvertTo-Json -Compress
Invoke-RestMethod "$base/lab/deliver" -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -MaximumRedirection 0
```

联调专用的 `/lab/` 接口不能用于真人。正式服务收发见 [Windows 服务端](WINDOWS-SERVER.md)。只想一键跑固定情景，可用 [三人自检](SELF-CHECK.md)。
