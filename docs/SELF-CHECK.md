# 在本机验证三人收发

完整解压 Windows 0.4.12 运行包，双击 **DouShanLuma.Check.exe**，也可以右键托盘图标选择「三人自检（模拟会话）」。程序会打开浏览器。点「开始自检」，一般几十秒内会看到结果。不要求登录账号、安装开发工具或关闭原来的托盘。另有单独的 `DouShanLuma-SelfCheck-win-x64-v0.4.12.zip` 可供只想运行模拟测试的用户使用。

| 你想确认的内容 | 入口 |
| --- | --- |
| 三人交替、暂时消失、慢加载、重启和去重 | 打开自检程序。默认在 [本机自检页](http://127.0.0.1:17632/) |
| 已登录的客户端能否给某个真人回复 | 在 [正式托盘的收发测试页](http://127.0.0.1:17631/test) 勾选已授权的联系人，生成新测试码。此处会实际发送回复 |
| 读取正式服务的新来信、发送回复和查询状态 | [本机服务接入说明](WINDOWS-SERVER.md) |

## 怎么看结果

1. Alice、Bob 和 Cara 各发送一条模拟来信。页面按人显示「已收待回」「发送中」「已回复」等状态。确认回复后，左边是来信编号，右边是对应的出站编号。
2. 第一轮全部确认后，测试程序重启临时服务和桌面工作进程，模拟空白聊天页。三条旧来信、对应的发送任务和出站编号必须全部保持不变。
3. 第二轮让 Alice 暂时消失，先给 Bob 和 Cara 回复。重复码和发信人不匹配的测试码可以入库，但不能触发回复。
4. 恢复 Alice。默认模拟标题先切换、旧正文稍后才消失。服务端在确认正文属于 Alice 后才可回复。关闭「模拟慢加载」可再跑一轮对照。
5. 通过时应看到 **6 条有效来信、6 条确认回复、2 条已忽略**。每人两次，模拟输入与点击各 6 次。最后核对两个临时数据库和收件人。切回次数受调度影响，不要求固定数值。

可以刷新查看进度。想保留结果请点「保存本次报告」。重新自检会使用一套全新的数据。退出只影响本次自检。服务只监听本机，17632 被占用时会打开其他空闲端口。闲置 30 分钟后自行退出。

自检使用发行包里的服务代码、同一版本的桌面组件与 Windows 辅助功能接口，模拟聊天窗口、输入与点击。不会连接真实联系人或外部机器人。实际的聊天版本、会话绑定、当前用户桌面、网络和 AstrBot 配置仍需分别验证。[0.4.10 两种程序验收记录](evidence/20261213-selfcheck-v0410.json) 包含快慢两轮实测时长和归档校验值。

## 开发者复验

已有同版本的 Windows 发布 ZIP 及 SHA-256 文件时，在项目根目录使用 PowerShell 7、.NET 10 和项目指定的 Node 版本。首次构建运行第一行。已含自检包的迁移目录可跳过构建。浏览器验收默认使用 Microsoft Edge。

```powershell
& .\scripts\Build-SwitchCheck.ps1
$version=(Get-Content ./package.json -Raw|ConvertFrom-Json).version
$dest=Join-Path ([IO.Path]::GetTempPath()) ('dsl-check-'+[guid]::NewGuid().ToString('N'))
Expand-Archive -LiteralPath "./artifacts/DouShanLuma-SelfCheck-win-x64-v$version.zip" -DestinationPath $dest
node tests/windows-e2e/switch-check.mjs (Join-Path $dest 'DouShanLuma-SelfCheck') artifacts/tests/switch-check-verified
if ($LASTEXITCODE){throw '浏览器验收未通过'}
& .\scripts\Verify-SwitchCheck.ps1
```

打迁移包时加 `-WithSelfCheck` 会同时复制独立 ZIP、校验文件和浏览器验收报告，并核对运行组件、消息编号、两轮结果和前端文件。自检页面的接口不接受任意联系人、消息正文或真实账号参数。
