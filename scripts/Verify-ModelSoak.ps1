# Verify completed, local-only AstrBot evidence. No network or desktop access.
[CmdletBinding()]
param(
    [string]$Archive=(Join-Path $PSScriptRoot '../artifacts/DouShanLuma-win-x64-preview.zip'),
    [string]$Report=(Join-Path $PSScriptRoot '../artifacts/tests/desktop-astrbot-soak.json'),
    [ValidateRange(0,86400)][int]$MinimumSeconds=0
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$proof=& (Join-Path $PSScriptRoot 'Read-ModelProof.ps1') -Archive $Archive -Report $Report `
    -Suite 'Three synthetic Windows chats with continuous local AstrBot and model'
$r=$proof.Data
if ($r.result -cne 'pass' -or $r.passed.Count -ne 2 -or
    $r.passed[0] -cne 'Authenticated real AstrBot on loopback WSS with three isolated visible chats' -or
    $r.passed[1] -cne 'Every locally generated reply matched its sender, trace, saved input and single desktop output through restart' -or
    $r.transport -cne 'wss, certificate chain and loopback IP SAN verified' -or
    $r.editor -cne 'Isolated WinForms HWND, native oleacc capture and simulated keyboard') {
    throw '机器人长测尚未完成或场景不同'
}
foreach ($key in 'isolated','packaged','syntheticWindow','verifiedHistory') {
    if ($r.$key -isnot [bool] -or !$r.$key) {throw "缺少隔离或历史核对记录 $key"}
}
$counts=@('senders','requestedRounds','requestedSeconds','interval','restartEvery','wallSeconds',
    'completed','burstRounds','hiddenRounds','minimizedRounds','heldWhileMissing','confirmedWhileMissing',
    'restarts','received','modelCalls','uniqueReceipts','distinctJobs','clicks','inputs','repliesContainingMarker',
    'completionTokens','pending','working','unknown','switches','flat','wrapped','nativeCaptures',
    'medianRoundMs','p95RoundMs','maxRoundMs','maxWorkerMB','maxServiceMB')
$supervised=[version]$proof.Version -ge [version]'0.4.10'
if ($supervised) {
    $counts+=@('normalExits','maxExitMs','exitChecks','exitReceiptReads','unwrittenTurns')
}
# Only a fixed, text-free summary can become part of a migration archive.
$known=$counts+@('suite','isolated','packaged','workerSHA256','syntheticWindow','editor','passed','coreSHA256',
    'nodeSHA256','transport','version','result','started','checked','repliesPerSender','verifiedHistory','finished')
if ($r.PSObject.Properties.Name | Where-Object {$_ -cnotin $known}) {throw '报告包含额外字段'}
foreach ($key in $counts) {
    if (($r.$key -isnot [long] -and $r.$key -isnot [int]) -or $r.$key -lt 0) {throw "无效计数 $key"}
}
$n=$r.completed
if ($n -lt 6 -or $n -gt 5000 -or $r.restartEvery -gt 5000 -or $r.interval -gt 900 -or
    $r.requestedSeconds -gt 86400 -or $r.requestedSeconds -lt $MinimumSeconds -or
    ($r.requestedSeconds -eq 0) -eq ($r.requestedRounds -eq 0) -or
    ($r.requestedRounds -and $n -ne $r.requestedRounds) -or
    ($r.requestedSeconds -and ($r.interval -lt 20 -or $r.wallSeconds -lt $r.requestedSeconds))) {
    throw '测试模式、轮数或时长与计划不符'
}
$began=[DateTimeOffset]$r.started
$checked=[DateTimeOffset]$r.checked
$finished=[DateTimeOffset]$r.finished
if ($checked -le $began -or $finished -lt $checked -or
    [math]::Floor(($checked-$began).TotalSeconds) -ne $r.wallSeconds -or
    $r.wallSeconds -lt (($n-1)*$r.interval) -or $r.maxRoundMs -gt ($checked-$began).TotalMilliseconds -or
    $r.medianRoundMs -lt 1 -or $r.p95RoundMs -lt $r.medianRoundMs -or $r.maxRoundMs -lt $r.p95RoundMs) {
    throw '记录的等待时间与轮次不符'
}
# Even-indexed hidden/minimized batches never coincide with the two-message
# bursts. One final restart is mandatory even without periodic restarts.
$bursts=[int][math]::Floor(($n+2)/4)
$hidden=[int][math]::Floor(($n+3)/6)
$minimized=[int][math]::Floor(($n+1)/6)
$restarts=1
if ($r.restartEvery) {$restarts+=[int][math]::Floor(($n-1)/$r.restartEvery)}
$perSender=$n+$bursts
$all=$perSender*3
$expected=@{
    senders=3;restarts=$restarts;burstRounds=$bursts;hiddenRounds=$hidden;minimizedRounds=$minimized
    heldWhileMissing=$hidden;confirmedWhileMissing=($hidden*2)
    received=$all;modelCalls=$all;uniqueReceipts=$all;distinctJobs=$all;clicks=$all;inputs=$all
    pending=0;working=0;unknown=0
}
if ($supervised) {
    $expected.normalExits=$restarts+1
    $expected.exitChecks=$restarts+1
    $expected.unwrittenTurns=0
    $expected.exitReceiptReads=2*$all
    for ($i=1; $i -lt $restarts; $i++) {
        $rounds=$r.restartEvery*$i
        $expected.exitReceiptReads+=3*($rounds+[int][math]::Floor(($rounds+2)/4))
    }
    if ($r.maxExitMs -lt 1 -or $r.maxExitMs -ge 3500) {throw '托盘退出用时超出范围'}
}
foreach ($key in $expected.Keys) {
    if ($r.$key -ne $expected[$key]) {throw "收发验证计数不符 $key"}
}
if ($r.repliesPerSender -isnot [array] -or $r.repliesPerSender.Count -ne 3) {throw '发信人数不同'}
foreach ($count in $r.repliesPerSender) {
    if (($count -isnot [long] -and $count -isnot [int]) -or $count -ne $perSender) {throw '各会话回复数不符'}
}
if ($r.completionTokens -lt $all -or $r.repliesContainingMarker -gt $all -or
    $r.switches -lt $n -or $r.flat -le $restarts -or $r.wrapped -le $restarts -or
    $r.nativeCaptures -lt ($r.flat+$r.wrapped) -or $r.maxWorkerMB -lt 1 -or $r.maxServiceMB -lt 1) {
    throw '模型输出或原生窗口记录不足'
}
$verified=[ordered]@{
    result='verified';version=$proof.Version;runtimeSha256=$proof.RuntimeSha256;reportSha256=$proof.ReportSha256
    completed=$n;wallSeconds=$r.wallSeconds;restarts=$restarts;modelCalls=$all;repliesPerSender=$r.repliesPerSender
    repliesContainingMarker=$r.repliesContainingMarker;hiddenRounds=$hidden;minimizedRounds=$minimized
    realContacts=$false
}
if ($supervised) {
    foreach ($key in 'normalExits','maxExitMs','exitChecks','exitReceiptReads','unwrittenTurns') {
        $verified[$key]=$r.$key
    }
}
$verified | ConvertTo-Json -Compress
