# Promote only the ZIP checked by Test-Preview. Does not install or touch a running desktop.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Candidate,
    [switch]$VisibleOnly,
    [switch]$WithSelfCheck,
    [switch]$WithPortLab,
    [switch]$CheckOnly
)
$ErrorActionPreference='Stop'
$project=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$dest=(Resolve-Path -LiteralPath (Join-Path $project 'artifacts')).Path
$source=(Resolve-Path -LiteralPath (Join-Path $dest "candidates/$Candidate")).Path
$version=(Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw|ConvertFrom-Json).version
$zipName='DouShanLuma-win-x64-preview.zip'
$zipPath=Join-Path $source $zipName
$reportDir=if ($VisibleOnly){'tests/visible-only'}else{'tests'}
$receipt=if ($VisibleOnly){'visible-validation.json'}else{'migration-validation.json'}
function Get-DslDigest([string]$Path){
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
$proof=Get-Content -LiteralPath (Join-Path $source "$reportDir/$receipt") -Raw|ConvertFrom-Json
$hash=Get-DslDigest $zipPath
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $proof.version -ne $version -or
    $proof.runtimeSha256 -ne $hash -or $proof.visibleOnly -ne [bool]$VisibleOnly -or
    ((Get-Content -LiteralPath ($zipPath+'.sha256') -Raw).Trim() -split '\s+')[0] -ne $hash) {
    throw '发行版本、验收范围或 ZIP 摘要不符'
}
$files=[ordered]@{}
foreach ($key in $proof.reports.PSObject.Properties) {
    if ($key.Name -notmatch '^[a-zA-Z0-9_-]+\.json$'){throw '验收报告文件名异常'}
    $relative="$reportDir/$($key.Name)"
    if ((Get-DslDigest (Join-Path $source $relative)) -ne $key.Value){throw "验收报告变化 $relative"}
    $files[$relative]=$key.Value
}
$expected=@('webui','console-flow','current-package-runtime','current-packaged-desktop','current-packaged-capacity',
    'current-packaged-reentry','current-packaged-msaa','current-packaged-delayed','current-packaged-slow-msaa','current-packaged-switch-check')
