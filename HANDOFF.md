# DouShanLuma 0.4.13 开发交接

截至 2026 年 12 月 13 日，0.4.13 已在 Windows 上验证一位真实发信人的连续私信和接口回复。**下一步优先解决聊天窗口在后台时无法自动获得输入焦点的问题。** 真实多人交替和长期无人值守仍待验收。

## 运行条件与数据

这是在当前用户会话中运行的托盘程序，依赖已登录、已解锁且可交互的 Windows 桌面，不能作为无桌面的 Windows 系统服务使用。已验证的官方抖音聊天版本为 1.1.36.0。一个数据目录对应一个接收账号，每位私聊发信人单独绑定。后台切回要求目标行可见、名称可区分。默认不自动展开最小化窗口。

升级前先查队列，等发送结束并核实未确认的回执，再从托盘正常退出。离线备份整个 `%LOCALAPPDATA%\DouShanLuma` 或自定义的 `DSL_HOME`，保留账号别名、绑定、锚点、两份数据库和密钥。新版沿用原数据目录，勿重绑或重设收信位置。解压到新目录后运行 `DouShanLuma.Agent.exe --no-client-restart`，该参数保留对子进程的监护。不要同时启动两个正式实例。

正式服务的[收发测试](http://127.0.0.1:17631/test)会向真实联系人回复。仅对已授权联系人生成新码。日常自动回复还需连接 OneBot、允许对应会话回复并开启转发。离线演练可用[三人自检](docs/SELF-CHECK.md)或[联调程序](docs/PORT-LAB.md)，默认端口分别为 17632、17633。

## 本版证据与限制

| 范围 | 实际结果 |
| --- | --- |
| 官方客户端，单个发信人 | 沿用旧检查点，读到 3 条新来信，原 5 条无重复回复。通过 `POST /api/messages/{id}/reply` 在 13 毫秒内提交 3 个任务，约 40 秒后按序全部确认，每条发送尝试 1 次。首条曾等待焦点，人工把聊天窗口切回前台后原队列继续。 |
| 桌面与服务端回归 | 73 组桌面、91 项服务端测试通过。模拟窗口与 Windows MSAA 控件都验证了撤回提示、失焦暂停、恢复发送、重启不重复和新消息回复。 |
| 隔离收发 | 单会话 10 条均确认，2 次重启、6 次重复提交没有多发。三人联调 14 条输入，12 条确认，2 条按预期忽略，含 2 次重启。 |

`sent` 表示本机已确认出站，不能证明对方设备收到或已读。本轮真机未开启 AstrBot 日常转发，未做发送后重启或多个真实发信人交替测试。0.4.12 的整套长测与迁移验收不能计入 0.4.13。

本版只跳过与当前私聊标题、实时文字、控件层级及居中位置一致的撤回提示，不读取被撤回的内容。无头像续行不能跨提示继承发送者。消息编号由本地账本保存，官方持久消息 ID 未验证。**已入库的末条被撤回后立即重发同文时，可见历史可能与旧检查点相同，导致漏收。** 不要用强制重放或跳过归属校验处理歧义。

## 代码入口

| 位置 | 职责 |
| --- | --- |
| `apps/windows-agent/` | C# 托盘、桌面工作进程和命名管道。`VisibleChatHub.cs` 负责轮换与归属核对，`VisibleChatDriver.cs` 负责历史、输入与回执，`VisibleChatLayout.cs` 识别撤回和续行，`Ledger.cs` 保存游标和发送记录。 |
| `apps/server/`、`packages/core/` | Node 服务、控制台 API、消息存储、调度、限速与重启恢复。优先看 `engine.ts` 和 `store.ts`。 |
| `packages/onebot-v11/`、`packages/client-sdk/` | OneBot HTTP、WebSocket、快速回复及本机接口客户端。 |
| `apps/webui/`、`tests/windows-e2e/` | 控制台、模拟窗口和端到端验收。`visible-driver/VisibleReliabilityTests.cs` 包含切换与撤回连发回归。 |

## 在干净的源码目录复验

使用 Windows x64、PowerShell 7、.NET 10 x64 SDK、Node 24.14 以上的 24.x、pnpm 11.25.0 和 Edge。以下命令从项目根目录执行，桌面测试串行运行。新建候选目录，避免覆盖之前的发布证据。

```powershell
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
$driver = 'tests/windows-e2e/visible-driver/DouShanLuma.VisibleTests.csproj'
dotnet run --project $driver -c Release
dotnet run --project $driver -c Release --no-build -- --withdrawal-burst
dotnet run --project $driver -c Release --no-build -- --routing-edge
dotnet run --project $driver -c Release --no-build -- --routing-msaa
$candidate = 'verify0413-' + [guid]::NewGuid().ToString('N').Substring(0,8)
.\scripts\Build-Windows.ps1 -Candidate $candidate
.\scripts\Test-Preview.ps1 -Candidate $candidate -ExtendedSwitches
```

配套 AstrBot 和本地模型准备好后，再按[验收方法](docs/ENDURANCE.md)加入 `-WithAstrBot`。重新构建的包需单独核对摘要与测试报告。

## 下一轮验收

1. 从 `VisibleDesktop.RequestKeyboard`、`Desktop.RequestForeground`、`MsaaComposer` 和 `VisibleComposer` 排查 `visible_editor_not_focused`。分别复现窗口在后台、最小化和已有草稿。焦点不足时不能输入，恢复后重新核验目标、历史和编辑框，仅继续原任务。若已点击但回执为 `unknown`，只查回执，不重发。
2. 在两位已授权发信人之间交替发新码，核对各自的入站、任务、出站编号和尝试次数。队列清空后正常重启，检查旧记录不变，新码各回复一次。随后单独验证 AstrBot 转发及断线恢复。详见[收发接口](docs/WINDOWS-SERVER.md)。

## 发布候选

仓库为 [allexxex/DouShanLuma](https://github.com/allexxex/DouShanLuma)。是否已经发布以及最新文件以仓库 Releases 页面为准。下表为 `candidate0413a` 的原始 ZIP 摘要。源码交接包和重新构建的产物需另算摘要。`scripts/Pack-ReleaseAssets.ps1` 生成预览运行包、源码包、交接包与 SHA256SUMS.txt，构建和标签发布见 [GitHub 构建说明](docs/GITHUB-RELEASE.md)。归档排除真实配置、聊天数据库、密钥、日志和本机快捷方式。

| 文件 | SHA-256 |
| --- | --- |
| `DouShanLuma-win-x64-preview.zip` | `9aa8ca5b3b99217d56a2828d6d4b1f44cf10f06830a6de85291d228ff425486e` |
| `DouShanLuma-SelfCheck-win-x64-v0.4.13.zip` | `991a5a77124d927dd5fff4713c2b2cc9dede982a8f334f130243b46a0b7f4473` |
| `DouShanLuma-PortLab-win-x64-v0.4.13.zip` | `fc0895e50185033588221cc3fe1aee0496fc11cc1712193b47751130380e4c6a` |
