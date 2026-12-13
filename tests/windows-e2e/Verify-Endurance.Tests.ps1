# Regression tests for the endurance verifier. Use disposable copies of a
# completed four-boundary run with optional matching local observation. Never edit the source.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Tag,
    [switch]$SyntheticOnly,
    [switch]$WithMsaa,
    [ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$NativeTag,
    [string]$Archive = (Join-Path $PSScriptRoot '../../artifacts/DouShanLuma-win-x64-preview.zip'),
    [string]$Reports = (Join-Path $PSScriptRoot '../../artifacts/tests')
)
$ErrorActionPreference='Stop'
$verifier = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../scripts/Verify-Endurance.ps1')).Path
$original=@{
    cuts = Get-Content -LiteralPath (Join-Path $Reports "endurance-$Tag-cuts.json") -Raw
}
if ($WithMsaa) {
    $original.msaa=Get-Content -LiteralPath (Join-Path $Reports "endurance-$Tag-msaa.json") -Raw
    $msaa=$original.msaa | ConvertFrom-Json
    if ($msaa.result -ne 'pass' -or [version]$msaa.version -lt [version]'0.4.11') {
        throw 'A completed 0.4.11 or newer MSAA run is required'
    }
}
if (!$SyntheticOnly){$original.live=Get-Content -LiteralPath (Join-Path $Reports "watch-$Tag-live.json") -Raw}
if (($original.cuts | ConvertFrom-Json).result -ne 'pass') {throw 'A completed cuts report is required'}
if ($NativeTag) {
    $original.native=Get-Content -LiteralPath (Join-Path $Reports "native-$NativeTag.json") -Raw
    $native=$original.native | ConvertFrom-Json
    if ($native.result -ne 'pass' -or $native.trayRestarts -lt 1 -or !$native.checkedReceiptIds) {
        throw 'A completed native ID run with at least one restart is required'
    }
}
$temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$name='dsl-check-' + [guid]::NewGuid().ToString('N')
$folder=[IO.Directory]::CreateDirectory((Join-Path $temp $name)).FullName
$paths=@{ cuts=(Join-Path $folder 'endurance-check-cuts.json') }
if (!$SyntheticOnly){$paths.live=Join-Path $folder 'watch-check-live.json'}
$options=@{Tag='check'; Archive=$Archive; Reports=$folder; AllowRunning=$true; WithLocalHealth=(!$SyntheticOnly)}
if ($NativeTag) {
    $paths.native=Join-Path $folder 'native-check.json'
    $options.WithNative=$true
}
if ($WithMsaa) {
    $paths.msaa=Join-Path $folder 'endurance-check-msaa.json'
    $options.WithMsaa=$true
}
$rejected=[Collections.Generic.List[string]]::new()
function Test-DslInvalidReport([string]$Label,[string]$Source,[scriptblock]$Change,[string]$Expected) {
    $copy=$original[$Source] | ConvertFrom-Json
    $null=& $Change $copy
    $copy | ConvertTo-Json -Depth 18 | Set-Content -LiteralPath $paths[$Source] -Encoding utf8
    $problem=$null
    try { $null=& $verifier @options }
    catch { $problem=$_.Exception.Message }
    finally { [IO.File]::WriteAllText($paths[$Source],$original[$Source]) }
    if (!$problem -or !$problem.StartsWith($Expected,[StringComparison]::Ordinal)) {
        throw "Unexpected verdict for $Label ($problem)"
    }
    $rejected.Add($Label)
}