if (!$VisibleOnly) {$expected+=@('current-packaged-burst','current-packaged-windows')}
if ($proof.reports.PSObject.Properties['current-packaged-slow-title.json'] -or $proof.checks.PSObject.Properties['delayedTitleReplies'] -or
    $proof.checks.PSObject.Properties['longSwitchReplies'] -or $proof.checks.PSObject.Properties['idleSwitchReplies'] -or
    $proof.reports.PSObject.Properties['current-packaged-long-msaa.json'] -or $proof.reports.PSObject.Properties['current-packaged-keep-pane.json']) {
    $expected+=@('current-packaged-long-msaa','current-packaged-keep-pane','current-packaged-slow-title')
    $timings=& node (Join-Path $PSScriptRoot 'switch-probes.mjs') (Join-Path $source $reportDir) $receipt | ConvertFrom-Json
    if ($LASTEXITCODE -or $timings.version -ne $version) {throw '扩展收发验收不完整'}
}
if ($proof.reports.PSObject.Properties['current-packaged-receipts.json'] -or
    $proof.checks.PSObject.Properties['deliveryCheckerSha256'] -or $proof.checks.PSObject.Properties['deliveryChecksPassed']) {
    if ($proof.checks.deliveryChecksPassed -lt 31 -or $proof.checks.'current-packaged-receipts.json' -ne 2 -or
        $proof.checks.deliveryCheckerSha256 -ne (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'check-delivery.mjs')).Hash) {
        throw '只读核对脚本与已验证版本不匹配'
    }
    $expected += 'current-packaged-receipts'
}
if ([version]$version -ge [version]'0.4.12' -and
    ($proof.checks.visibleChatGroups -lt 71 -or $proof.checks.nodeTestsPassed -lt 91)) {
    throw '缺少跨会话来源核对、回执冲突、撤权与多行回复验证'
}
if ([version]$version -ge [version]'0.4.11') {
    $paint=Get-Content -Raw -LiteralPath (Join-Path $source "$reportDir/current-packaged-msaa.json") | ConvertFrom-Json
    if ($proof.checks.nodeTestsPassed -lt 78 -or $proof.checks.firstPaintSkips -lt 1 -or
        $paint.staleSkips -ne $proof.checks.firstPaintSkips -or $paint.runtimeSHA256 -ne $hash) {
        throw '慢窗口收发验证缺失'
    }
}
if ([version]$version -ge [version]'0.4.10') {
    $expected+='current-packaged-exit-race'
    $exits = & node (Join-Path $PSScriptRoot 'exit-probes.mjs') (Join-Path $source $reportDir) $receipt | ConvertFrom-Json
    if ($LASTEXITCODE -or $exits.version -ne $version -or $exits.confirmed -ne 3) {throw '退出恢复验收缺失'}
}
if ($proof.checks.visibleAstrbot){$expected+='current-packaged-visible-astrbot'}
if ($proof.checks.astrbot){$expected+='packaged-astrbot'}
if ([version]$version -ge [version]'0.4.8' -and $proof.checks.visibleAstrbot) {
    $expected+='current-packaged-bot-recovery'
    $botReport=Join-Path $source "$reportDir/current-packaged-bot-recovery.json"
    $recovery=& (Join-Path $PSScriptRoot 'Verify-BotRecovery.ps1') -Report $botReport -Archive $zipPath|ConvertFrom-Json
    if ($proof.checks.botRecoveryReplies -ne 15 -or $recovery.result -ne 'verified' -or
        $recovery.reportSha256 -ne $proof.reports.'current-packaged-bot-recovery.json') {throw '机器人断线验收未完成'}
}
foreach($name in $expected){if (!$files.Contains("$reportDir/$name.json")){throw "未验证 $name"}}
if ($proof.checks.visibleChatGroups -lt 55 -or $proof.checks.nodeTestsPassed -lt 66 -or
    $proof.checks.delayedNativeReplies -ne 12 -or $proof.checks.delayedReplies -ne 12 -or
    $proof.checks.bundledSelfCheck -ne 2 -or $proof.checks.capacityConfirmed -ne 384) {
    throw '收发、重启或自检验收未达标'
}
$stage=(Resolve-Path -LiteralPath (Get-Content -LiteralPath (Join-Path $source 'last-build.txt') -Raw).Trim()).Path
if (!(($stage+[IO.Path]::DirectorySeparatorChar).StartsWith((Join-Path $dest 'builds')+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase))) {
    throw '候选构建目录不正确'
}
$zip=[IO.Compression.ZipFile]::OpenRead($zipPath)
$members=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
try{
    foreach ($entry in $zip.Entries) {
        $rel=$entry.FullName
        if (!$rel.StartsWith('DouShanLuma/') -or $rel -match '(^|/)\.\.?(/|$)|\\|:' -or
            $rel -match '(^|/)(\.env(\..+)?|connection\.json|visible-chat\.json|profile\.json|ipc\.key|client-location\.json)$|\.(sqlite3?|db|log|pfx|key|pem)(-wal|-shm)?$') {
            throw '候选归档包含不允许的路径'
        }
        if ($rel.EndsWith('/')){continue}
        if (!$members.Add($rel)){throw '重复的归档路径'}
        $file=Join-Path $stage $rel.Substring('DouShanLuma/'.Length)
        $stream=$entry.Open()
        try {$digest=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream))}
        finally {$stream.Dispose()}
        if ($digest -ne (Get-DslDigest $file)){throw "解压目录与候选包不同 $rel"}
    }
}finally{$zip.Dispose()}
if ($members.Count -ne @(Get-ChildItem -LiteralPath $stage -File -Recurse -Force).Count) {throw '构建目录中有额外文件'}
if ($WithSelfCheck) {
    $self=& (Join-Path $PSScriptRoot 'Verify-SwitchCheck.ps1') -Candidate $Candidate | ConvertFrom-Json
    if ($self.result -ne 'verified' -or $self.runtimeSha256 -ne $hash){throw '独立自检包不匹配'}
    $name="DouShanLuma-SelfCheck-win-x64-v$version.zip"
    $files[$name]=$self.selfCheckSha256
    $files[$name+'.sha256']=Get-DslDigest (Join-Path $source ($name+'.sha256'))
    $files['tests/switch-check-verified/switch-check.json']=$self.reportSha256
}
if ($WithPortLab) {
    if (!$WithSelfCheck){throw '发布联调包时必须一起校验独立自检'}
    $lab=& (Join-Path $PSScriptRoot 'Verify-PortLab.ps1') -Candidate $Candidate | ConvertFrom-Json
    if ($lab.result -ne 'verified' -or $lab.runtimeSha256 -ne $hash -or $lab.selfCheckSha256 -ne $self.selfCheckSha256) {
        throw '联调包与已验证的运行包不匹配'
    }
    $labName="DouShanLuma-PortLab-win-x64-v$version.zip"
    $files[$labName]=$lab.portLabSha256
    $files[$labName+'.sha256']=Get-DslDigest (Join-Path $source ($labName+'.sha256'))
    $files['tests/port-lab-verified/port-lab.json']=$lab.reportSha256
}
$files["$reportDir/$receipt"]=Get-DslDigest (Join-Path $source "$reportDir/$receipt")
$files['last-build.txt']=Get-DslDigest (Join-Path $source 'last-build.txt')
$files[$zipName+'.sha256']=Get-DslDigest ($zipPath+'.sha256')
$files[$zipName]=$hash
if (!$CheckOnly) {
    # Stage all copies first. Preserve the previous ZIP and reports in a unique
    # folder so upgrading the preview never erases evidence from another build.
    $work=Join-Path $source ('promotion-'+[guid]::NewGuid().ToString('N'))
    foreach ($key in $files.Keys) {
        $tmp=Join-Path $work "new/$key"
        $target=Join-Path $dest $key
        $null=New-Item -ItemType Directory -Force -Path (Split-Path $tmp -Parent)
        Copy-Item -LiteralPath (Join-Path $source $key) -Destination $tmp
        if ((Get-DslDigest $tmp) -ne $files[$key]){throw '验收期间文件发生变化'}
        if (Test-Path -LiteralPath $target) {
            $previous=Join-Path $work "previous/$key"
            $null=New-Item -ItemType Directory -Force -Path (Split-Path $previous -Parent)
            Copy-Item -LiteralPath $target -Destination $previous
            if ((Get-DslDigest $previous) -ne (Get-DslDigest $target)){throw '旧版本留档失败'}
        }
    }
    foreach ($key in $files.Keys) {
        $target=Join-Path $dest $key
        $null=New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent)
        [IO.File]::Move((Join-Path $work "new/$key"),$target,$true)
        if ((Get-DslDigest $target) -ne $files[$key]){throw "发布后校验不符 $key"}
    }
}
[ordered]@{
    version=$version
    checkedOnly=[bool]$CheckOnly
    visibleOnly=[bool]$VisibleOnly
    portableFiles=$members.Count
    reports=$proof.reports.PSObject.Properties.Name.Count
    selfCheck=[bool]$WithSelfCheck;portLab=[bool]$WithPortLab
    sha256=$hash
}|ConvertTo-Json
