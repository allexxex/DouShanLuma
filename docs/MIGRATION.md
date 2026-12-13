# 在新 Codex 中继续开发 · 0.4.12

0.4.12 包含三个同版本号的测试构建，迁移时请核对 [HANDOFF.md](../HANDOFF.md) 中的 SHA-256 和迁移清单。不同构建的自检包、联调程序和测试报告不能混用。正式数据、真实授权、自启路径和本机快捷方式不随迁移包分发。

在 Windows 上可先编译 `tests/windows-e2e/visible-driver/DouShanLuma.VisibleTests.csproj`，再用生成的 `DouShanLuma.VisibleTests.exe --routing-edge` 与 `DouShanLuma.VisibleTests.exe --routing-msaa` 跑切换专项。两者各包含 12 组，后者经过 Windows 辅助功能接口读取模拟会话。

## 托盘退出与重启

迁移包解压后在 DouShanLuma 根目录运行 `node scripts/exit-probes.mjs artifacts/tests migration-validation.json`。仅可见会话专项包用 `node scripts/exit-probes.mjs artifacts/tests/visible-only visible-validation.json`。校验会读取同一运行包的退出进程、操作回执和重启记录。有模型验收的版本还会验证三次服务正常退出以及两次重启前的 WebSocket 写入状态。

## 连续切换与回执

在 `Test-Preview.ps1` 上加 `-ExtendedSwitches`，可在两组短测之外再验证三组六人收发。前两组分别测试正文延迟和无人操作的情况，每组 12 轮，中途各重启一次。第三组检查标题延迟，共 4 轮并重启一次。0.4.12 会核对每次切换后前五帧的跳过次数。普通测试不要求这个参数。扩展结果与三份报告一同归档，详见[运行条件和测试方法](ENDURANCE.md)。

若已解压包含这些报告的迁移包，无需打开聊天窗口就能复核。可见会话专项包用以下两行。完整包把目录替换为 `artifacts/tests`，文件名改为 `migration-validation.json`。

```powershell
node scripts/switch-probes.mjs artifacts/tests/visible-only visible-validation.json
node tests/windows-e2e/verify-switch-probes.mjs artifacts/tests/visible-only
```

## 复核跨版本升级

