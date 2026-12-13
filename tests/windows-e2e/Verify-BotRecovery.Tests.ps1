[CmdletBinding()]
param(
    [string]$Archive=(Join-Path $PSScriptRoot '../../artifacts/DouShanLuma-win-x64-preview.zip'),
    [string]$Report=(Join-Path $PSScriptRoot '../../artifacts/tests/current-packaged-bot-recovery.json')
)
$ErrorActionPreference='Stop'
$check=Join-Path $PSScriptRoot '../../scripts/Verify-BotRecovery.ps1'
$baseline=& $check -Archive $Archive -Report $Report | ConvertFrom-Json
if ($baseline.result -ne 'verified' -or $baseline.realContacts -ne $false) {throw '请先完成本地机器人测试'}
$refused=[Collections.Generic.List[string]]::new()
$trial=[IO.Path]::GetTempFileName()
function Test-BotRecoveryEvidence([string]$Case,[scriptblock]$Change,[string]$Reason) {
    $r=Get-Content -LiteralPath $Report -Raw|ConvertFrom-Json
    & $Change $r
    $r|ConvertTo-Json -Depth 8|Set-Content -LiteralPath $trial -Encoding utf8
    try { $null=& $check -Archive $Archive -Report $trial }
    catch {
        if (!$_.Exception.Message.Contains($Reason)) {throw}
        $refused.Add($Case)
        return
    }
    throw "无效报告仍被接受 $Case"
}
try {
    Test-BotRecoveryEvidence 'worker mismatch' {param($r) $r.workerSHA256='0'} '运行包内的组件'
    Test-BotRecoveryEvidence 'unexpected source' {param($r) $r.syntheticWindow=$false} '缺少隔离'
    Test-BotRecoveryEvidence 'no restart' {param($r) $r.restarts=0} '收发验证计数'
    Test-BotRecoveryEvidence 'identical model outputs' {param($r) $r.distinctOutputs=1} '收发验证计数'
    Test-BotRecoveryEvidence 'extra click' {param($r) $r.clicks++} '收发验证计数'
    Test-BotRecoveryEvidence 'kept others waiting' {param($r) $r.otherRepliesDuringRecovery=0} '收发验证计数'
    Test-BotRecoveryEvidence 'missing receipt' {param($r) $r.uniqueReceipts--} '收发验证计数'
    Test-BotRecoveryEvidence 'string count' {param($r) $r.pending='0'} '收发验证计数'
    Test-BotRecoveryEvidence 'lost source' {param($r) $r.afterRestart[1].phases='sent,expired,sent,queued'} '过期或丢失'
    Test-BotRecoveryEvidence 'wrong order' {param($r) $r.afterRestart[1].phases='sent,queued,sent,queued'} '乱序'
    Test-BotRecoveryEvidence 'early release' {param($r) $r.resumedAfterMs=$r.waitAfterRestartMs-1} '等待恢复'
    Test-BotRecoveryEvidence 'arbitrary delay' {param($r) $r.waitAfterRestartMs=290000} '等待恢复'
    Test-BotRecoveryEvidence 'second input' {param($r) $r.hiddenAttempts=1} '收发验证计数'
    Test-BotRecoveryEvidence 'unverified identity' {param($r) $r.reusedDeferredReceipt=$false} '缺少隔离'
    Test-BotRecoveryEvidence 'crossed contacts' {param($r) $r.repliesPerSender=@(5,4,6)} '等待恢复'
    if ((Get-FileHash -LiteralPath $Report).Hash -ne $baseline.reportSha256) {throw '原始报告变化'}
    [ordered]@{version=$baseline.version;result='pass';rejected=$refused;unchanged=$true}|ConvertTo-Json -Depth 3
} finally {
    if ((Split-Path -Parent $trial) -ne [IO.Path]::GetTempPath().TrimEnd('\','/')) {throw '临时目录不匹配'}
    Remove-Item -LiteralPath $trial -Force
}
