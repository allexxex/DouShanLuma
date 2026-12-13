# Windows 预发布

0.4.13 仍处于预览阶段。真实桌面遇到焦点切换时可能需要人工干预。隔离窗口测试通过只说明模拟会话符合预期，长期无人值守仍需用真实登录号和多个发信人验证。

## 获取构建产物

在 GitHub 的 Actions 页面选择 **Windows preview**，点击 **Run workflow**，选定分支或标签。手动运行只生成可下载的构建产物，即使选择预览标签也不会创建 Release。

推送形如 `v0.4.13-preview.1` 的标签才触发预发布。版本号必须与 `package.json` 和 `Directory.Build.props` 一致，末尾必须是数字序号。普通版本标签不会触发发布。只有发布任务拥有仓库内容写权限。它会重新校验下载文件，用 [GitHub CLI](https://cli.github.com/manual/gh_release_create) 核对远程标签，把包内 README 作为发行说明，并明确标为预发布且不设为 Latest。

## 在本地复现

在全新的 Windows x64 工作副本中使用 PowerShell 7、.NET SDK 10.0.404、Node.js 24.22.3 和 `package.json` 指定的 pnpm 11.25.0。运行可见窗口测试时需要可交互桌面。请使用隔离测试环境，避免占用正式收发窗口。在仓库根目录依次运行以下命令，遇到失败先排查原因。

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm test
$dir = 'tests/windows-e2e/visible-driver'
dotnet build "$dir/DouShanLuma.VisibleTests.csproj" -c Release
$suite = "$dir/bin/Release/net10.0-windows/DouShanLuma.VisibleTests.dll"
dotnet $suite
dotnet $suite --withdrawal-burst
& ./scripts/Build-Windows.ps1 -Candidate github
& ./scripts/Build-SwitchCheck.ps1 -Candidate github
& ./scripts/Pack-ReleaseAssets.ps1 -Candidate github
& ./scripts/Verify-ReleaseAssets.ps1 -Directory artifacts/release-v0.4.13
```

重复构建时使用新的工作副本，避免候选目录与上次产物冲突。若运行器无法提供可交互桌面，可见窗口测试失败会阻止发布。

## 核对文件

输出目录为 `artifacts/release-v0.4.13`。工作流只上传运行包、自检包、源码包、交接包四个 ZIP，以及 `README.md`、`manifest.json` 和 `SHA256SUMS.txt`。在下载目录运行 `Get-FileHash -Algorithm SHA256 *.zip`，逐项与校验清单比对后再解压。临时日志和本机运行数据不属于发布文件。

工作流使用 GitHub 官方的 [checkout](https://github.com/actions/checkout/blob/v4/README.md)、[setup-node](https://github.com/actions/setup-node/blob/v4/README.md)、[setup-dotnet](https://github.com/actions/setup-dotnet/blob/v4/README.md)、[upload-artifact](https://github.com/actions/upload-artifact/blob/v4/README.md) 和 [download-artifact](https://github.com/actions/download-artifact/blob/v4/README.md) v4。
