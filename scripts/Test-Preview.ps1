# Validates the exact Windows ZIP with disposable data and the synthetic GUI only.
# Deliberately excludes approved-reply.mjs and the real-window test.
[CmdletBinding()]
param(
    [string]$DotNet = 'dotnet',
    [switch]$WithAstrBot,
    [switch]$ExtendedSwitches,
    [switch]$VisibleOnly,
    [ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Candidate
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$release=Join-Path $root 'artifacts'
if ($Candidate){$release=Join-Path $release "candidates/$Candidate"}
$archive = Join-Path $release 'DouShanLuma-win-x64-preview.zip'
$out = Join-Path $release 'tests'
if (!$VisibleOnly -and (Get-Process -Name DslFixture -ErrorAction SilentlyContinue)) {
    throw '已有双人测试窗口，请等待结束或使用 -VisibleOnly 校验可见会话服务'
}
# A targeted run cannot replace the complete migration validation.
$validationName = 'migration-validation.json'
if ($VisibleOnly) {
    $out = Join-Path $out 'visible-only'
    $validationName = 'visible-validation.json'
}
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$folderName = 'dsl-validate-' + [guid]::NewGuid().ToString('N')
$workspace = Join-Path $tempRoot $folderName
$old = @{}
foreach ($key in @('DOTNET_ROOT','DOTNET_ROOT_X64','DSL_PACKAGE','DSL_TEST_REPORT','DSL_WEB','DSL_MODEL_URL','DSL_E2E_BIN','NO_COLOR')) {
    $old[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
}
function Invoke-DslPreviewCase([string]$Name, [string[]]$Arguments) {
    $env:DSL_TEST_REPORT = Join-Path $out $Name
    & node @Arguments
    if ($LASTEXITCODE) { throw "测试失败 $Name" }
    $suite = Get-Content -LiteralPath $env:DSL_TEST_REPORT -Raw | ConvertFrom-Json
    if ($suite.error -or !$suite.passed.Count -or [DateTimeOffset]$suite.finished -lt $start.AddSeconds(-1)) {
        throw "测试报告不完整或时间不符 $Name"
    }
    $checks[$Name] = $suite.passed.Count
    $hashes[$Name] = (Get-FileHash -LiteralPath $env:DSL_TEST_REPORT).Hash.ToLowerInvariant()
}
Push-Location -LiteralPath $root
try {
    $start = [DateTimeOffset]::UtcNow
    if ($WithAstrBot) {
        foreach ($path in @($env:DSL_ASTRBOT_PYTHON,$env:DSL_LLAMA_SERVER,$env:DSL_GGUF)) {
            if (!$path -or !(Test-Path -LiteralPath $path -PathType Leaf)) { throw '请先指定本机 AstrBot Python、llama-server 和 GGUF 路径' }
        }
        $env:DSL_MODEL_URL = $null
        & $env:DSL_ASTRBOT_PYTHON -B tests/integration/check_local_tls.py
        if ($LASTEXITCODE -ne 0) { throw '测试用本机 TLS 证书或重连验证失败' }
    }
    if ($DotNet -ne 'dotnet') {
        $DotNet = (Resolve-Path -LiteralPath $DotNet).Path
        $env:DOTNET_ROOT = Split-Path -Path $DotNet -Parent
        $env:DOTNET_ROOT_X64 = $env:DOTNET_ROOT
    }
    $env:DSL_WEB = $null
    $env:DSL_E2E_BIN = $null
    $env:NO_COLOR = '1'
    $checks = [ordered]@{}
    $hashes = [ordered]@{}
    New-Item -ItemType Directory -Path $out -Force | Out-Null
    $unit = @(pnpm test)
    $unit | Select-Object -Last 8 | Write-Host
    if ($LASTEXITCODE) { $unit | Write-Host; throw 'Node 测试失败' }
    if (($unit -join [Environment]::NewLine) -notmatch '(?m)^[^a-zA-Z]*pass\s+(\d+)\s*$') { throw '未找到 Node 测试通过数量' }
    $checks.nodeTestsPassed = [int]$Matches[1]
    if ($checks.nodeTestsPassed -lt 91) { throw '未完整执行服务端测试' }
    if (!$VisibleOnly) {
        & $DotNet build tests/windows-e2e/fixture/DslFixture.csproj -c Release --nologo
        if ($LASTEXITCODE) { throw '测试窗口构建失败' }
    }
    & $DotNet build tests/windows-e2e/visible-driver/DouShanLuma.VisibleTests.csproj -c Release --nologo
    if ($LASTEXITCODE) { throw '指定会话测试构建失败' }
    $runtime = 'current-package-runtime.json'
    $report = Join-Path $out $runtime
    & ./tests/windows-e2e/Verify-Package.ps1 -Archive $archive -Report $report -TestRoot $workspace -FixtureOnly -InspectorHelpOnly:$VisibleOnly
    $verified = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
    if (!$verified.fixtureOnly -or $verified.autoReply -or $verified.passed.Count -lt 7) { throw '托盘验证未完成' }
    $checks[$runtime] = $verified.passed.Count
    $hashes[$runtime] = (Get-FileHash -LiteralPath $report).Hash.ToLowerInvariant()
    $env:DSL_PACKAGE = (Resolve-Path -LiteralPath (Join-Path $workspace 'DouShanLuma')).Path
    $build = Get-Content -LiteralPath (Join-Path $env:DSL_PACKAGE 'build-info.json') -Raw | ConvertFrom-Json
    $version = (Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json).version
    if ($version -ne $build.version) { throw '运行包版本与项目版本不匹配' }
    $sdkRoot = Split-Path -Parent (Get-Command -Name $DotNet -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $expectedFiles = @('runtime/LICENSE','ThirdParty/JavaScript.txt','ThirdParty/NuGet.txt','dist/client.mjs','dist/client.d.mts','dist/mcp.cjs')
    foreach ($notice in @('LICENSE.txt','ThirdPartyNotices.txt')) {
        if (Test-Path -LiteralPath (Join-Path $sdkRoot $notice)) { $expectedFiles += "ThirdParty/DotNet-$notice" }
    }
    foreach ($file in $expectedFiles) {
        if ((Get-Item -LiteralPath (Join-Path $env:DSL_PACKAGE $file) -ErrorAction Stop).Length -lt 1) { throw "缺少运行包文件 $file" }
    }
    $checks.bundledFiles = $expectedFiles.Count
    $capacity = 'current-packaged-capacity.json'
    $capacityDir = Join-Path $workspace 'capacity'
    Copy-Item -LiteralPath 'tests/windows-e2e/visible-driver/bin/Release/net10.0-windows' -Destination $capacityDir -Recurse
    $driver = Join-Path $capacityDir 'DouShanLuma.Agent.dll'
    Copy-Item -LiteralPath (Join-Path $env:DSL_PACKAGE 'DouShanLuma.Agent.dll') -Destination $driver -Force
    # Exercise the published worker for every regression. The SDK's build
    # output and the self-contained release can have different binary hashes.
    $visibleRunner = Join-Path $capacityDir 'DouShanLuma.VisibleTests.dll'
    $visibleCases = @(& $DotNet $visibleRunner)
    $visibleExit = $LASTEXITCODE
    $visibleCases | Write-Output
    $checks.visibleChatGroups = @($visibleCases | Where-Object { $_ -like 'PASS *' }).Count
    if ($visibleExit -or $checks.visibleChatGroups -lt 71) { throw '指定会话回归失败' }
    $checks.visibleChatRegression = 'passed'
    $msaa = 'current-packaged-msaa.json'
    $result = & $DotNet $visibleRunner --msaa-window
    if ($LASTEXITCODE) { throw '原生辅助功能窗口验收失败' }
    $capture = $result | ConvertFrom-Json
    if (!$capture.isolated -or $capture.received -ne 3 -or $capture.confirmed -ne 3 -or
        $capture.clicks -ne 3 -or $capture.keyboardBatches -ne 3 -or $capture.switches -lt 2 -or
        $capture.repeatedJobs -ne 3 -or $capture.staleSkips -lt 1 -or $capture.captures -lt 3 -or $capture.objects -le $capture.captures) {
        throw '原生窗口收发、重投或控件读取统计不符'
    }
    $capture | Add-Member -NotePropertyName workerSHA256 -NotePropertyValue (Get-FileHash -LiteralPath $driver).Hash.ToLowerInvariant()
    $capture | Add-Member -NotePropertyName runtimeSHA256 -NotePropertyValue $verified.checksum
    $capture | Add-Member -NotePropertyName checked -NotePropertyValue ([DateTimeOffset]::UtcNow.ToString('o'))
    $capture | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $out $msaa) -Encoding utf8
    $checks.msaaConfirmed = $capture.confirmed
    $checks.firstPaintSkips = $capture.staleSkips
    $hashes[$msaa] = (Get-FileHash -LiteralPath (Join-Path $out $msaa)).Hash.ToLowerInvariant()
    Write-Output "PASS Windows accessibility, 3 identical messages, 3 replies, 3 retries"
    $result = & $DotNet $visibleRunner --capacity
    if ($LASTEXITCODE) { throw '24 人会话测试失败' }
    $summary = $result | ConvertFrom-Json
    if ($summary.simultaneous -ne 24 -or $summary.received -ne 384 -or $summary.confirmed -ne $summary.received -or
        $summary.clicks -ne $summary.received -or $summary.keyboardBatches -ne $summary.received) {
        throw '24 人会话测试统计不匹配'
    }
    $summary | Add-Member -NotePropertyName workerSHA256 -NotePropertyValue (Get-FileHash -LiteralPath $driver).Hash.ToLowerInvariant()
    $summary | Add-Member -NotePropertyName runtimeSHA256 -NotePropertyValue $verified.checksum
    $summary | Add-Member -NotePropertyName checked -NotePropertyValue ([DateTimeOffset]::UtcNow.ToString('o'))
    $summary | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $out $capacity) -Encoding utf8
    $checks.capacityConfirmed = $summary.confirmed
    $hashes[$capacity] = (Get-FileHash -LiteralPath (Join-Path $out $capacity)).Hash.ToLowerInvariant()
    Write-Output "PASS 24 synthetic senders, $($summary.confirmed) verified replies"
    Invoke-DslPreviewCase 'webui.json' @('tests/windows-e2e/webui.mjs')
    Invoke-DslPreviewCase 'console-flow.json' @('tests/windows-e2e/console-flow.mjs')
    Invoke-DslPreviewCase 'current-packaged-desktop.json' @('tests/windows-e2e/desktop-server.mjs','--stress')
    $desktop = Get-Content -LiteralPath (Join-Path $out 'current-packaged-desktop.json') -Raw | ConvertFrom-Json
    if (!$desktop.packaged -or $desktop.workerSHA256 -ne $summary.workerSHA256 -or $desktop.deferredScenarioReplies -ne 3 -or
        $desktop.localDeferredScenarioReplies -ne 2 -or $desktop.staleTranscriptReplies -ne 1) {
        throw '未完成同版桌面收发和延迟回复验证'
    }
    $reentry = 'current-packaged-reentry.json'
    Invoke-DslPreviewCase $reentry @('tests/windows-e2e/desktop-server.mjs','--reentry')
    $back = Get-Content -LiteralPath (Join-Path $out $reentry) -Raw | ConvertFrom-Json
    if (!$back.isolated -or !$back.packaged -or !$back.syntheticWindow -or $back.version -ne $version -or
        $back.workerSHA256 -ne $summary.workerSHA256 -or
        $back.coreSHA256 -ne (Get-FileHash -LiteralPath (Join-Path $env:DSL_PACKAGE 'dist/server.cjs')).Hash -or
        $back.nodeSHA256 -ne (Get-FileHash -LiteralPath (Join-Path $env:DSL_PACKAGE 'runtime/node.exe')).Hash -or
        $back.passed.Count -ne 6 -or $back.restarts -ne 5 -or $back.switches -lt 3 -or
        $back.received -ne 11 -or $back.ignored -ne 2 -or $back.testReplies -ne 6 -or
        $back.manualReplies -ne 3 -or $back.pending -ne 0 -or $back.inputs -ne 9 -or $back.clicks -ne 9 -or
        ($back.preflights.mode -join ',') -ne 'blocked,partial,ready' -or
        ($back.preflights.writable -join ',') -ne '0,2,3' -or ($back.preflights.exit -join ',') -ne '2,0,0') {
        throw '重启后恢复联系人验收未完成，或运行包与报告不匹配'
    }
    $guard = @(& node --test --test-reporter=spec tests/windows-e2e/exit-probes.test.mjs)
    if ($LASTEXITCODE -or ($guard -join [Environment]::NewLine) -notmatch '(?m)^[^a-zA-Z]*pass\s+(\d+)\s*$') {
        $guard | Write-Host
        throw '退出恢复报告复核未完成'
    }
    $checks.exitProbeChecks = [int]$Matches[1]
    if ($checks.exitProbeChecks -lt 28) {throw '缺少退出时序和重启防重反例'}
    Invoke-DslPreviewCase 'current-packaged-exit-race.json' @('tests/windows-e2e/desktop-server.mjs','--exit-race')
    $deliveryChecks = @(& node --test --test-reporter=spec tests/windows-e2e/check-delivery.test.mjs)
    if ($LASTEXITCODE -or ($deliveryChecks -join [Environment]::NewLine) -notmatch '(?m)^[^a-zA-Z]*pass\s+(\d+)\s*$') {
        $deliveryChecks | Write-Host
        throw '只读收发核对工具回归未完成'
    }
    $checks.deliveryChecksPassed = [int]$Matches[1]
    if ($checks.deliveryChecksPassed -lt 31) {throw '缺少只读核对的收件人、切回或重启反例'}
    $deliveryReport = 'current-packaged-receipts.json'
    Invoke-DslPreviewCase $deliveryReport @('tests/windows-e2e/desktop-server.mjs','--receipt-check')
    $observed = Get-Content -LiteralPath (Join-Path $out $deliveryReport) -Raw | ConvertFrom-Json
    $v = $observed.verified
    if ($observed.version -ne $version -or !$observed.packaged -or !$observed.isolated -or !$observed.syntheticWindow -or
        $observed.workerSHA256 -ne $back.workerSHA256 -or $observed.coreSHA256 -ne $back.coreSHA256 -or
        $observed.nodeSHA256 -ne $back.nodeSHA256 -or $observed.nativeCaptures -le 0 -or
        $observed.checkerSHA256 -ne (Get-FileHash -LiteralPath 'scripts/check-delivery.mjs').Hash -or
        $observed.passed.Count -ne 2 -or $observed.result -ne 'pass' -or $observed.method -ne 'GET' -or
        $observed.inputs -ne 5 -or $observed.clicks -ne 5 -or $observed.restarts -ne 2 -or
        $observed.newRound -ne 1 -or $observed.ignored -ne 2 -or $v.result -ne 'restored' -or
        $v.switchedSenders -ne 2 -or $v.switches -lt 2 -or !$v.alternating -or
        $v.turns -ne 4 -or $v.matched -ne 4 -or $v.confirmed -ne 4 -or $v.received -ne 4) {
        throw '未核实同一版本的交替收发、切回与重启后原始回执'
    }
    $checks.deliveryCheckerSha256 = $observed.checkerSHA256
    # Confirm both the fast virtual window and a genuinely slow Windows
    # accessibility provider. The acknowledgement limit stays at 45 seconds.
    function Invoke-DslDelayedProbe([string]$Name,[string]$Metric,[int]$Delay,[bool]$Native) {
        $slowTag = 'qa-' + [guid]::NewGuid().ToString('N')
        $flags=@('--tag',$slowTag,'--slow-pane',$Delay,'--rounds','2','--restart','0')
        if ($Native) {$flags+='--msaa'}
        & node tests/windows-e2e/desktop-endurance.mjs @flags
        if ($LASTEXITCODE) { throw "六人切换后加载延迟复测失败 $slowTag" }
        $sourceReport = Join-Path $root "artifacts/tests/endurance-$slowTag.json"
        $lag = Get-Content -LiteralPath $sourceReport -Raw | ConvertFrom-Json
        if ($lag.suite -ne 'six-sender delayed history probe' -or $lag.result -ne 'pass' -or $lag.errors.Count -or
            !$lag.isolated -or !$lag.packaged -or !$lag.syntheticWindow -or $lag.version -ne $version -or
            $lag.workerSHA256 -ne $back.workerSHA256 -or $lag.nodeSHA256 -ne $back.nodeSHA256 -or
            $lag.coreSHA256 -ne $back.coreSHA256 -or $lag.staleFrameDelayMs -ne $Delay -or
            [bool]$lag.nativeMsaa -ne [bool]$Native -or
            ($Native -and ($lag.msaa.captures -lt 60 -or $lag.msaa.objects -le $lag.msaa.captures -or
                $lag.msaa.staleSkips -lt 1 -or $lag.msaa.staleSkips -gt 5 * $lag.switches)) -or
            $lag.completed -ne 2 -or $lag.recoveries.slowHistory -ne 2 -or $lag.dualLayoutRounds -ne 2 -or
            $lag.maxActionWaitMs -le 0 -or $lag.maxActionWaitMs -ge 45000 -or $lag.switches -lt 10 -or
            $lag.onebot -ne 12 -or $lag.received -ne 12 -or $lag.confirmed -ne 12 -or $lag.clicks -ne 12 -or
            $lag.keyboardBatches -ne 12 -or $lag.duplicateIncoming -ne 0 -or $lag.remainingDraftMarkers -ne 0 -or
            !$lag.verifiedStorage -or [DateTimeOffset]$lag.started -lt $start.AddSeconds(-1)) {
            throw "六人切换后加载延迟的收发、重复或数据库检查不符 $slowTag"
        }
        if ($Native) {
            $frames = $lag.msaa.skipsByFrame
            if ($frames -isnot [array] -or $frames.Count -ne 5 -or
                @($frames | Where-Object { ($_ -isnot [long] -and $_ -isnot [int]) -or $_ -lt 0 -or $_ -gt $lag.switches }).Count -or
                ($frames | Measure-Object -Sum).Sum -ne $lag.msaa.staleSkips -or $frames[0] -lt 1) {
                throw 'Inconsistent stale-frame counts after selecting a conversation'
            }
        }
        $delayedReport = Join-Path $out $Name
        Move-Item -LiteralPath $sourceReport -Destination $delayedReport -Force
        $checks[$Metric] = $lag.confirmed
        $hashes[$Name] = (Get-FileHash -LiteralPath $delayedReport).Hash.ToLowerInvariant()
        Write-Output "PASS two delayed six-sender batches ($Delay ms, Windows MSAA=$Native), confirmed $($lag.confirmed), longest wait $($lag.maxActionWaitMs) ms"
    }
    Invoke-DslDelayedProbe 'current-packaged-delayed.json' 'delayedReplies' 220 $false
    Invoke-DslDelayedProbe 'current-packaged-slow-msaa.json' 'delayedNativeReplies' 550 $true

    # Start the built-in executable from the actual extracted ZIP. Keep only
    # the synthetic verification data. Its screenshots stay in the temp area.
    $selfName='current-packaged-switch-check.json'
    $selfFolder=Join-Path $workspace 'switch-preview'
    & node tests/windows-e2e/switch-check.mjs $env:DSL_PACKAGE $selfFolder
    if ($LASTEXITCODE){throw '运行包内置三人自检失败'}
    $selfPath=Join-Path $selfFolder 'switch-check.json'
    $self=Get-Content -LiteralPath $selfPath -Raw|ConvertFrom-Json
    if ($self.result -ne 'pass' -or !$self.isolated -or !$self.bundled -or $self.version -ne $version -or
        $self.driverSHA256 -ne $back.workerSHA256 -or $self.coreSHA256 -ne $back.coreSHA256 -or
        $self.binarySHA256 -ne (Get-FileHash -LiteralPath (Join-Path $env:DSL_PACKAGE 'DouShanLuma.Check.exe')).Hash -or
        $self.identitySHA256 -ne (Get-FileHash -LiteralPath (Join-Path $env:DSL_PACKAGE 'runtime/identity.json')).Hash -or
        $self.widths -lt 12 -or $self.externalRequests -ne 0 -or $self.browserDownloads -ne 2 -or
        ($self.runs.confirmed -join ',') -ne '6,6' -or ($self.runs.ignored -join ',') -ne '2,2') {
        throw '内置三人自检未完整验证'
    }
    $checks.bundledSelfCheck=$self.runs.Count
    $hashes[$selfName]=(Get-FileHash -LiteralPath $selfPath).Hash.ToLowerInvariant()
    Copy-Item -LiteralPath $selfPath -Destination (Join-Path $out $selfName) -Force
    if (!$VisibleOnly) {
        Invoke-DslPreviewCase 'current-packaged-burst.json' @('tests/windows-e2e/run.mjs','--burst-only')
        Invoke-DslPreviewCase 'current-packaged-windows.json' @('tests/windows-e2e/run.mjs','--newest-first')
        $uia=Get-Content -LiteralPath (Join-Path $out 'current-packaged-windows.json') -Raw | ConvertFrom-Json
        if (!$uia.uncertainReported -or $uia.restartResults -ne 2 -or $uia.disconnectRecovery) {
            throw '未完成重启前后的 OneBot 操作结果核对'
        }
        $checks.restartActionResults=$uia.restartResults
    }
    if ($WithAstrBot) {
        if (!$VisibleOnly) {
            Invoke-DslPreviewCase 'packaged-astrbot.json' @('tests/windows-e2e/run.mjs','--astrbot')
        }
        $visibleBot = 'current-packaged-visible-astrbot.json'
        Invoke-DslPreviewCase $visibleBot @('tests/windows-e2e/desktop-server.mjs','--visible-astrbot')
        $reply = Get-Content -LiteralPath (Join-Path $out $visibleBot) -Raw | ConvertFrom-Json
        if (!$reply.isolated -or !$reply.packaged -or !$reply.syntheticWindow -or $reply.version -ne $version -or
            $reply.workerSHA256 -ne $back.workerSHA256 -or $reply.coreSHA256 -ne $back.coreSHA256 -or
            $reply.nodeSHA256 -ne $back.nodeSHA256 -or $reply.passed.Count -ne 6 -or
            $reply.senders -ne 3 -or $reply.restarts -ne 2 -or $reply.switches -lt 3 -or
            ($reply.writesBeforeRestart.confirmed -join ',') -ne '3,6' -or
            ($reply.writesBeforeRestart.remaining -join ',') -ne '0,0' -or
            ($reply.writesBeforeRestart.waitMs -join ',') -ne '0,0' -or
            $reply.inputs -ne 6 -or $reply.clicks -ne 6 -or $reply.received -ne 6 -or $reply.uniqueReceipts -ne 6 -or
            $reply.modelCalls -ne 6 -or $reply.completionTokens -lt 6 -or ($reply.repliesPerSender -join ',') -ne '2,2,2' -or
            $reply.flat -lt 3 -or $reply.wrapped -lt 3 -or $reply.nativeCaptures -lt ($reply.flat + $reply.wrapped) -or
            $reply.pending -ne 0 -or $reply.working -ne 0 -or $reply.unknown -ne 0) {
            throw '未完成指定私聊的本地 AstrBot 回复、重启与原生窗口校验'
        }
        if ([version]$version -ge [version]'0.4.8') {
            $recovery='current-packaged-bot-recovery.json'
            Invoke-DslPreviewCase $recovery @('tests/windows-e2e/desktop-server.mjs','--visible-astrbot','--model-burst')
            $result=& .\scripts\Verify-BotRecovery.ps1 -Archive $archive -Report (Join-Path $out $recovery) | ConvertFrom-Json
            if ($result.result -ne 'verified' -or $result.reportSha256 -ne $hashes[$recovery]) {throw 'AstrBot 断线恢复报告不完整'}
            $checks.botRecoveryReplies=$result.modelCalls
        }
    }
    if ($ExtendedSwitches) {
        # Retain the two short probes unchanged. These use fresh workspaces,
        # a fixed acknowledgement deadline and a real restart after batch six.
        function Invoke-DslSwitchSeries([string]$Name,[string[]]$Options,[int]$Rounds=12,[int]$Restart=6) {
            $seriesTag = 'series-' + [guid]::NewGuid().ToString('N')
            & node tests/windows-e2e/desktop-endurance.mjs --tag $seriesTag --rounds $Rounds --restart $Restart @Options
            if ($LASTEXITCODE) { throw "六人连续收发测试失败 $seriesTag" }
            $file = Join-Path $root "artifacts/tests/endurance-$seriesTag.json"
            $series = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
            if ([DateTimeOffset]$series.started -lt $start.AddSeconds(-1)) {throw "报告时间不符 $seriesTag"}
            $hashes[$Name] = (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
            Move-Item -LiteralPath $file -Destination (Join-Path $out $Name) -Force
        }
        Invoke-DslSwitchSeries 'current-packaged-long-msaa.json' @('--msaa','--slow-pane','550')
        Invoke-DslSwitchSeries 'current-packaged-keep-pane.json' @('--keep-pane','--slow-pane','180')
        Invoke-DslSwitchSeries 'current-packaged-slow-title.json' @('--msaa','--slow-title','360') 4 2
        $pair = & node scripts/switch-probes.mjs $out | ConvertFrom-Json
        if ($LASTEXITCODE -or $pair.version -ne $version -or $pair.native.confirmed -ne 72 -or
            $pair.kept.confirmed -ne 72 -or $pair.title.confirmed -ne 24) {throw '长时间慢加载和无人操作收发结果不完整'}
        $invalid = & node tests/windows-e2e/verify-switch-probes.mjs $out | ConvertFrom-Json
        if ($LASTEXITCODE -or !$invalid.unchanged -or $invalid.rejected.Count -ne 37) {
            throw '扩展收发报告的反例复核失败'
        }
        $checks.invalidSwitchProbesRejected = $invalid.rejected.Count
        $checks.delayedTitleReplies = $pair.title.confirmed
        $checks.skippedStaleFrames = $pair.native.staleSkips
        Write-Output "PASS 4 slow-title test sessions (all six messages read within $($pair.title.longestInboundMs) ms)"
        $checks.longSwitchReplies = $pair.native.confirmed
        $checks.idleSwitchReplies = $pair.kept.confirmed
        Write-Output "PASS 12 delayed MSAA batches (max $($pair.native.longestMs) ms) and 12 unattended batches (first in $($pair.kept.medianFirstMs) ms median)"
    }
    $checks.astrbot = [bool]($WithAstrBot -and !$VisibleOnly)
    $checks.visibleAstrbot = [bool]$WithAstrBot
    $probeMode = if ($WithAstrBot) { '--bot' } else { '--core' }
    $exits = & node scripts/exit-probes.mjs $out $probeMode | ConvertFrom-Json
    if ($LASTEXITCODE -or $exits.version -ne $version -or $exits.confirmed -ne 3 -or
        $exits.botExits -ne (3 * [int][bool]$WithAstrBot)) {throw '退出回执验证不完整'}
    $checks.exitRaceConfirmed = $exits.confirmed
    $checks.cleanBotExits = $exits.botExits
    Write-Output "PASS Windows exit during send ($($exits.normalMs) ms to settle, $($exits.timedOutMs) ms to defer)"
    if ((Get-FileHash -LiteralPath $archive).Hash -ne $verified.checksum) { throw '验证期间运行包已变化' }
    [ordered]@{
        version = $version
        startedUtc = $start.ToString('o')
        checkedUtc = [DateTimeOffset]::UtcNow.ToString('o')
        scope = 'Exact extracted ZIP. Isolated synthetic contacts. No official account access or message sends.'
        visibleOnly = [bool]$VisibleOnly
        runtimeSha256 = $verified.checksum
        checks = $checks
        reports = $hashes
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $out $validationName) -Encoding utf8
    $scope = if ($VisibleOnly) { 'Windows visible chat only' } else { 'Windows' }
    Write-Output "PASS $scope $version $($verified.checksum)"
} finally {
    foreach ($key in $old.Keys) { [Environment]::SetEnvironmentVariable($key,$old[$key],'Process') }
    Pop-Location
    if (Test-Path -LiteralPath $workspace) {
        $actual = (Resolve-Path -LiteralPath $workspace).Path
        $dir = Get-Item -LiteralPath $actual -Force
        if ($dir.Name -ne $folderName -or $actual -ne [IO.Path]::GetFullPath((Join-Path $tempRoot $folderName)) -or
            $dir.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw '验证目录路径发生变化，已保留供检查'
        }
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
