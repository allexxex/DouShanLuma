# Windows 安装、升级与构建

## 直接运行

1. 对照旁边的 `.sha256` 文件核验 `DouShanLuma-win-x64-preview.zip`。解压到独立目录，保留子目录和 DLL。只运行预览包无需安装 SDK、Node 或 Python。
2. 在官方 [抖音聊天](https://imdesktop.douyin.com/) Windows 客户端完成登录。当前指定会话驱动验证的版本为 1.1.36.0。登录用户的桌面需保持可交互。
3. 双击 `DouShanLuma.Agent.exe`。右下角托盘中双击图标，或直接打开 [本地控制台](http://127.0.0.1:17631/)。托盘会启动和监护随包的 Core。第一次使用时尚未绑定联系人，自动回复默认关闭。
4. 按 [配置会话](CONFIGURATION.md) 绑定目标私聊。允许回复后，在托盘菜单选择「收发测试」或打开 [测试页](http://127.0.0.1:17631/test)，按 [Windows 服务端说明](WINDOWS-SERVER.md) 测试单人和多人来信。无需连接 AstrBot。
5. 如需安装到当前用户的 Programs 目录并建立开始菜单快捷方式，先退出便携版，再在解压目录运行 `.\Install.ps1`。需要自启动时勾选托盘菜单「Windows 登录后启动」。关闭网页不会停止 Agent，退出托盘才能停止它和配套 Core。

托盘分别监护桌面工作进程和配套 Core。在任务管理器里看到两个 `DouShanLuma.Agent.exe` 属于正常现象。进程退出或持续约 45 秒没有处理进度，托盘只重新启动出问题的子进程。电脑唤醒后留出重新报告进度的时间。托盘退出时会关闭这两个子进程。

从 0.4.10 起，正常选择「退出」时，服务先停止调度新回复，为当前正在发送的任务和机器人结果写入留出最多 1.8 秒。请等托盘退出后再启动另一个版本。旧版升级前可先在「连接诊断」确认队列已空。重启后遇到待核实记录，请先核对聊天窗口，不要重新发送。

默认模式还可在官方客户端完全退出后尝试重新开启可信客户端。需要自行决定何时启动和关闭抖音聊天，可以在程序目录运行 `.\DouShanLuma.Agent.exe --no-client-restart`。该参数保留桌面工作进程和 Core 的监护。程序不会代替用户登录或解锁 Windows。长期运行前请先按 [收发与恢复验收](ENDURANCE.md) 检查。

## 升级与备份

一个数据目录只允许一个托盘实例。升级前从托盘退出旧版本，备份完整的 `%LOCALAPPDATA%\DouShanLuma` 或自定义的 `DSL_HOME`，然后从新目录启动程序。保留原来的账号别名、会话锚点和两份数据库。如果曾开启登录自启动，移动程序后请在新托盘中重新勾选一次，以更新启动路径。

旧的单会话配置和历史检查点可直接读取。首次在新版界面更改会话配置时会写入版本 2 格式。降级前请使用配套的离线备份。不要将密钥、聊天数据或含出站原文的配置放进开发迁移包。

## 源码开发

使用交互式 Windows x64 桌面、PowerShell 7、.NET 10 x64 SDK、Node 24 和 `pnpm@11.25.0`。建议 Node 24.14 或更新的 24.x 版。浏览器测试默认使用本机 Edge，`DSL_BROWSER` 可指定 Chromium 可执行文件。在源码根目录运行下列命令。

```powershell
pnpm install --frozen-lockfile
pnpm test
pnpm build
dotnet build tools/uia-inspector/DouShanLuma.Inspector.csproj -c Release
dotnet build tests/windows-e2e/fixture/DslFixture.csproj -c Release
dotnet run --project tests/windows-e2e/visible-driver/DouShanLuma.VisibleTests.csproj -c Release
node tests/windows-e2e/run.mjs --newest-first
node tests/windows-e2e/webui.mjs
node tests/windows-e2e/console-flow.mjs
node tests/windows-e2e/desktop-server.mjs --stress
```

Windows 界面回归应串行执行。它会打开独立测试窗口，使用模拟联系人。上述命令不会向真实会话发送消息。

## 生成和验证运行包

```powershell
.\scripts\Build-Windows.ps1
.\scripts\Test-Preview.ps1
```

非标准 SDK 目录可给两个脚本传入 `-DotNet` 的绝对路径。运行源码生成的框架依赖程序时，将 `DOTNET_ROOT` 和 `DOTNET_ROOT_X64` 指向 SDK 目录。

构建结果放在 `artifacts`。`last-build.txt` 指向未压缩目录，`build-info.json` 记录版本。运行包包含 .NET 10 Windows Desktop 和 Node 24，未内置官方聊天客户端、模拟程序、AstrBot、模型或真实配置。验证脚本会解压实际 ZIP，检查托盘恢复、浏览器操作、独立模拟窗口和报告校验值。可选模型测试见 [验收报告](TEST-REPORT.md)。开发迁移包的生成步骤见 [迁移说明](MIGRATION.md)。
