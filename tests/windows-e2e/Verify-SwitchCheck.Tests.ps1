# Mutate only a private copy of synthetic report data. No service calls.
[CmdletBinding()]
param([ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Candidate)
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$verify=Join-Path $root 'scripts/Verify-SwitchCheck.ps1'
$folder=Join-Path $root 'artifacts'
$options=@{}
if($Candidate){$options.Candidate=$Candidate; $folder=Join-Path $folder "candidates/$Candidate"}
$report=Join-Path $folder 'tests/switch-check-verified/switch-check.json'
$raw=Get-Content -LiteralPath $report -Raw
$control=& $verify @options | ConvertFrom-Json
if ($control.result -ne 'verified' -or $control.confirmed -ne 12) {throw 'Expected a verified control'}
$tmp=[IO.Path]::GetTempFileName()
$refusals=[Collections.Generic.List[string]]::new()
function Test-DslSwitchReport([string]$Test,[scriptblock]$Mutate,[string]$Reason){
    $sample=$raw | ConvertFrom-Json
    $null=& $Mutate $sample
    $sample|ConvertTo-Json -Depth 12|Set-Content -LiteralPath $tmp -Encoding utf8
    $detail=$null
    try {$null=& $verify @options -Report $tmp}
    catch {$detail=$_.Exception.Message}
    if (!$detail -or !$detail.Contains($Reason)){throw "Incorrect decision for $Test ($detail)"}
    $refusals.Add($Test)
}
try{
    Test-DslSwitchReport 'wrong executable' {param($r) $r.binarySHA256='x'} 'Windows 发行组件'
    Test-DslSwitchReport 'wrong core' {param($r) $r.coreSHA256='x'} 'Windows 发行组件'
    Test-DslSwitchReport 'another manifest' {param($r) $r.identitySHA256='x'} '自检清单'
    Test-DslSwitchReport 'two fast runs' {param($r) $r.runs[0].slow=$false} '收发次数'
    Test-DslSwitchReport 'extra input' {param($r) $r.runs[0].typed++} '收发次数'
    Test-DslSwitchReport 'second click' {param($r) $r.runs[1].clicks++} '收发次数'
    Test-DslSwitchReport 'unverified database' {param($r) $r.runs[1].verifiedStorage=$false} '收发次数'
    Test-DslSwitchReport 'wrong recipient' {param($r) $r.runs[0].receipts[2].uid=2} '联系人与轮次'
    Test-DslSwitchReport 'reused source' {param($r) $r.runs[1].receipts[3].sourceId=$r.runs[1].receipts[0].sourceId} '编号重复'
    Test-DslSwitchReport 'skipped restart' {param($r) $r.runs[0].steps[2].stage='first'} '自检阶段'
    Test-DslSwitchReport 'non-isolated input' {param($r) $r.runs[1].realKeyboard=$true} '收发次数'
    Test-DslSwitchReport 'failed download' {param($r) $r.browserDownloads=1} '自检验收报告'
    if ((Get-FileHash -LiteralPath $report).Hash -ne $control.reportSha256){throw 'Control data changed'}
    [ordered]@{version=$control.version; result='pass'; runtimeSha256=$control.runtimeSha256; rejected=$refusals; unchanged=$true}|ConvertTo-Json -Depth 3
}finally{
    if ((Split-Path $tmp -Parent) -ne [IO.Path]::GetTempPath().TrimEnd('\','/')){throw 'Unexpected temporary file'}
    Remove-Item -LiteralPath $tmp -Force
}