开发包包含 `scripts/check-delivery.mjs` 时，可以执行 `node --test tests/windows-e2e/check-delivery.test.mjs`。使用本机正式服务前，参照[只读核对说明](WINDOWS-SERVER.md#只读核对收发和重启)核对所在端口、运行版本和可回复人数。带有 `current-packaged-receipts.json` 的验收清单同时记录核对工具的 SHA-256 和独立测试数量。

[0.4.10 升级演练](evidence/20261213-upgrades-v0410.json)覆盖了 0.4.5、0.4.6、0.4.7、0.4.8 和 0.4.9。每组使用对应旧版程序生成三人模拟私聊记录，首次确认后改用新版继续。每组核对了五次重启前后的结果。未复制正式账号数据库。

[上一版跨版本演练](evidence/20261213-upgrades-v049.json) 分别从 0.4.5、0.4.7 和 0.4.8 已验证的 Windows 包启动，在第一个回执后切到 0.4.9。测试只用临时生成的模拟历史，不复制本机配置、数据库或真人消息。

需要自己复现时，先从旧迁移包构建匹配的 `tests/windows-e2e/visible-driver`，把其 Release 输出目录设为 `DSL_OLD_DRIVER`。解压两个版本的运行包，分别把含 `build-info.json` 的目录设为 `DSL_OLD_PACKAGE` 和 `DSL_PACKAGE`。在新版目录完成可见会话专项验证，再执行下列命令。

```powershell
node tests/windows-e2e/desktop-server.mjs --reentry --upgrade-from
```

对接 AstrBot 还要核对 [WebSocket 断线恢复](ENDURANCE.md)。同一人的上一条回复动作丢失结果后，后续三条须保持次序。另两人可在此期间继续收到回复。带模型的验收报告包含 `current-packaged-bot-recovery.json`。

## 联调端口随源码迁移

若 `MIGRATION-MANIFEST.json` 中有 `portLabSha256`，解压 `artifacts/DouShanLuma-PortLab-win-x64-v0.4.12.zip` 后运行 `DouShanLuma.Lab.exe`。用 [本机收发联调](PORT-LAB.md) 验证相同内容、多人同时发信、后台切回、重启和本机 HTTP 回执。这是独立的模拟程序，不需要使用或关闭真实托盘。

验证现有包请执行 `& .\scripts\Verify-PortLab.ps1`。重新生成时，在同一版本的自检包和浏览器验证已通过后执行 `& .\scripts\Build-PortLab.ps1`。保留原包时用 `-Suffix` 区分实验版。对正式联调包解压出的新目录运行以下验收，前两行中的路径应为该目录。编制迁移包时 `-WithPortLab` 包含自检包，校验联调组件、浏览器测试记录及其与服务版本的一致性。

```powershell
node tests/windows-e2e/port-lab.mjs .\DouShanLuma-PortLab artifacts/tests/port-lab-verified
node tests/windows-e2e/port-lab.mjs .\DouShanLuma-PortLab artifacts/tests/port-lab-verified --burst
& .\scripts\Verify-PortLab.ps1
& .\tests\windows-e2e\Verify-PortLab.Tests.ps1
```

## 运行包内置三人自检

当前版本的 Windows ZIP 自带 `DouShanLuma.Check.exe`。无需另外安装开发工具或自检程序。打开模拟自检时无需退出正在运行的托盘。要升级正式服务时，请先从同一个本地服务的托盘菜单正常退出，再启动新版本。

## 先验收，再更新本地预览包

如果需要保留旧包直到验证结束，可在 `Build-Windows.ps1` 和 `Test-Preview.ps1` 使用同一个 `-Candidate` 名称。加 `-VisibleOnly` 可以在已有双人测试窗口时单独验证可见会话。若还要独立 ZIP，可以将相同名称传给 `Build-SwitchCheck.ps1` 和 `Verify-SwitchCheck.ps1`，将浏览器测试结果放入该候选目录下的 `tests/switch-check-verified`。

`Publish-WindowsPreview.ps1 -Candidate <名称>` 验证运行目录、ZIP 和验收文件。用 `-VisibleOnly` 选择对应的专项范围，`-WithSelfCheck` 同时放入单独的自检 ZIP。`-CheckOnly` 仅核验。发布时会在候选子目录保留被替换的旧文件。发布只更新当前工程的本地交付物，不安装或重启正式用户的服务。

## 独立自检程序

带自检的迁移包在 `MIGRATION-MANIFEST.json` 中列出 `selfCheckSha256`。打开 `artifacts` 中的自检 ZIP 并完整解压。按[自检说明](SELF-CHECK.md) 即可验证三人交替收发。开发者执行 `Pack-Migration.ps1` 时可用 `-WithSelfCheck` 一并放入自检程序及对应的浏览器报告。

## 可见会话开发快照

文件名以 `-visible.zip` 结尾的迁移包已包含源码、相同的 Windows 运行包和可见会话专项验证。解压后打开 `DouShanLuma` 目录。专项报告位于 `artifacts/tests/visible-only`。该包供长测期间继续开发，未宣称双人原生长测或长期无人值守已完成。重建时使用 `./scripts/Pack-Migration.ps1 -Label (Get-Date -Format yyyyMMdd) -Edition v0.4.10-visible -VisibleSnapshot`。

## 选择入口

| 目标 | 操作 |
| --- | --- |
| 直接运行 | 解压 `artifacts/DouShanLuma-win-x64-preview.zip`，运行其中的 `DouShanLuma.Agent.exe`。 |
| 继续开发 | 解压带有 `development-migration` 的 ZIP，打开包含 `HANDOFF.md` 和 `package.json` 的 `DouShanLuma` 目录。 |
| 沿用本机历史 | 保留原 Windows 用户的 `%LOCALAPPDATA%\DouShanLuma` 或原 `DSL_HOME`。仅更换源码目录无需移动它。 |

迁移包为源码快照，原目录没有 Git 历史。无需沿用旧的盘符或目录名。根目录的 `MIGRATION-MANIFEST.json` 列出每个文件的大小与 SHA-256，外层压缩包旁另有校验文件。先核验 ZIP，再开始修改源码。

本次带有完整长测的迁移包另含离线验收页 `artifacts/tests/endurance-validation.html`，双击即可查看各组运行时间、回复数、异常恢复和本机采样。原始 7 份长测报告及对应的 `endurance-validation.json` 在同一目录。三人空白首页恢复回归另见 `current-packaged-reentry.json`。没有长测标签的开发快照不包含离线验收页。

## 第一次打开

1. 阅读根目录交接和 [本轮验收](TEST-REPORT.md)。此前的单人真机测试已经回复并确认。旧码不可重放，当前版的多人和重启结果请按模拟、真人只读观察分别核对。
2. 按 [安装说明](INSTALL.md) 恢复开发依赖。建议先跑 `pnpm test`、`pnpm build` 以及可见会话测试。单独运行 `pnpm start` 只启动 Core，正常使用时由 Windows 托盘启动配套 Core。
3. 在有桌面的 Windows 上用独立 `DslFixture` 做自动化回归。如果只想验证附带的运行包，安装锁定的开发依赖后运行 `.\scripts\Test-Preview.ps1`。此脚本使用隔离目录，不读取日常聊天窗口。
4. 重新构建后使用下面的步骤生成新迁移包。日期和版次组成文件名，另一次构建请使用新的版次，保留此前已验收的归档。

```powershell
.\scripts\Build-Windows.ps1
.\scripts\Test-Preview.ps1
.\scripts\Pack-Migration.ps1 -Label (Get-Date -Format yyyyMMdd) -Edition v0.4.10
```

需要本地模型回归时，按 [验收报告](TEST-REPORT.md) 设置环境变量并用 `-WithAstrBot` 运行验证脚本。每次验证更新 `artifacts/tests/migration-validation.json` 和相应报告。打包前检查版本、运行包和报告散列。打包后解压外层 ZIP，逐文件核对清单。请先打包再另跑会覆盖同名报告的浏览器测试。

若已按 [长测说明](ENDURANCE.md) 跑完四组隔离测试和本机观察，给打包命令增加 `-EnduranceTag sample`，其中 `sample` 改为实际使用的报告前缀。脚本在校验后附带五份原始报告和 `artifacts/tests/endurance-validation.json`。可选的六人 MSAA 长测使用 `-WithMsaa`，双人 UIA 长测使用 `-WithNative`。如果清单中的 `modelEndurance` 为真，给复核命令加 `-WithModel`。这会同时复核[本机模型的连续收发](ENDURANCE.md)及对应 Windows 程序的散列值。复测时使用 `-NativeTag sample-uia` 指定实际双人报告前缀。在包含长测结果的迁移目录内可用 PowerShell 7.4 或更新版本独立核对。

```powershell
$manifest = Get-Content MIGRATION-MANIFEST.json -Raw | ConvertFrom-Json
$options = @{
    Tag = $manifest.enduranceTag
    WithLocalHealth = $true
    WithNative = [bool]$manifest.nativeEndurance
    WithMsaa = [bool]$manifest.msaaEndurance
}
if ($manifest.nativeTag) { $options.NativeTag = $manifest.nativeTag }
.\scripts\Verify-Endurance.ps1 @options
```

## 开发地图

| 路径 | 负责内容 |
| --- | --- |
| `apps/windows-agent/Program.cs`、`ServiceChild.cs`、`Worker.cs`、`PipeHost.cs` | 托盘、进度监护、子进程恢复、单线程窗口操作、管道认证和 ACK |
| `VisibleDesktop.cs`、`VisibleChatHub.cs`、`VisibleVisits.cs`、`VisibleChatSettings.cs` | 官方签名和窗口版本、来信提示持久化、会话轮询、空闲复查、绑定凭证、权限和配置升级 |
| `VisibleChatDriver.cs`、`VisibleChatLayout.cs`、`TargetRow.cs` | 气泡方向、连续文字、侧栏、历史续读、重新定位和真实回执 |
| `VisibleComposer.cs`、`UnicodeInput.cs`、`Ledger.cs` | 空草稿检查、输入与读回、发送前落盘、检查点和未确认入站 |
| `ChatDriver.cs` | 具有独立稳定选择器的完整驱动，同时服务专用测试窗口 |
| `packages/core`、`packages/shared` | 本地数字映射、会话权限、手动与自动回复队列、数据协议 |
| `packages/onebot-v11` | 正反向 WebSocket、HTTP Action、主动上报、快速回复与外部查询边界 |
| `apps/server`、`apps/webui` | 只监听回环地址的本地 API、会话管理、日志、诊断和设置 |
| `packages/client-sdk`、`apps/mcp` | 绑定回环地址的 SDK、变化订阅和只读 MCP 工具，见 [开发接口](DEVELOPER-API.md) |
| `tools/uia-inspector`、`tests/windows-e2e` | 只读探针、合成控件、WinForms 桌面、浏览器及独立 AstrBot 回归 |

## 迁移私有数据

开发归档不含实际 `visible-chat.json`、`profile.json`、`connection.json`、`client-location.json`、`ipc.key`、消息数据库、登录态、开发依赖缓存、Python 环境或模型权重。交接文档包含受控测试的昵称和标记，验证报告仅保存计数、状态与模拟测试样例。

换电脑且需要保留 ID 时，请先在原电脑退出托盘，另行私密备份整个运行数据目录，包括可能存在的 SQLite WAL。恢复到新机器后使用同一官方账号和相同别名，检查官方客户端版本、登录状态、窗口和会话映射。不要同时让两台电脑自动回复同一账号。仅复制源码不会带走旧的消息编号。全新数据目录首次绑定只建立起点。

当前可见会话模式支持一个账号和最多 24 个不同标题。旧单对象配置兼容读取，首次保存升级为 v2。`profile.json` 优先于可见会话驱动。换账号请先停止原实例并使用独立数据目录。不要通过删除游标解决历史断档。

## 下一轮验证

- 本机 AstrBot 已在独立环境验证。用户 Ubuntu 上的 WSS、证书和模型仍需在本地设置里实际连接。令牌由使用者在本机填写，不能写进源码或交接消息。
- 需要新的真机联调时，先重新核对授权联系人、测试文字和允许的回复。验证旧记录不重放，再测试其他会话打开时收到全新来信、切回与唯一回复。普通回归不使用 `approved-reply.mjs`。
- 继续研究官方可持久身份、多联系人真实并发、列表外的来信和失败回执。不要将运行时控件 ID 当作官方消息键。现有证据见 [客户端研究](CLIENT-RESEARCH.md)。
