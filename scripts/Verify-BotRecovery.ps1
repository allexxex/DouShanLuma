# Validate isolated model/desktop evidence without accessing either running service.
[CmdletBinding()]
param(
    [string]$Archive=(Join-Path $PSScriptRoot '../artifacts/DouShanLuma-win-x64-preview.zip'),
    [string]$Report=(Join-Path $PSScriptRoot '../artifacts/tests/current-packaged-bot-recovery.json')
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$proof=& (Join-Path $PSScriptRoot 'Read-ModelProof.ps1') -Archive $Archive -Report $Report `
    -Suite 'AstrBot bursts, deferred replies, empty restart and minimized Windows fixture'
$data=$proof.Data
foreach ($name in @('isolated','packaged','syntheticWindow','reusedDeferredReceipt','countdownUpdated')) {
    if ($data.$name -isnot [bool] -or !$data.$name) {throw "缺少隔离或恢复记录 $name"}
}
$expected=@{
    senders=3;restarts=2;received=15;modelCalls=15;distinctOutputs=15;uniqueReceipts=15;inputs=15;clicks=15
    completedWhileOtherMissing=6;queuedBehindFirst=2;otherRepliesDuringRecovery=2;queuedDuringRecovery=3
    hiddenAttempts=0;receivedAfterRestore=2;pending=0;working=0;unknown=0;recoveryPageWidths=4
}
foreach($name in $expected.Keys) {
    if ($data.$name -isnot [long] -and $data.$name -isnot [int] -or $data.$name -ne $expected[$name]) {throw "收发验证计数不符 $name"}
}
foreach ($name in @('completionTokens','switches','flat','wrapped','nativeCaptures','waitAfterRestartMs','resumedAfterMs')) {
    if ($data.$name -isnot [long] -and $data.$name -isnot [int]) {throw "时长或计数格式不符 $name"}
}
if ($data.passed.Count -ne 7 -or $data.switches -lt 3 -or ($data.repliesPerSender -join ',') -ne '5,5,5' -or
    $data.completionTokens -lt 15 -or $data.transport -ne 'wss, certificate chain and loopback IP SAN verified' -or
    $data.flat -lt 3 -or $data.wrapped -lt 3 -or $data.nativeCaptures -lt ($data.flat + $data.wrapped) -or
    $data.waitAfterRestartMs -le 0 -or $data.waitAfterRestartMs -gt 190000 -or
    $data.resumedAfterMs -lt $data.waitAfterRestartMs -or $data.afterRestart.Count -lt 2) {throw '机器人、桌面或等待恢复验证未通过'}
$previous=[DateTimeOffset]::MinValue
$finished=[DateTimeOffset]$data.finished
$index=0
$states=@{queued=0;issued=1;pending=2;working=3;sent=4}
foreach ($step in $data.afterRestart) {
    $time=[DateTimeOffset]$step.time
    $items=$step.phases.Split(',')
    if ($items.Count -ne 4 -or $time -lt $previous -or $time -gt $finished -or $items[0] -ne 'sent') {throw '恢复顺序或时间异常'}
    $previous=$time
    $sent=0
    foreach ($state in $items) {
        if (!$states.ContainsKey($state)) {throw '恢复期间有事件过期或丢失'}
        if ($state -eq 'sent') {$sent++}
    }
    if ($sent -lt $index -or $step.phases -notmatch '^sent(,sent)*(,(issued|pending|working))?(,queued)*$') {
        throw '恢复期间有消息乱序'
    }
    $index=$sent
}
if ($data.afterRestart[0].phases -ne 'sent,queued,queued,queued' -or $index -ne 4) {throw '缺少等待开始或按顺序完成的记录'}
[ordered]@{
    result='verified';version=$proof.Version;runtimeSha256=$proof.RuntimeSha256
    reportSha256=$proof.ReportSha256
    modelCalls=$data.modelCalls;resumedAfterMs=$data.resumedAfterMs;realContacts=$false
} | ConvertTo-Json -Compress
