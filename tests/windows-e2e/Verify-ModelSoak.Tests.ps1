[CmdletBinding()]
param(
    [string]$Archive=(Join-Path $PSScriptRoot '../../artifacts/DouShanLuma-win-x64-preview.zip'),
    [string]$Report=(Join-Path $PSScriptRoot '../../artifacts/tests/desktop-astrbot-soak.json')
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$verify=Join-Path $PSScriptRoot '../../scripts/Verify-ModelSoak.ps1'
$baseline=& $verify -Archive $Archive -Report $Report | ConvertFrom-Json
if ($baseline.result -ne 'verified' -or $baseline.realContacts -ne $false) {throw '请先完成本机模型长测'}
$refused=[Collections.Generic.List[string]]::new()
$trial=[IO.Path]::GetTempFileName()
function Test-ModelSoakChange([string]$Case,[scriptblock]$Change,[string]$Reason) {
    $r=Get-Content -LiteralPath $Report -Raw | ConvertFrom-Json
    & $Change $r
    $r|ConvertTo-Json -Depth 7|Set-Content -LiteralPath $trial -Encoding utf8
    try { $null=& $verify -Archive $Archive -Report $trial }
    catch {
        if (!$_.Exception.Message.Contains($Reason)) {throw}
        $refused.Add($Case)
        return
    }
    throw "错误记录仍然通过 $Case"
}
try {
    Test-ModelSoakChange 'wrong binary' {param($r) $r.workerSHA256='0'} '运行包内的组件'
    Test-ModelSoakChange 'wrong version' {param($r) $r.version='0.0.1'} '验收版本'
    Test-ModelSoakChange 'unexpected fields' {param($r) $r | Add-Member -NotePropertyName unexpected -NotePropertyValue 10} '额外字段'
    Test-ModelSoakChange 'unfinished' {param($r) $r.result='running'} '尚未完成'
    Test-ModelSoakChange 'missing native window' {param($r) $r.syntheticWindow=$false} '缺少隔离'
    Test-ModelSoakChange 'missing history' {param($r) $r.verifiedHistory=$false} '历史核对'
    Test-ModelSoakChange 'invalid number' {param($r) $r.completed='10'} '无效计数'
    Test-ModelSoakChange 'missing duration' {param($r) $r.requestedSeconds=0; $r.requestedRounds=0} '计划不符'
    Test-ModelSoakChange 'impossible elapsed time' {param($r) $r.wallSeconds++} '等待时间'
    Test-ModelSoakChange 'missing restart' {param($r) $r.restarts--} '收发验证计数'
    Test-ModelSoakChange 'extra send' {param($r) $r.clicks++} '收发验证计数'
    Test-ModelSoakChange 'missing job' {param($r) $r.distinctJobs--} '收发验证计数'
    Test-ModelSoakChange 'duplicate receipt' {param($r) $r.uniqueReceipts--} '收发验证计数'
    Test-ModelSoakChange 'extra model call' {param($r) $r.modelCalls++} '收发验证计数'
    Test-ModelSoakChange 'skipped hidden sender' {param($r) $r.heldWhileMissing--} '收发验证计数'
    Test-ModelSoakChange 'blocked other senders' {param($r) $r.confirmedWhileMissing--} '收发验证计数'
    Test-ModelSoakChange 'skipped minimization' {param($r) $r.minimizedRounds--} '收发验证计数'
    Test-ModelSoakChange 'unknown result' {param($r) $r.unknown++} '收发验证计数'
    Test-ModelSoakChange 'crossed senders' {param($r) $r.repliesPerSender[0]--; $r.repliesPerSender[1]++} '各会话'
    Test-ModelSoakChange 'no model output' {param($r) $r.completionTokens=0} '模型输出'
    Test-ModelSoakChange 'insufficient frames' {param($r) $r.nativeCaptures=1} '原生窗口'
    if ([version]$baseline.version -ge [version]'0.4.10') {
        Test-ModelSoakChange 'forced shutdown' {param($r) $r.normalExits--} '收发验证计数'
        Test-ModelSoakChange 'shutdown overrun' {param($r) $r.maxExitMs=3500} '托盘退出用时'
        Test-ModelSoakChange 'missing post-exit check' {param($r) $r.exitChecks--} '收发验证计数'
        Test-ModelSoakChange 'wrong post-exit read total' {param($r) $r.exitReceiptReads--} '收发验证计数'
        Test-ModelSoakChange 'pending action result' {param($r) $r.unwrittenTurns=1} '收发验证计数'
    }
    if ((Get-FileHash -LiteralPath $Report).Hash -ne $baseline.reportSha256) {throw '原报告发生变化'}
    [ordered]@{result='pass';version=$baseline.version;rejected=$refused;unchanged=$true}|ConvertTo-Json -Compress
} finally {Remove-Item -LiteralPath $trial -Force}
