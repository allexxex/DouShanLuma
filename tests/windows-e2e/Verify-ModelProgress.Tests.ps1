# Work only on one fixed, isolated progress snapshot. The active writer
# replaces the original file after every batch, so read it exactly once.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Report,
    [string]$Archive=(Join-Path $PSScriptRoot '../../artifacts/DouShanLuma-win-x64-preview.zip')
)
$ErrorActionPreference='Stop'
$source=Get-Content -LiteralPath $Report -Raw
$check=Join-Path $PSScriptRoot '../../scripts/Verify-Endurance.ps1'
$folder=[IO.Directory]::CreateTempSubdirectory('dsl-progress-').FullName
$file=Join-Path $folder 'astrbot-check-model.json.progress.json'
$options=@{Tag='check';AllowRunning=$true;WithMsaa=$true;WithNative=$true;WithModel=$true;Reports=$folder;Archive=$Archive}
$rejected=[Collections.Generic.List[string]]::new()
function Test-DslProgressError([string]$Name,[scriptblock]$Edit,[string]$Expected) {
    $r=$source|ConvertFrom-Json
    & $Edit $r
    $r|ConvertTo-Json -Depth 8|Set-Content -LiteralPath $file -Encoding utf8
    try {$null=& $check @options}
    catch {
        if (!$_.Exception.Message.StartsWith($Expected,[StringComparison]::Ordinal)) {throw}
        $rejected.Add($Name)
        return
    }
    throw "Invalid progress accepted: $Name"
}
try {
    $fresh=& $check @options|ConvertFrom-Json
    if ($fresh.result -ne 'incomplete' -or $fresh.modelProgress -or $fresh.modelSoak) {throw 'Absent report counted'}
    $first=$source | ConvertFrom-Json
    foreach ($key in 'completed','received','modelCalls','inputs','clicks','uniqueReceipts','distinctJobs','hiddenRounds',
        'minimizedRounds','burstRounds','heldWhileMissing','confirmedWhileMissing','restarts') { $first.$key=0 }
    $first|ConvertTo-Json -Depth 8|Set-Content -LiteralPath $file -Encoding utf8
    $waiting=& $check @options|ConvertFrom-Json
    if ($waiting.result -ne 'incomplete' -or $waiting.modelProgress -or $waiting.modelSoak) {throw 'Empty batch counted'}
    [IO.File]::WriteAllText($file,$source)
    $control=& $check @options|ConvertFrom-Json
    $n=($source|ConvertFrom-Json).uniqueReceipts
    if ($control.result -ne 'incomplete' -or $control.modelSoak -or $control.modelProgress.state -ne 'running' -or
        $control.modelProgress.confirmed -ne $n -or $control.completedSyntheticReplies -ne 0 -or
        @($control.reports.PSObject.Properties).Count -ne 0) {throw 'Progress counted as a completed report'}
    Test-DslProgressError 'non-simulation' {param($r) $r.isolated=$false} 'Unverified model'
    Test-DslProgressError 'desktop mismatch' {param($r) $r.syntheticWindow='true'} 'Unverified model'
    Test-DslProgressError 'changed version' {param($r) $r.version='0.0.0'} '验收版本'
    Test-DslProgressError 'changed core' {param($r) $r.coreSHA256='changed'} '运行包内'
    Test-DslProgressError 'partial success' {param($r) $r.result='pass'} 'Wrong model'
    Test-DslProgressError 'extra click' {param($r) $r.clicks++} 'Mismatched model'
    Test-DslProgressError 'repeated receipt' {param($r) $r.uniqueReceipts--} 'Mismatched model'
    Test-DslProgressError 'fraction' {param($r) $r.inputs=1.5} 'Invalid model'
    Test-DslProgressError 'missing batch' {param($r) $r.burstRounds++} 'Incomplete model'
    Test-DslProgressError 'time' {param($r) $r.wallSeconds+=10} 'Incomplete model'
    Test-DslProgressError 'unknown' {param($r) $r.unknown=1} 'Incomplete model'
    Test-DslProgressError 'fake restart' {param($r) $r.restarts++} 'Incomplete model'
    Test-DslProgressError 'lost hold' {param($r) $r.heldWhileMissing++} 'Incomplete model'
    [ordered]@{result='pass';version=$control.version;sampled=$n;correctlyIncomplete=$true;rejected=$rejected}|ConvertTo-Json -Depth 3
} finally {
    if (Test-Path -LiteralPath $file) {Remove-Item -LiteralPath $file}
    [IO.Directory]::Delete($folder,$false)
}
