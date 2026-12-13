[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Tag,
    [string]$Archive = (Join-Path $PSScriptRoot '../artifacts/DouShanLuma-win-x64-preview.zip'),
    [string]$Reports = (Join-Path $PSScriptRoot '../artifacts/tests'),
    [switch]$AllowRunning,
    [switch]$WithLocalHealth,
    [switch]$WithNative,
    [ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$NativeTag,
    [switch]$WithMsaa,
    [switch]$WithModel
)
# Read existing evidence only. Incomplete observations cannot be marked verified.
$ErrorActionPreference='Stop'
if ($NativeTag -and !$WithNative) {throw 'NativeTag requires WithNative'}
if (!$NativeTag) {$NativeTag=$Tag}
$Archive=(Resolve-Path -LiteralPath $Archive).Path
$Reports=(Resolve-Path -LiteralPath $Reports).Path
$hash=(Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash.ToLowerInvariant()
$expected=((Get-Content -LiteralPath ($Archive+'.sha256') -Raw).Trim() -split '\s+')[0]
if ($hash -ne $expected) {throw 'Windows ZIP checksum mismatch'}
$zip=[IO.Compression.ZipFile]::OpenRead($Archive)
$parts=[ordered]@{}
try {
    $info=[IO.StreamReader]::new($zip.GetEntry('DouShanLuma/build-info.json').Open())
    try { $build=($info.ReadToEnd() | ConvertFrom-Json) } finally { $info.Dispose() }
    $entries=@{workerSHA256='DouShanLuma.Agent.dll';coreSHA256='dist/server.cjs';nodeSHA256='runtime/node.exe'}
    foreach($field in ($entries.Keys | Sort-Object)){
        $stream=$zip.GetEntry('DouShanLuma/'+$entries[$field]).Open()
        try { $parts[$field]=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)).ToLowerInvariant() }
        finally { $stream.Dispose() }
    }
} finally { $zip.Dispose() }
$files=[ordered]@{}
$runs=[ordered]@{}
$done=$true
$total=0
$kinds=@('continuous','overlap','cuts','quiet')
if ($WithMsaa) {$kinds+='msaa'}
foreach($kind in $kinds) {
    $name="endurance-$Tag-$kind.json"
    $path=Join-Path $Reports $name
    if (!(Test-Path -LiteralPath $path) -and $AllowRunning) {
        $runs[$kind]=[ordered]@{state='not_started'}
        $done=$false
        continue
    }
    $r=Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    if (!$r.packaged -or !$r.isolated -or !$r.syntheticWindow -or $r.suite -ne 'six-sender visible chat endurance') {
        throw "$kind must use an isolated synthetic window and packaged components"
    }
    foreach($field in $parts.Keys) {
        if ($r.$field -ne $parts[$field]) {throw "$kind uses another build ($field)"}
    }
    if (($r.version -and $r.version -ne $build.version) -or $r.errors.Count -or $r.result -in @('fail','stopped')) {
        throw "Invalid or interrupted run $kind"
    }
    if ([bool]$r.nativeMsaa -ne ($kind -eq 'msaa')) {throw "Wrong desktop adapter for $kind"}
    if ([version]$build.version -ge [version]'0.4.5' -and
        ($r.completed -lt 0 -or $r.dualLayoutRounds -ne $r.completed -or $null -eq $r.historyFrames -or
            $r.historyFrames.flat -lt $r.completed -or $r.historyFrames.wrapped -lt $r.completed)) {
        throw "Missing flat or wrapped history frames in $kind"
    }
    if ($r.result -ne 'pass') {
        if (!$AllowRunning) {throw "Incomplete run $kind"}
        $done=$false
        $runs[$kind]=[ordered]@{
            state='running';seconds=$r.wallSeconds;rounds=$r.completed;confirmed=$r.confirmed;updated=$r.checked;
            dualLayoutRounds=$r.dualLayoutRounds;historyFrames=$r.historyFrames
        }
        continue
    }
    if ($r.version -ne $build.version -or !$r.verifiedStorage -or $r.completed -le 0 -or $r.confirmed -le 0 -or
        $r.duplicateIncoming -ne 0 -or $r.received -ne $r.confirmed -or $r.clicks -ne $r.received -or
        $r.keyboardBatches -ne $r.clicks -or
        (([version]$build.version -ge [version]'0.4.2') -and ($r.remainingDraftMarkers -ne 0)) -or
        $r.confirmed -ne ($r.onebot+$r.http+$r.testCode) -or $r.switches -le 0) {
        throw "Outcome, storage or uniqueness check failed for $kind"
    }
    if ([version]$build.version -ge [version]'0.4.6' -and $r.onebot -gt 0 -and
        ($null -eq $r.maxActionWaitMs -or $r.maxActionWaitMs -lt 0 -or $r.maxActionWaitMs -ge 45000)) {
        throw "Missing or timed-out OneBot receipt batch in $kind"
    }
    $elapsed=([DateTimeOffset]$r.checked-[DateTimeOffset]$r.started).TotalSeconds
    if ([Math]::Abs($elapsed-$r.wallSeconds) -gt 2 -or $r.wallSeconds -lt $r.requestedSeconds -or
        ($r.requestedRounds -gt 0 -and $r.completed -ne $r.requestedRounds)) {throw "Wrong test length for $kind"}
    if ($r.overlappingBursts -ne ($kind -eq 'overlap') -or $r.crashBoundaries -ne ($kind -eq 'cuts') -or
        [bool]$r.quiet -ne ($kind -eq 'quiet')) {throw "Incorrect mode for $kind"}
    # Lost receipt exercises also restart the pair when fault restarts are enabled.
    $expectedRestarts=0
    if ($r.restartEvery -gt 0) {
        $expectedRestarts=[Math]::Floor(($r.completed-1)/$r.restartEvery)+[int]$r.recoveries.lostReceipt
    }
    if ($r.restarts -ne $expectedRestarts) {throw "Unexpected number of restarts in $kind"}
    switch($kind) {
        {$_ -in @('continuous','msaa')} {
            if (($kind -eq 'continuous' -and $r.restarts) -or $r.workerCuts -or $r.coreCuts -or
                !$r.onebot -or !$r.http -or !$r.testCode -or !$r.refusedDuplicateSubmissions) {
                throw 'Continuous tests must use all transports and complete every recovery'
            }
            if ($kind -eq 'msaa' -and ($r.msaa.captures -lt $r.confirmed -or $r.msaa.objects -le $r.msaa.captures -or
                $r.msaa.maxNodes -lt 1 -or $r.msaa.maxCaptureMs -lt 0)) {
                throw 'Missing or inconsistent Windows accessibility capture evidence'
            }
            if ($kind -eq 'msaa' -and [version]$build.version -ge [version]'0.4.11') {
                $frames = $r.msaa.skipsByFrame
                if (($r.msaa.staleSkips -isnot [long] -and $r.msaa.staleSkips -isnot [int]) -or
                    ($r.switches -isnot [long] -and $r.switches -isnot [int]) -or
                    $frames -isnot [array] -or $frames.Count -ne 5 -or
                    @($frames | Where-Object { ($_ -isnot [long] -and $_ -isnot [int]) -or $_ -lt 0 -or $_ -gt $r.switches }).Count -or
                    ($frames | Measure-Object -Sum).Sum -ne $r.msaa.staleSkips) {
                    throw 'Inconsistent stale-frame counts after selecting a conversation'
                }
            }
            if ([version]$build.version -ge [version]'0.4.2' -and
                (!$r.recoveries.replyWhileMinimized -or $r.heldReplies -ne 6*$r.recoveries.replyWhileMinimized)) {
                throw 'Missing late OneBot replies while minimized'
            }
            if ([version]$build.version -ge [version]'0.4.3' -and
                (!$r.recoveries.replyWhileHidden -or $r.heldHttpReplies -ne $r.recoveries.replyWhileHidden)) {
                throw 'Missing deferred local replies while a row is absent'
            }
            foreach($case in @('rowHidden','busy','selectionFailed','slowHistory','delayInput','delayedSelection','lostReceipt','minimized')){
                if (!$r.recoveries.$case) {throw "Missing recovery case $case"}
            }
        }
        'overlap' {
            if (!$r.restarts -or $r.overlapRounds -ne $r.completed -or $r.onebot -ne 20*$r.completed) {throw 'Missing cross-sender burst or restart'}
        }
        'cuts' {
            foreach($boundary in @('worker-typed','worker-clicked','core-typed','core-clicked')){
                if (!$r.recoveries.$boundary) {throw "Missing failure boundary $boundary"}
            }
            if ($r.coreCuts+$r.workerCuts -ne $r.completed -or $r.http -ne $r.confirmed -or
                $r.coreCuts -ne ($r.recoveries.'core-typed'+$r.recoveries.'core-clicked') -or
                $r.workerCuts -ne ($r.recoveries.'worker-typed'+$r.recoveries.'worker-clicked')) {
                throw 'Missing interrupted send'
            }
        }
        'quiet' {
            if ($r.quietRecovered -ne 5*$r.completed -or $r.onebot -ne $r.quietRecovered -or $r.maxQuietMs -lt 15000) {
                throw 'Silent repeated messages not verified'
            }
        }
    }
    $files[$name]=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
    $total+=$r.confirmed
    $runs[$kind]=[ordered]@{
        state='pass';start=$r.started;end=$r.checked;seconds=$r.wallSeconds;rounds=$r.completed;received=$r.received;
        dualLayoutRounds=$r.dualLayoutRounds;historyFrames=$r.historyFrames;
        confirmed=$r.confirmed;clicks=$r.clicks;inputs=$r.keyboardBatches;switches=$r.switches;duplicates=$r.duplicateIncoming;
        fullRestarts=$r.restarts;workerCuts=$r.workerCuts;coreCuts=$r.coreCuts;onebot=$r.onebot;http=$r.http;testCodes=$r.testCode;
        maxActionWaitMs=$r.maxActionWaitMs;duplicateSubmissions=$r.refusedDuplicateSubmissions;heldReplies=$r.heldReplies;heldHttpReplies=$r.heldHttpReplies;lastSilentArrivalMaxMs=$r.maxQuietMs;
        recoveries=$r.recoveries;msaa=$r.msaa;roundMs=$r.roundMs;maxWorkerMiB=$r.maxWorkerMB;maxCoreMiB=$r.maxCoreMB;storageVerified=$r.verifiedStorage;draftMarkers=$r.remainingDraftMarkers
    }
}
$native=$null
if ($WithNative) {
    $name="native-$NativeTag.json"
    $path=Join-Path $Reports $name
    if ((Test-Path -LiteralPath $path) -or !$AllowRunning) {
        $n=Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    } else { $n=$null }
    if ($AllowRunning -and (!$n -or $n.state -eq 'starting')) {
        $done=$false
        $native=[ordered]@{state='not_ready'}
    } else {
        if ($n.suite -ne 'WinForms UIA, rolling chat window, packaged tray and reverse OneBot' -or
            !$n.isolated -or !$n.syntheticWindow -or !$n.packaged -or $n.senders -ne 2 -or
            $n.version -ne $build.version -or $n.errors.Count -or $n.result -in @('fail','stopped')) {
            throw 'Expected an isolated two-sender native test with no failures'
        }
        foreach ($field in $parts.Keys) {
            if ($n.$field -ne $parts[$field]) {throw "Native test uses another build ($field)"}
        }
        if ($n.result -ne 'pass') {
            if (!$AllowRunning) {throw 'Incomplete Windows native test'}
            $done=$false
        } else {
            $t=([DateTimeOffset]$n.updated-[DateTimeOffset]$n.started).TotalSeconds
            if ([Math]::Abs($t-$n.wallSeconds) -gt 2 -or $n.requestedSeconds -lt 1 -or
                $n.wallSeconds -lt $n.requestedSeconds -or !$n.verifiedStorage -or
                $n.completed -lt 1 -or $n.switches -lt $n.completed -or
                $n.received -ne 4*$n.completed -or $n.confirmed -ne $n.received -or $n.clicks -ne $n.confirmed -or
                ($n.restartEvery -gt 0 -and $n.trayRestarts -ne [Math]::Floor(($n.completed-1)/$n.restartEvery)) -or
                ($n.restartEvery -eq 0 -and $n.trayRestarts)) {throw 'Invalid native timing, sends or restarts'}
            if ([version]$build.version -ge [version]'0.4.9') {
                # One window ID and one OneBot action per source, with a second
                # read of BOTH databases after each restart and at completion.
                foreach ($key in 'completed','confirmed','trayRestarts','restartEvery','checkedReceiptIds',
                    'restartsVerified','priorReceiptReads','finalReceiptReads','remainingDraftMarkers',
                    'deadlineMs','slowRounds','intervalSeconds','activations','ignoredEditorInput') {
                    if (($n.$key -isnot [int] -and $n.$key -isnot [long]) -or $n.$key -lt 0) {
                        throw "Missing native counter $key"
                    }
                }
                $prior=2L*$n.restartEvery*$n.trayRestarts*($n.trayRestarts+1)
                if ($n.checkedReceiptIds -ne $n.confirmed -or $n.finalReceiptReads -ne $n.confirmed -or
                    $n.priorReceiptReads -ne $prior -or $n.restartsVerified -ne $n.trayRestarts -or
                    $n.remainingDraftMarkers -ne 0 -or $n.verifiedStorage -isnot [bool]) {
                    throw 'Inconsistent native persistent receipt evidence'
                }
                $lastMs=0
                foreach ($field in 'median','p95','p99','max') {
                    $ms=$n.roundMs.$field
                    if (($ms -isnot [int] -and $ms -isnot [long]) -or $ms -lt $lastMs -or
                        $ms -lt 1 -or $ms -gt 55000) {throw 'Invalid native latency or deadline'}
                    $lastMs=$ms
                }
                if ($n.intervalSeconds -lt 6 -or $n.deadlineMs -ne 55000 -or
                    $n.slowRounds -gt $n.completed -or ($lastMs -gt 18000) -ne ($n.slowRounds -gt 0)) {
                    throw 'Invalid native latency or deadline'
                }
                if ([version]$build.version -ge [version]'0.4.11') {
                    $obs=$n.slowestBatch
                    $milestones='inbound','events','jobs','sent','results'
                    $numbers='round','durationMs','polls','maxPollGapMs'
                    if (!$obs -or $n.interruptedBatch -or
                        @($obs.PSObject.Properties.Name | Where-Object {$_ -notin ($numbers+$milestones)}).Count) {
                        throw 'Invalid native batch evidence'
                    }
                    foreach ($k in $numbers) {
                        if (($obs.$k -isnot [int] -and $obs.$k -isnot [long]) -or $obs.$k -lt 0) {
                            throw 'Invalid native batch counter'
                        }
                    }
                    if ($obs.round -lt 1 -or $obs.round -gt $n.completed -or $obs.polls -lt 1 -or
                        $obs.durationMs -ne $lastMs -or $obs.maxPollGapMs -gt $lastMs) {throw 'Invalid native batch duration'}
                    foreach ($k in $milestones) {
                        if ($obs.$k -isnot [array] -or $obs.$k.Count -ne 4) {throw 'Invalid native batch size'}
                        $prev=0
                        foreach ($stamp in $obs.$k) {
                            if (($stamp -isnot [int] -and $stamp -isnot [long]) -or $stamp -lt $prev -or $stamp -gt $lastMs) {
                                throw 'Invalid native batch time'
                            }
                            $prev=$stamp
                        }
                    }
                }
            }
            $files[$name]=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
            $total+=$n.confirmed
        }
        $native=[ordered]@{
            state=if ($n.result){$n.result}else{'running'};
            checkedReceiptIds=$n.checkedReceiptIds;finalReceiptReads=$n.finalReceiptReads;
            restartsVerified=$n.restartsVerified;priorReceiptReads=$n.priorReceiptReads;
            storageVerified=$n.verifiedStorage;draftMarkers=$n.remainingDraftMarkers;deadlineMs=$n.deadlineMs;
            start=$n.started;end=$n.updated;seconds=$n.wallSeconds;rounds=$n.completed;received=$n.received;
            confirmed=$n.confirmed;clicks=$n.clicks;switches=$n.switches;trayRestarts=$n.trayRestarts;
            maxWorkerRestarts=$n.workerRestarts;maxCoreRestarts=$n.coreRestarts;roundMs=$n.roundMs;
            ignoredEditorInput=$n.ignoredEditorInput;activations=$n.activations;
            roundsOver18s=$n.slowRounds;maxWorkerMiB=$n.maxWorkerMB;maxCoreMiB=$n.maxCoreMB
        }
        if ($n.result -eq 'pass' -and [version]$build.version -ge [version]'0.4.11') {
            $native.slowestBatch=$n.slowestBatch
        }
    }
}
$health=$null
if ($WithLocalHealth) {
    $name="watch-$Tag-live.json"
    $path=Join-Path $Reports $name
    $h=Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    if ($h.suite -ne 'read-only local readiness, no inbound traffic assumed' -or
        $h.stoppedEarly -or $h.versions.Count -ne 1 -or $h.versions[0] -ne $build.version -or $h.samples -lt 1 -or
        $h.requestedSeconds -lt 1 -or $h.intervalSeconds -lt 1 -or $h.reachable -lt 1 -or
        $h.samples -ne ($h.online + $h.offline) -or $h.samples -lt $h.reachable -or
        $h.online -lt 0 -or $h.offline -lt 0 -or $h.online -gt $h.reachable -or $h.heartbeatSamples -lt 0 -or
        $h.reachable -lt $h.reliabilitySamples -or $h.reliabilitySamples -lt $h.heartbeatSamples) {
        throw 'Invalid local observation window or version'
    }
    $modeCount=0
    foreach ($mode in $h.modes.PSObject.Properties) {
        if ($mode.Name -notin @('ready','partial','passive','blocked','offline','receive_only') -or $mode.Value -lt 1) {
            throw 'Unknown local readiness mode'
        }
        $modeCount+=$mode.Value
    }
    $elapsed=([DateTimeOffset]$h.updated-[DateTimeOffset]$h.started).TotalSeconds
    if ($modeCount -ne $h.reliabilitySamples -or [Math]::Abs($elapsed-$h.wallSeconds) -gt 9 -or
        $h.unobservedMs -lt 0 -or $h.unobservedMs -gt 1000*($h.wallSeconds+1)) {
        throw 'Inconsistent local observations or timing'
    }
    # A successful HTTP response does not imply that the client is ready.
    # Account for each sampled interval and disclose all time we could not see.
    $measured=[long]0
    $durations=[ordered]@{}
    $validState='^(?:ready|not_ready)/[a-z][a-z0-9_]{0,79}$'
    foreach($entry in $h.durationsMs.PSObject.Properties) {
        if ($entry.Name -cnotmatch $validState -or $entry.Value -lt 0) {throw 'Invalid observed state'}
        $durations[$entry.Name]=[long]$entry.Value
        $measured+=[long]$entry.Value
    }
    # The sampler retains at most 256 transitions. A short list may
    # legitimately begin after the first sample on a noisy desktop.
    $previous=[DateTimeOffset]$h.started
    foreach ($transition in $h.transitions) {
        if ($transition.state -cnotmatch $validState -or !$transition.time -or
            [DateTimeOffset]$transition.time -lt $previous -or [DateTimeOffset]$transition.time -gt [DateTimeOffset]$h.updated -or
            (!$h.offline -and $transition.state -like 'not_ready/*') -or
            (!$h.online -and $transition.state -like 'ready/*')) {throw 'Invalid readiness transition'}
        $previous=[DateTimeOffset]$transition.time
    }
    if ($h.transitions.Count -lt 1 -or $h.transitions.Count -gt 256 -or
        [Math]::Floor(($measured+$h.unobservedMs)/1000) -ne $h.wallSeconds) {
        throw 'Local readiness time does not match the recorded intervals'
    }
    $latest=$h.transitions[-1]
    if (!$h.finished) {
        if (!$AllowRunning) {throw 'Incomplete local health observation'}
        $done=$false
    } else {
        if ($h.wallSeconds -lt $h.requestedSeconds -or !$h.heartbeatSamples) {throw 'Incomplete duration or missing agent heartbeat'}
        $files[$name]=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    $health=[ordered]@{
        start=$h.started;end=$h.updated;seconds=$h.wallSeconds;requestedSeconds=$h.requestedSeconds;finished=$h.finished;
        samples=$h.samples;reachable=$h.reachable;onlineSamples=$h.online;reliabilitySamples=$h.reliabilitySamples;agentHeartbeats=$h.heartbeatSamples;
        modes=$h.modes;continuousReachability=($h.finished -and !$h.unobservedMs -and $h.samples -eq $h.reachable);
        continuouslyReady=($h.finished -and !$h.unobservedMs -and $h.modes.ready -eq $h.samples -and
            $h.online -eq $h.samples -and $h.heartbeatSamples -eq $h.samples);
        maxHeartbeatAgeMs=$h.maxHeartbeatAgeMs;maxSamplingGapMs=$h.maxGapMs;unobservedMs=$h.unobservedMs;
        maxWorkerRestarts=$h.maxWorkerRestarts;maxCoreRestarts=$h.maxCoreRestarts;
        peakWorkerMiB=$h.peakWorkerMB;peakCoreMiB=$h.peakCoreMB;maxBacklog=$h.maxBacklog;
        maxUnknown=$h.maxPendingConfirmation;maxFailed=$h.maxFailed;
        intervalSeconds=$h.intervalSeconds;observedMs=$measured;durationsMs=$durations;
        lastState=$latest.state;lastStateSince=$latest.time
    }
}
# The optional model run has its own three senders. Do not add it to
# the six desktop groups or sum their overlapping wall times.
$model=$null
$modelProgress=$null
if ($WithModel) {
    $name="astrbot-$Tag-model.json"
    $path=Join-Path $Reports $name
    if (!(Test-Path -LiteralPath $path) -and $AllowRunning) {
        $done=$false
        # Progress is a snapshot after a completed batch. Never count it as
        # an accepted run or attach its replaceable file to a release manifest.
        if (Test-Path -LiteralPath ($path+'.progress.json')) {
            $proof=& (Join-Path $PSScriptRoot 'Read-ModelProof.ps1') -Archive $Archive -Report ($path+'.progress.json') `
                -Suite 'Three synthetic Windows chats with continuous local AstrBot and model'
            $sample=$proof.Data
            if ($proof.RuntimeSha256 -ne $hash -or $sample.result -cne 'running' -or $sample.senders -ne 3) {
                throw 'Wrong model progress'
            }
            foreach ($key in 'isolated','packaged','syntheticWindow') {
                if ($sample.$key -isnot [bool] -or !$sample.$key) {throw 'Unverified model environment'}
            }
            foreach ($key in 'wallSeconds','completed','restarts','received','modelCalls','distinctJobs','inputs',
                'clicks','uniqueReceipts','pending','working','unknown','burstRounds','hiddenRounds','minimizedRounds',
                'senders','restartEvery','interval','heldWhileMissing','confirmedWhileMissing') {
                if (($sample.$key -isnot [int] -and $sample.$key -isnot [long]) -or $sample.$key -lt 0) {
                    throw "Invalid model progress count $key"
                }
            }
            $batches=$sample.completed
            $burstCount=[math]::Floor(($batches+2)/4)
            $cuts=if ($batches -gt 0 -and $sample.restartEvery) {[math]::Floor(($batches-1)/$sample.restartEvery)} else {0}
            $elapsed=([DateTimeOffset]$sample.checked-[DateTimeOffset]$sample.started).TotalSeconds
            if ($batches -gt 5000 -or $sample.burstRounds -ne $burstCount -or
                $sample.hiddenRounds -ne [math]::Floor(($batches+3)/6) -or $sample.minimizedRounds -ne [math]::Floor(($batches+1)/6) -or
                $sample.heldWhileMissing -ne $sample.hiddenRounds -or $sample.confirmedWhileMissing -ne 2*$sample.hiddenRounds -or
                $sample.restarts -ne $cuts -or $sample.wallSeconds -lt ($batches-1)*$sample.interval -or
                $sample.pending+$sample.working+$sample.unknown -ne 0 -or $elapsed -lt 0 -or
                [math]::Abs($elapsed-$sample.wallSeconds) -gt 2) {throw 'Incomplete model batch'}
            foreach ($key in 'received','modelCalls','distinctJobs','inputs','clicks','uniqueReceipts') {
                if ($sample.$key -ne 3*($batches+$burstCount)) {throw "Mismatched model progress $key"}
            }
            $modelProgress=[ordered]@{
                state='running';version=$sample.version;runtimeSha256=$hash;updated=$sample.checked
                seconds=$sample.wallSeconds;rounds=$batches;confirmed=$sample.uniqueReceipts;restarts=$sample.restarts
                hidden=$sample.hiddenRounds;minimized=$sample.minimizedRounds
            }
        }
    } else {
        $model=& (Join-Path $PSScriptRoot 'Verify-ModelSoak.ps1') -Report $path -Archive $Archive | ConvertFrom-Json
        if ($model.result -ne 'verified' -or $model.version -ne $build.version -or $model.runtimeSha256 -ne $hash -or
            $model.realContacts -ne $false) {throw 'Model run belongs to another package or scope'}
        $files[$name]=$model.reportSha256
    }
}
$summary=[ordered]@{
    version=$build.version;runtimeSha256=$hash;components=$parts;
    result=if ($done){'verified'}else{'incomplete'};
    observedLocalHealth=[bool]$WithLocalHealth
    scope=if ($WithLocalHealth){'Parallel synthetic desktop runs. Wall times must not be added. Local health is read-only, independent of message traffic.'}else{'Synthetic runs only. No local desktop observation. Do not add overlapping wall times.'}
    completedSyntheticReplies=$total;runs=$runs;native=$native;localHealth=$health;modelSoak=$model;reports=$files
}
if ($modelProgress -and $modelProgress.rounds -gt 0) {$summary.modelProgress=$modelProgress}
$summary|ConvertTo-Json -Depth 9