try {
    foreach ($key in $paths.Keys) { [IO.File]::WriteAllText($paths[$key],$original[$key]) }
    $accepted=& $verifier @options | ConvertFrom-Json
    if ($accepted.result -ne 'incomplete' -or $accepted.runs.cuts.state -ne 'pass' -or
        ($SyntheticOnly -and ($null -ne $accepted.localHealth -or $accepted.observedLocalHealth -or $accepted.reports.'watch-check-live.json')) -or
        (!$SyntheticOnly -and (!$accepted.localHealth.samples -or !$accepted.observedLocalHealth)) -or $accepted.runs.continuous.state -ne 'not_started') {
        throw 'Original control data should be accepted without completing a full suite'
    }
    if ($WithMsaa) {
        if ($accepted.runs.msaa.state -ne 'pass') {throw 'Expected a completed MSAA run'}
        $bad='Inconsistent stale-frame counts'
        Test-DslInvalidReport 'absent frame positions' msaa {param($r) $r.msaa.PSObject.Properties.Remove('skipsByFrame')} $bad
        Test-DslInvalidReport 'sixth frame' msaa {param($r) $r.msaa.skipsByFrame+=0} $bad
        Test-DslInvalidReport 'more first frames than switches' msaa {
            param($r)
            $r.msaa.staleSkips+=$r.switches+1-$r.msaa.skipsByFrame[0]
            $r.msaa.skipsByFrame[0]=$r.switches+1
        } $bad
        Test-DslInvalidReport 'frame count total' msaa {param($r) $r.msaa.staleSkips++} $bad
        Test-DslInvalidReport 'numeric string' msaa {param($r) $r.msaa.staleSkips=[string]$r.msaa.staleSkips} $bad
        Test-DslInvalidReport 'partial counter' msaa {param($r) $r.msaa.skipsByFrame[2]=0.5} $bad
    }
    $outcome='Outcome, storage or uniqueness check failed'
    Test-DslInvalidReport 'worker digest' cuts {param($r) $r.workerSHA256='changed'} 'cuts uses another build'
    Test-DslInvalidReport 'duplicate inbound' cuts {param($r) $r.duplicateIncoming=1} $outcome
    Test-DslInvalidReport 'second click' cuts {param($r) $r.clicks++} $outcome
    Test-DslInvalidReport 'extra keyboard input' cuts {param($r) $r.keyboardBatches++} $outcome
    Test-DslInvalidReport 'pending draft' cuts {param($r) $r.remainingDraftMarkers=1} $outcome
    Test-DslInvalidReport 'truncated run' cuts {param($r) $r.requestedRounds=$r.completed+1} 'Wrong test length'
    Test-DslInvalidReport 'missing crash point' cuts {param($r) $r.recoveries.'core-typed'=0} 'Missing failure boundary'
    Test-DslInvalidReport 'miscounted crash points' cuts {param($r) $r.recoveries.'worker-typed'++} 'Missing interrupted send'
    if ([version]$accepted.version -ge [version]'0.4.5') {
        $layout='Missing flat or wrapped history frames'
        Test-DslInvalidReport 'skipped layout round' cuts {param($r) $r.dualLayoutRounds--} $layout
        Test-DslInvalidReport 'no flat samples' cuts {param($r) $r.historyFrames.flat=0} $layout
        Test-DslInvalidReport 'no wrapped samples' cuts {param($r) $r.historyFrames.wrapped=0} $layout
    }
    if ($NativeTag) {
        if ($accepted.native.state -ne 'pass' -or $accepted.native.checkedReceiptIds -ne $native.confirmed -or
            $accepted.native.finalReceiptReads -ne $native.confirmed -or
            $accepted.native.restartsVerified -ne $native.trayRestarts) {throw 'Native ID control not accepted'}
        $identity='Inconsistent native persistent receipt evidence'
        $latency='Invalid native latency or deadline'
        Test-DslInvalidReport 'unchecked native ID' native {param($n) $n.checkedReceiptIds--} $identity
        Test-DslInvalidReport 'unverified restart' native {param($n) $n.restartsVerified--} $identity
        Test-DslInvalidReport 'missing historical read' native {param($n) $n.priorReceiptReads--} $identity
        Test-DslInvalidReport 'incomplete final read' native {param($n) $n.finalReceiptReads--} $identity
        Test-DslInvalidReport 'retained native draft' native {param($n) $n.remainingDraftMarkers=1} $identity
        Test-DslInvalidReport 'missing native count' native {param($n) $n.PSObject.Properties.Remove('priorReceiptReads')} 'Missing native counter'
        Test-DslInvalidReport 'native string count' native {param($n) $n.checkedReceiptIds=[string]$n.confirmed} 'Missing native counter'
        Test-DslInvalidReport 'late final observation' native {param($n) $n.roundMs.max=55001} $latency
        Test-DslInvalidReport 'native deadline change' native {param($n) $n.deadlineMs=60000} $latency
        Test-DslInvalidReport 'native percentile order' native {param($n) $n.roundMs.p95=$n.roundMs.max+1} $latency
        Test-DslInvalidReport 'native slow count' native {param($n) $n.slowRounds=$n.completed+1} $latency
        Test-DslInvalidReport 'duplicate native click' native {param($n) $n.clicks++} 'Invalid native timing'
        if ([version]$accepted.version -ge [version]'0.4.11') {
            $invalid='Invalid native batch'
            Test-DslInvalidReport 'missing milestones' native {param($n) $n.slowestBatch=$null} $invalid
            Test-DslInvalidReport 'lost last result' native {param($n) $n.slowestBatch.results=$n.slowestBatch.results[0..2]} $invalid
            Test-DslInvalidReport 'observed after completion' native {param($n) $n.slowestBatch.sent[3]=$n.roundMs.max+1} $invalid
            Test-DslInvalidReport 'wrong measured duration' native {param($n) $n.slowestBatch.durationMs++} $invalid
            Test-DslInvalidReport 'extra payload' native {
                param($n)
                $n.slowestBatch | Add-Member -NotePropertyName body -NotePropertyValue 'test'
            } $invalid
        }
    }
    if (!$SyntheticOnly){
        Test-DslInvalidReport 'multiple builds' live {param($h) $h.versions+=@('0.0.0')} 'Invalid local observation'
        Test-DslInvalidReport 'online while unreachable' live {param($h) $h.online=$h.samples+1; $h.offline=-1} 'Invalid local observation'
        Test-DslInvalidReport 'unrecognized mode' live {param($h) $h.modes | Add-Member -NotePropertyName missing -NotePropertyValue 1} 'Unknown local readiness'
        Test-DslInvalidReport 'mode total' live {param($h) $h.reliabilitySamples++; $h.reachable++; $h.samples++; $h.offline++} 'Inconsistent local observations'
        Test-DslInvalidReport 'bad transition' live {param($h) $h.transitions[0].state='broken'} 'Invalid readiness transition'
        Test-DslInvalidReport 'unaccounted time' live {param($h) $h.unobservedMs+=1000} 'Local readiness time'
    }
    [ordered]@{
        version=$accepted.version; checked=[DateTimeOffset]::UtcNow.ToString('o')
        control=if ($WithMsaa){'completed cuts and accessibility counts, continuous run absent'}elseif ($NativeTag){'completed cuts and native receipt checks, other desktop groups absent'}elseif ($SyntheticOnly){'completed cuts, no other reports and no local observation'}else{'completed cuts and read-only health sample, other reports absent'}
        correctlyIncomplete=$true; rejected=$rejected
    } | ConvertTo-Json -Depth 4
}
finally {
    $originalFolder=[IO.Path]::GetFullPath((Join-Path $temp $name))
    $actual=Get-Item -LiteralPath $folder -Force
    if ($actual.FullName -ne $originalFolder -or $actual.Name -ne $name -or
        ($actual.Attributes -band [IO.FileAttributes]::ReparsePoint)) {throw 'Temporary folder changed'}
    foreach ($path in $paths.Values) {
        if ((Split-Path -Parent $path) -ne $originalFolder) {throw 'Test file outside workspace'}
        if (Test-Path -LiteralPath $path) {Remove-Item -LiteralPath $path -Force}
    }
    [IO.Directory]::Delete($originalFolder,$false)
}
