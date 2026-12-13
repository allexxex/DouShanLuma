[CmdletBinding()]
param([ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Candidate)
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$check=Join-Path $root 'scripts/Verify-PortLab.ps1'
$release=Join-Path $root 'artifacts'
$scope=@{}
if ($Candidate){
    $release=Join-Path $release "candidates/$Candidate"
    $scope.Candidate=$Candidate
}
$report=Join-Path $release 'tests/port-lab-verified/port-lab.json'
$baseline=& $check @scope |ConvertFrom-Json
if ($baseline.result -ne 'verified') {throw '缺少正式联调验收记录'}
$refused=[Collections.Generic.List[string]]::new()
$trial=[IO.Path]::GetTempFileName()
function Test-PortLabReport([string]$Case,[scriptblock]$Mutate,[string]$Reason) {
    $r=Get-Content -LiteralPath $report -Raw|ConvertFrom-Json
    & $Mutate $r
    $r|ConvertTo-Json -Depth 8|Set-Content -LiteralPath $trial -Encoding utf8
    try { $null=& $check @scope -Report $trial }
    catch {
        if (!$_.Exception.Message.Contains($Reason)) {throw}
        $refused.Add($Case)
        return
    }
    throw "无效报告仍被接受 $Case"
}
try {
    Test-PortLabReport 'wrong runtime' {param($r) $r.runtime='x'} '联调测试记录'
    Test-PortLabReport 'unmatched client' {param($r) $r.launcherSha256='x'} '联调工具和测试版本'
    Test-PortLabReport 'unmatched worker' {param($r) $r.worker='x'} '联调工具和测试版本'
    Test-PortLabReport 'input duplicated' {param($r) $r.inputs++} '联调测试记录'
    Test-PortLabReport 'click duplicated' {param($r) $r.clicks++} '联调测试记录'
    Test-PortLabReport 'real network' {param($r) $r.external++} '联调测试记录'
    Test-PortLabReport 'missing restart' {param($r) $r.restarts--} '联调测试记录'
    Test-PortLabReport 'wrong recipient' {param($r) $r.receipts[5].uid=3} '缺少切回'
    Test-PortLabReport 'missing switch' {param($r) $r.receipts[2].openAtArrival=3} '缺少切回'
    Test-PortLabReport 'conflict not tested' {param($r) $r.blocked[-1].expected=202} '错误请求'
    Test-PortLabReport 'reused source' {param($r) $r.receipts[1].sourceId=$r.receipts[0].sourceId} '编号缺失'
    Test-PortLabReport 'reused task' {param($r) $r.receipts[3].jobId=$r.receipts[0].jobId} '编号缺失'
    Test-PortLabReport 'reused output' {param($r) $r.receipts[0].outgoingId=$r.receipts[2].outgoingId} '编号缺失'
    Test-PortLabReport 'unexpected payload' {param($r) $r.receipts[0]|Add-Member -NotePropertyName text -NotePropertyValue 'extra'} '非预期字段'
    if ((Get-FileHash -LiteralPath $report).Hash -ne $baseline.reportSha256) {throw '验收记录有变动'}
    [ordered]@{version=$baseline.version;result='pass';portLab=$baseline.portLabSha256;rejected=$refused;unchanged=$true}|ConvertTo-Json -Depth 3
} finally {
    if ((Split-Path -Parent $trial) -ne [IO.Path]::GetTempPath().TrimEnd('\','/')) {throw '临时目录不匹配'}
    Remove-Item -LiteralPath $trial -Force
}
