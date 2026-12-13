[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^\d{8}$')][string]$Label,
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$')][string]$Edition,
    [ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$EnduranceTag,
    [switch]$WithNative,
    [ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$NativeTag,
    [switch]$WithMsaa,
    [switch]$WithModel,
    [switch]$VisibleSnapshot,
    [switch]$WithSelfCheck,
    [switch]$WithPortLab,
    [switch]$SyntheticOnly
)

$ErrorActionPreference = 'Stop'
if ($WithPortLab) { $WithSelfCheck = $true }
if ($VisibleSnapshot -and ($EnduranceTag -or $WithNative -or $WithMsaa -or $NativeTag -or $Edition -notlike '*-visible')) {
    throw '可见会话开发快照请使用以 -visible 结尾的版本名，不可混入完整长测'
}
if (($WithNative -or $WithMsaa -or $WithModel) -and !$EnduranceTag) {throw '请同时指定长测报告前缀'}
if ($SyntheticOnly -and (!$EnduranceTag -or !$WithNative -or !$WithMsaa)){throw '仅隔离长测归档必须包含全部六组测试'}
if ($NativeTag -and !$WithNative) {throw '指定原生窗口测试前缀时需要同时指定 WithNative'}
if ($WithNative -and !$NativeTag) {$NativeTag=$EnduranceTag}
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$artifactRoot = Join-Path $projectRoot 'artifacts'
$projectVersion = (Get-Content -LiteralPath (Join-Path $projectRoot 'package.json') -Raw | ConvertFrom-Json).version
$work = Join-Path $artifactRoot ('migrations/' + [guid]::NewGuid().ToString('N'))
$stage = Join-Path $work 'DouShanLuma'
New-Item -ItemType Directory -Path $stage -Force | Out-Null
$skipDirectories = @('bin', 'obj', 'node_modules', '__pycache__', '.git', '.venv', 'venv', '.local', '.pnpm-store')
$sensitiveName = '^(?:\.env(?:\..*)?|connection\.json|visible-chat\.json|profile\.json|client-location\.json|ipc\.key)$|\.(?:sqlite|sqlite3|db)(?:-wal|-shm)?$|\.(?:key|pem|pfx|p12|pyc|log|user|pdb|dll|exe|gguf|safetensors)$'

function Copy-SourceTree([string]$Relative) {
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push((Join-Path $projectRoot $Relative))
    while ($pending.Count -gt 0) {
        $current = $pending.Pop()
        foreach ($entry in Get-ChildItem -LiteralPath $current -Force) {
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "源码中包含需单独检查的链接：$($entry.FullName)"
            }
            if ($entry.PSIsContainer) {
                if ($entry.Name -notin $skipDirectories) { $pending.Push($entry.FullName) }
                continue
            }
            if ($entry.Name -match $sensitiveName) { continue }
            $name = [IO.Path]::GetRelativePath($projectRoot, $entry.FullName)
            $destination = Join-Path $stage $name
            New-Item -ItemType Directory -Path (Split-Path $destination -Parent) -Force | Out-Null
            Copy-Item -LiteralPath $entry.FullName -Destination $destination
        }
    }
}

foreach ($name in @('apps', 'packages', 'scripts', 'tests', 'tools', 'docs')) { Copy-SourceTree $name }
foreach ($name in @('.gitignore', 'Directory.Build.props', 'HANDOFF.md', 'LICENSE', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'README.md', 'tsconfig.json')) {
    Copy-Item -LiteralPath (Join-Path $projectRoot $name) -Destination (Join-Path $stage $name)
}
if (Test-Path -LiteralPath (Join-Path $projectRoot 'AGENTS.md')) {
    Copy-Item -LiteralPath (Join-Path $projectRoot 'AGENTS.md') -Destination (Join-Path $stage 'AGENTS.md')
}

$previewName = 'DouShanLuma-win-x64-preview.zip'
$preview = Join-Path $artifactRoot $previewName
$previewHash = (Get-FileHash -LiteralPath $preview -Algorithm SHA256).Hash.ToLowerInvariant()
$expectedHash = ((Get-Content -LiteralPath ($preview + '.sha256') -Raw).Trim() -split '\s+')[0]
if ($previewHash -ne $expectedHash) { throw 'Windows 运行包 SHA-256 不匹配' }
$runtimeArchive = [IO.Compression.ZipFile]::OpenRead($preview)
try {
    $infoEntry = $runtimeArchive.GetEntry('DouShanLuma/build-info.json')
    if (!$infoEntry) { throw '请先构建含版本说明的 Windows 运行包' }
    $reader = [IO.StreamReader]::new($infoEntry.Open())
    try { $buildInfo = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    if ($buildInfo.version -ne $projectVersion) { throw '运行包版本与源码不一致，请重新构建' }
    foreach ($entry in $runtimeArchive.Entries) {
        $leaf = ($entry.FullName -split '[/\\]')[-1]
        if ($leaf -match '^(?:connection\.json|visible-chat\.json|profile\.json|client-location\.json|ipc\.key|\.env(?:\..*)?)$|\.(?:sqlite|sqlite3|db)(?:-wal|-shm)?$|\.(?:key|pem|pfx|p12)$') {
            throw "运行包中发现运行数据或凭据文件：$($entry.FullName)"
        }
    }
} finally { $runtimeArchive.Dispose() }
New-Item -ItemType Directory -Path (Join-Path $stage 'artifacts/tests') -Force | Out-Null
Copy-Item -LiteralPath $preview,($preview + '.sha256') -Destination (Join-Path $stage 'artifacts')
$selfCheckHash=$null
if ($WithSelfCheck) {
    $checkName="DouShanLuma-SelfCheck-win-x64-v$projectVersion.zip"
    $checkSource=Join-Path $artifactRoot $checkName
    $checkReport='tests/switch-check-verified/switch-check.json'
    $verifiedCheck=& (Join-Path $PSScriptRoot 'Verify-SwitchCheck.ps1') -Root $projectRoot | ConvertFrom-Json
    if ($verifiedCheck.result -ne 'verified' -or $verifiedCheck.runtimeSha256 -ne $previewHash) {throw '自检包不适用于当前运行包'}
    $selfCheckHash=$verifiedCheck.selfCheckSha256
    $checkFolder=Join-Path $stage 'artifacts/tests/switch-check-verified'
    $null=New-Item -ItemType Directory -Path $checkFolder -Force
    Copy-Item -LiteralPath $checkSource,($checkSource+'.sha256') -Destination (Join-Path $stage 'artifacts')
    Copy-Item -LiteralPath (Join-Path $artifactRoot $checkReport) -Destination $checkFolder
    $copyCheck=& (Join-Path $stage 'scripts/Verify-SwitchCheck.ps1') -Root $stage | ConvertFrom-Json
    if ($copyCheck.reportSha256 -ne $verifiedCheck.reportSha256 -or $copyCheck.selfCheckSha256 -ne $selfCheckHash) {throw '自检包复制后与原件不同'}
}
$portLabHash=$null
if ($WithPortLab) {
    $labSource=Join-Path $artifactRoot "DouShanLuma-PortLab-win-x64-v$projectVersion.zip"
    $labReport='tests/port-lab-verified/port-lab.json'
    $verifiedLab=& (Join-Path $PSScriptRoot 'Verify-PortLab.ps1') -Root $projectRoot |ConvertFrom-Json
    if ($verifiedLab.result -ne 'verified' -or $verifiedLab.runtimeSha256 -ne $previewHash -or
        $verifiedLab.selfCheckSha256 -ne $selfCheckHash) {throw '联调端口与自检或运行包不匹配'}
    $portLabHash=$verifiedLab.portLabSha256
    $labFolder=Join-Path $stage 'artifacts/tests/port-lab-verified'
    $null=New-Item -ItemType Directory -Path $labFolder
    Copy-Item -LiteralPath $labSource,($labSource+'.sha256') -Destination (Join-Path $stage 'artifacts')
    Copy-Item -LiteralPath (Join-Path $artifactRoot $labReport) -Destination $labFolder
    $copyLab=& (Join-Path $stage 'scripts/Verify-PortLab.ps1') -Root $stage |ConvertFrom-Json
    if ($copyLab.reportSha256 -ne $verifiedLab.reportSha256 -or $copyLab.portLabSha256 -ne $portLabHash) {throw '联调包复制后校验失败'}
}
$reportSource = Join-Path $artifactRoot 'tests'
$reportDestination = Join-Path $stage 'artifacts/tests'
$validationName = 'migration-validation.json'
$reports = @('current-package-runtime.json', 'current-packaged-desktop.json', 'webui.json', 'console-flow.json')
if ($VisibleSnapshot) {
    $reportSource = Join-Path $reportSource 'visible-only'
    $reportDestination = Join-Path $reportDestination 'visible-only'
    New-Item -ItemType Directory -Path $reportDestination -Force | Out-Null
    $validationName = 'visible-validation.json'
} else {
    $reports += @('current-packaged-burst.json', 'current-packaged-windows.json')
}
$validation = Get-Content -LiteralPath (Join-Path $reportSource $validationName) -Raw | ConvertFrom-Json
if ([bool]$validation.visibleOnly -ne [bool]$VisibleSnapshot -or $validation.runtimeSha256 -ne $previewHash -or $validation.version -ne $projectVersion) {
    throw '运行包与验证范围或报告不匹配，请先运行 scripts/Test-Preview.ps1'
}
$reports += $validationName
if (!$VisibleSnapshot -and [version]$projectVersion -ge [version]'0.4.9') {
    $uia=Get-Content -LiteralPath (Join-Path $reportSource 'current-packaged-windows.json') -Raw | ConvertFrom-Json
    if ($validation.checks.restartActionResults -ne 2 -or !$uia.uncertainReported -or
        $uia.restartResults -ne 2 -or $uia.disconnectRecovery -or $uia.error) {
        throw '需使用同一运行包核对重启前后的 OneBot 操作结果'
    }
}
if ($validation.reports.PSObject.Properties['current-packaged-slow-title.json'] -or $validation.checks.PSObject.Properties['delayedTitleReplies'] -or
    $validation.checks.PSObject.Properties['longSwitchReplies'] -or $validation.checks.PSObject.Properties['idleSwitchReplies'] -or
    $validation.reports.PSObject.Properties['current-packaged-long-msaa.json'] -or $validation.reports.PSObject.Properties['current-packaged-keep-pane.json']) {
    $timings=& node (Join-Path $PSScriptRoot 'switch-probes.mjs') $reportSource $validationName | ConvertFrom-Json
    if ($LASTEXITCODE -or $timings.version -ne $projectVersion) {throw '扩展收发报告不完整'}
    $reports += @('current-packaged-long-msaa.json','current-packaged-keep-pane.json','current-packaged-slow-title.json')
}
if ([version]$projectVersion -ge [version]'0.4.4' -and $validation.checks.'current-packaged-reentry.json' -ne 6) {
    throw '本版本缺少空白首页重启和会话恢复验证，请执行 scripts/Test-Preview.ps1'
}
if ([version]$projectVersion -ge [version]'0.4.12' -and
    ($validation.checks.visibleChatGroups -lt 71 -or $validation.checks.nodeTestsPassed -lt 91)) {
    throw '缺少跨会话来源核对、回执冲突、撤权与多行回复验证'
}
if ([version]$projectVersion -ge [version]'0.4.11') {
    $paint = Get-Content -Raw -LiteralPath (Join-Path $reportSource 'current-packaged-msaa.json') | ConvertFrom-Json
    if ($validation.checks.nodeTestsPassed -lt 78 -or $validation.checks.msaaConfirmed -ne 3 -or
        $validation.checks.firstPaintSkips -lt 1 -or $paint.staleSkips -ne $validation.checks.firstPaintSkips -or
        $paint.runtimeSHA256 -ne $validation.runtimeSha256) {
        throw '缺少慢操作和切换后首帧的验证'
    }
}
if ([version]$projectVersion -ge [version]'0.4.10') {
    $exits = & node (Join-Path $PSScriptRoot 'exit-probes.mjs') $reportSource $validationName | ConvertFrom-Json
    if ($LASTEXITCODE -or $exits.version -ne $projectVersion -or $exits.confirmed -ne 3) {
        throw '缺少托盘退出、回执写入与重启防重验证'
    }
    $reports += 'current-packaged-exit-race.json'
}
if ([version]$projectVersion -ge [version]'0.4.9' -and
    ($validation.checks.visibleChatGroups -lt 55 -or $validation.checks.nodeTestsPassed -lt 66)) {
    throw '本版本缺少多联系人轮转、发送前复查或慢加载测试'
}
if ([version]$projectVersion -ge [version]'0.4.5' -and $validation.checks.visibleChatGroups -lt 34) {
    throw '请完成当前版本两种私聊消息结构的验证'
}
if ([version]$projectVersion -ge [version]'0.4.6') {
    if ($validation.checks.delayedReplies -ne 12 -or $validation.checks.visibleChatGroups -lt 37) {
        throw '缺少六人慢加载切换与回复验证，请先运行 scripts/Test-Preview.ps1'
    }
    $reports += 'current-packaged-delayed.json'
}
if ([version]$projectVersion -ge [version]'0.4.7') {
    if ($validation.checks.delayedNativeReplies -ne 12 -or $validation.checks.bundledSelfCheck -ne 2 -or $validation.checks.visibleChatGroups -lt 42) {
        throw '缺少原生控件慢加载和内置自检结果'
    }
    $reports += @('current-packaged-slow-msaa.json','current-packaged-switch-check.json')
}
if ($validation.checks.'current-packaged-reentry.json') { $reports += 'current-packaged-reentry.json' }
if ($validation.reports.PSObject.Properties['current-packaged-receipts.json'] -or
    $validation.checks.PSObject.Properties['deliveryCheckerSha256'] -or $validation.checks.PSObject.Properties['deliveryChecksPassed']) {
    if ($validation.checks.deliveryChecksPassed -lt 31 -or $validation.checks.'current-packaged-receipts.json' -ne 2 -or
        $validation.checks.deliveryCheckerSha256 -ne (Get-FileHash -LiteralPath (Join-Path $stage 'scripts/check-delivery.mjs')).Hash) {
        throw '只读核对脚本与已验证版本不匹配'
    }
    $reports += 'current-packaged-receipts.json'
}
if ($validation.checks.capacityConfirmed) { $reports += 'current-packaged-capacity.json' }
if ($validation.checks.msaaConfirmed) { $reports += 'current-packaged-msaa.json' }
if ($WithMsaa -and ($validation.checks.msaaConfirmed -ne 3 -or $validation.checks.visibleChatGroups -lt 28)) {
    throw '请用本版本的 Test-Preview.ps1 完成原生辅助功能与可见会话验收'
}
if ($validation.checks.astrbot) { $reports += 'packaged-astrbot.json' }
if ($validation.checks.visibleAstrbot -or ($validation.checks.astrbot -and [version]$projectVersion -ge [version]'0.4.5')) {
    if (!$validation.checks.visibleAstrbot -or $validation.checks.'current-packaged-visible-astrbot.json' -ne 6) {
        throw '选用了 AstrBot 集成验证，但缺少原生私聊窗口与重连报告'
    }
    $reports += 'current-packaged-visible-astrbot.json'
    if ([version]$projectVersion -ge [version]'0.4.8') {
        $botReport='current-packaged-bot-recovery.json'
        if ($validation.checks.botRecoveryReplies -ne 15 -or $validation.checks.$botReport -ne 7) {throw '缺少断线恢复和分联系人推送报告'}
        $recovery=& (Join-Path $PSScriptRoot 'Verify-BotRecovery.ps1') -Archive $preview -Report (Join-Path $reportSource $botReport) | ConvertFrom-Json
        if ($recovery.result -ne 'verified' -or $recovery.reportSha256 -ne $validation.reports.$botReport) {throw '断线恢复报告不一致'}
        $reports+=$botReport
    }
}
foreach ($report in $reports) {
    $reportFile = Join-Path $reportSource $report
    if ($report -ne $validationName -and (Get-FileHash -LiteralPath $reportFile).Hash -ne $validation.reports.$report) {
        throw "报告已变化，请重新执行运行包验证 $report"
    }
    Copy-Item -LiteralPath $reportFile -Destination $reportDestination
}

if ($EnduranceTag) {
    $options = @{ Tag=$EnduranceTag; WithLocalHealth=(!$SyntheticOnly); WithNative=$WithNative; WithMsaa=$WithMsaa; WithModel=$WithModel }
    if ($WithNative) {$options.NativeTag=$NativeTag}
    $summary = & (Join-Path $PSScriptRoot 'Verify-Endurance.ps1') @options | ConvertFrom-Json
    if ($summary.result -ne 'verified' -or $summary.runtimeSha256 -ne $previewHash -or $summary.version -ne $projectVersion) {
        throw '长测未完成或测试组件与运行包不一致'
    }
    if ($SyntheticOnly -and ($summary.localHealth -or $summary.observedLocalHealth)){throw '隔离报告意外引用本机数据'}
    $expected = @()
    if (!$SyntheticOnly) { $expected += "watch-$EnduranceTag-live.json" }
    if ($WithNative) { $expected += "native-$NativeTag.json" }
    if ($WithMsaa) { $expected += "endurance-$EnduranceTag-msaa.json" }
    if ($WithModel) { $expected += "astrbot-$EnduranceTag-model.json" }
    foreach ($kind in @('continuous', 'overlap', 'cuts', 'quiet')) { $expected += "endurance-$EnduranceTag-$kind.json" }
    foreach ($name in $expected) {
        $destination = Join-Path $stage "artifacts/tests/$name"
        Copy-Item -LiteralPath (Join-Path $artifactRoot "tests/$name") -Destination $destination
        if ((Get-FileHash -LiteralPath $destination).Hash -ne $summary.reports.$name) {
            throw "长测报告与校验结果不符 $name"
        }
    }
    $proofPath = Join-Path $stage 'artifacts/tests/endurance-validation.json'
    $summary | ConvertTo-Json -Depth 9 | Set-Content -LiteralPath $proofPath -Encoding utf8
    if ($WithNative -and $WithMsaa) {
        $reportOptions = @('--input', $proofPath)
        if ($validation.checks.visibleAstrbot) { $reportOptions += '--release' }
        if ($SyntheticOnly) { $reportOptions += '--synthetic-only' }
        & node (Join-Path $stage 'scripts/run-report.mjs') @reportOptions | Out-Null
        if ($LASTEXITCODE -ne 0) { throw '生成离线验收报告失败' }
    }
}

# Only report file names if a high-confidence credential pattern is present.
$credential = '-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----|sk-[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9_]{24,}|github_pat_[A-Za-z0-9_]{24,}|AKIA[A-Z0-9]{16}'
$textExtensions = @('.cs', '.csproj', '.props', '.ts', '.tsx', '.mts', '.mjs', '.json', '.md', '.txt', '.py', '.ps1', '.yaml', '.html', '.css')
foreach ($file in Get-ChildItem -LiteralPath $stage -Recurse -File) {
    if ($file.Extension -in $textExtensions -and (Select-String -LiteralPath $file.FullName -Pattern $credential -Quiet)) {
        throw "发现需单独检查的凭据内容：$([IO.Path]::GetRelativePath($stage, $file.FullName))"
    }
}
$files = @(Get-ChildItem -LiteralPath $stage -Recurse -File | ForEach-Object {
    [ordered]@{
        path = [IO.Path]::GetRelativePath($stage, $_.FullName).Replace('\', '/')
        bytes = $_.Length
        sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
} | Sort-Object { $_.path })
$manifest = [ordered]@{
    project = 'DouShanLuma'
    version = $projectVersion
    edition = $Edition
    visibleSnapshot = [bool]$VisibleSnapshot
    enduranceTag = $EnduranceTag
    syntheticOnly = [bool]$SyntheticOnly
    localHealthIncluded = [bool]($EnduranceTag -and !$SyntheticOnly)
    nativeEndurance = [bool]$WithNative
    nativeTag = $NativeTag
    msaaEndurance = [bool]$WithMsaa
    modelEndurance = [bool]$WithModel
    migrationDate = $Label
    createdUtc = [DateTimeOffset]::UtcNow.ToString('o')
    kind = if ($VisibleSnapshot) { 'visible chat development snapshot, no full UIA or long-run claim' } elseif ($SyntheticOnly) { 'Windows runtime, sources, offline self-tests and synthetic endurance only. No matching live observation.' } else { 'source snapshot plus verified Windows runtime and matching test reports' }
    gitHistoryIncluded = $false
    runtimeSha256 = $previewHash
    selfCheckSha256 = $selfCheckHash
    portLabSha256 = $portLabHash
    excludes = @('development dependencies and build caches', 'real runtime configuration and credentials', 'private message databases', 'official client login state', 'Python environments and model weights')
    files = $files
}
[IO.File]::WriteAllText((Join-Path $stage 'MIGRATION-MANIFEST.json'), ($manifest | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
$suffix = if ($Edition) { "-$Edition" } else { '' }
$archive = Join-Path $artifactRoot "DouShanLuma-development-migration-$Label$suffix.zip"
# Always encode paths as UTF-8. Windows tar may encode Chinese names using the current code page.
$candidate=Join-Path $work 'candidate.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($stage,$candidate,[IO.Compression.CompressionLevel]::Fastest,$true,[Text.Encoding]::UTF8)
$checksum = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
$zip = [IO.Compression.ZipFile]::OpenRead($candidate)
try {
    foreach ($entry in $zip.Entries) {
        if ($entry.FullName -notmatch '^DouShanLuma/' -or $entry.FullName -match '(^|[/\\])\.\.([/\\]|$)') {
            throw '迁移 ZIP 含有不正确的相对路径'
        }
    }
} finally { $zip.Dispose() }
$verify = Join-Path $work 'verify'
[IO.Compression.ZipFile]::ExtractToDirectory($candidate, $verify)
$verifiedRoot = Join-Path $verify 'DouShanLuma'
foreach ($file in $files) {
    $path = Join-Path $verifiedRoot $file.path
    if (!(Test-Path -LiteralPath $path) -or (Get-Item -LiteralPath $path).Length -ne $file.bytes -or
        (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $file.sha256) {
        throw "解压核对失败：$($file.path)"
    }
}
if (@(Get-ChildItem -LiteralPath $verifiedRoot -Recurse -File).Count -ne $files.Count + 1) {
    throw '解压后的文件数量与清单不一致'
}
$manifestHash = (Get-FileHash -LiteralPath (Join-Path $stage 'MIGRATION-MANIFEST.json')).Hash
if ((Get-FileHash -LiteralPath (Join-Path $verifiedRoot 'MIGRATION-MANIFEST.json')).Hash -ne $manifestHash) {
    throw '解压后的清单不一致'
}
# Expose the package only once the extracted files and complete manifest match.
[IO.File]::Copy($candidate,$archive,$false)
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $checksum){throw '迁移 ZIP 发布后校验失败'}
Set-Content -LiteralPath ($archive + '.sha256') -Value "$checksum  $([IO.Path]::GetFileName($archive))" -Encoding ascii
[ordered]@{
    archive = $archive
    bytes = (Get-Item -LiteralPath $archive).Length
    sha256 = $checksum
    verifiedFiles = $files.Count + 1
    runtimeSha256 = $previewHash
    verifiedRoot = $verifiedRoot
} | ConvertTo-Json
