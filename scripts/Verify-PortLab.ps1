[CmdletBinding()]
param(
    [string]$Root=(Join-Path $PSScriptRoot '..'),
    [string]$Report,
    [ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Candidate
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$rootPath=(Resolve-Path -LiteralPath $Root).Path
$base=Join-Path $rootPath 'artifacts'
$scope=@{}
if ($Candidate){
    $base=Join-Path $base "candidates/$Candidate"
    $scope.Candidate=$Candidate
}
$check=& (Join-Path $rootPath 'scripts/Verify-SwitchCheck.ps1') -Root $rootPath @scope |ConvertFrom-Json
$version=$check.version
if (!$Report) {$Report=Join-Path $base 'tests/port-lab-verified/port-lab.json'}
function Get-PortLabDigest([string]$Path) {
    (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}
function Get-PortLabEntry($Zip,[string]$Name) {
    $part=$Zip.GetEntry($Name)
    if (!$part -or !$part.Length) {throw "归档缺少 $Name"}
    $s=$part.Open()
    try { [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($s)).ToLowerInvariant() }
    finally { $s.Dispose() }
}
function Read-PortLabJson($Zip,[string]$Name) {
    $inputReader=[IO.StreamReader]::new($Zip.GetEntry($Name).Open())
    try { $inputReader.ReadToEnd() |ConvertFrom-Json -AsHashtable }
    finally { $inputReader.Dispose() }
}
$zipPath=Join-Path $base "DouShanLuma-PortLab-win-x64-v$version.zip"
$sha=Get-PortLabDigest $zipPath
if ($sha -ne ((Get-Content -LiteralPath ($zipPath+'.sha256') -Raw).Trim() -split '\s+')[0]) {throw '联调包摘要不符'}
$proof=Get-PortLabDigest $Report
$r=Get-Content -LiteralPath $Report -Raw|ConvertFrom-Json
if ($r.result -ne 'pass' -or !$r.isolated -or !$r.checked -or $r.version -ne $version -or
    $r.runtime -ne $check.runtimeSha256 -or $r.selfCheck -ne $check.selfCheckSha256 -or
    $r.external -ne 0 -or $r.errors.Count -ne 0 -or $r.instances -lt 2 -or $r.restarts -ne 2 -or
    $r.clicks -ne 12 -or $r.inputs -ne 12 -or $r.confirmed -ne 12 -or $r.received -ne 14 -or
    $r.receipts.Count -ne 14 -or $r.ignored -ne 2 -or $r.switches -lt 6 -or $r.tests.Count -lt 9 -or
    $r.blocked.Count -lt 13 -or $r.screens.Count -lt 6 -or @($r.widths|Sort-Object -Unique).Count -lt 16 -or
    $r.widths -notcontains 320 -or $r.widths -notcontains 1280) {throw '联调测试记录不完整'}
if ($r.isolated -isnot [bool] -or $r.checked -isnot [bool] -or
    @($r.tests|Sort-Object -Unique).Count -lt 9 -or
    (($r.receipts[0..2].uid|Sort-Object) -join ',') -ne '1,2,3' -or
    ($r.receipts[0..2].openAtArrival -join ',') -ne '2,2,2' -or
    (($r.receipts[3..4].uid|Sort-Object) -join ',') -ne '2,3' -or
    ($r.receipts[5..8].uid -join ',') -ne '1,3,1,2' -or
    (($r.receipts[0..8]|Where-Object state -ne 'sent'|Measure-Object).Count -ne 0)) {
    throw '缺少切回、恢复或接入测试证据'
}
$conflictPath='api/messages/'+$r.receipts[8].sourceId+'/reply'
foreach ($case in 'api/inbox 403','api/health 403','api/settings 404','api/chats 404','api/test 403','lab/close 409',
        'lab/deliver 400','lab/restart 409','lab/deliver 409',"$conflictPath 403","$conflictPath 409") {
    if ($case -notin @($r.blocked|ForEach-Object { $_.path+' '+$_.expected })) {throw '缺少错误请求拦截证据'}
}
$sent=@($r.receipts |Where-Object state -eq 'sent')
$skipped=@($r.receipts |Where-Object {$null -eq $_.state -and $null -eq $_.jobId -and $null -eq $_.outgoingId})
if ($sent.Count -ne 12 -or $skipped.Count -ne 2 -or (($skipped.uid|Sort-Object) -join ',') -ne '1,2') {throw '拦截或回执计数不符'}
foreach ($uid in 1,2,3) {
    if (@($sent|Where-Object uid -eq $uid).Count -ne 4) {throw '三位收件人应各有四条确认'}
}
foreach ($record in $r.receipts) {
    if ($record.state -eq 'sent' -and $record.outgoingId -le $record.sourceId) {throw '出站编号应晚于来信'}
    if ($record.openAtArrival -notin 1,2,3 -or (($record.PSObject.Properties.Name|Sort-Object) -join ',') -ne 'jobId,openAtArrival,outgoingId,sourceId,state,uid') {throw '记录包含非预期字段'}
}
foreach ($set in @(@{ids=$sent.jobId;count=12},@{ids=@($r.receipts.sourceId)+@($sent.outgoingId);count=26})) {
    if (@($set.ids|Sort-Object -Unique).Count -ne $set.count -or @($set.ids|Where-Object {($_ -isnot [long] -and $_ -isnot [int]) -or $_ -lt 1 -or $_ -gt 9007199254740991}).Count) {throw '编号缺失或重复'}
}
$package=[IO.Compression.ZipFile]::OpenRead($zipPath)
$source=[IO.Compression.ZipFile]::OpenRead((Join-Path $base "DouShanLuma-SelfCheck-win-x64-v$version.zip"))
try {
    $stem='DouShanLuma-PortLab/'
    $lab=$stem+'lab/'
    $id=Read-PortLabJson $package ($lab+'release.json')
    $engine=Read-PortLabJson $source 'DouShanLuma-SelfCheck/runtime/identity.json'
    if ($id.kind -ne 'isolated-port-lab' -or $id.version -ne $version -or $id.runtime -ne $r.runtime -or
        $id.selfCheck -ne $check.selfCheckSha256 -or $id.worker -ne $engine.driverSHA256 -or
        $id.worker -ne $r.worker -or $id.core -ne $r.core -or $id.core -ne $engine.files['server.cjs'] -or
        $id.launcherSource -ne (Get-PortLabDigest (Join-Path $rootPath 'tools/port-lab/Launcher.cs')) -or
        (Get-PortLabEntry $package ($lab+'release.json')) -ne $r.releaseSha256 -or
        (Get-PortLabEntry $package ($stem+'DouShanLuma.Lab.exe')) -ne $r.launcherSha256 -or
        (Get-PortLabEntry $package ($stem+'使用说明.txt')) -ne (Get-PortLabDigest (Join-Path $rootPath 'tools/port-lab/Guide.txt'))) {throw '联调工具和测试版本不同'}
    $files='start.mjs','desktop.mjs','session.mjs','page.html','view.css','view.js','example.mjs'
    if ($id.files.Count -ne $files.Count -or $package.Entries.Count -ne ($source.Entries.Count+$files.Count+3)) {throw '联调包文件数量异常'}
    foreach ($file in $files) {
        if ((Get-PortLabEntry $package ($lab+$file)) -ne $id.files[$file] -or
            (Get-PortLabDigest (Join-Path $rootPath "tools/port-lab/$file")) -ne $id.files[$file]) {throw "联调源文件有变更 $file"}
    }
    foreach ($part in $source.Entries) {
        if (!$part.FullName.StartsWith('DouShanLuma-SelfCheck/')) {throw '自检目录错误'}
        $name=$part.FullName.Substring('DouShanLuma-SelfCheck/'.Length)
        if ((Get-PortLabEntry $package ($stem+'engine/'+$name)) -ne (Get-PortLabEntry $source $part.FullName)) {throw "自检组件不符 $name"}
    }
} finally { $source.Dispose(); $package.Dispose() }
if ((Get-PortLabDigest $Report) -ne $proof -or (Get-PortLabDigest $zipPath) -ne $sha) {throw '校验期间文件发生变化'}
[ordered]@{
    result='verified'; version=$version; runtimeSha256=$check.runtimeSha256; selfCheckSha256=$check.selfCheckSha256
    portLabSha256=$sha; reportSha256=$proof; received=$r.received; confirmed=$r.confirmed; ignored=$r.ignored
    restarts=$r.restarts; widths=$r.widths.Count; realContacts=$false
} |ConvertTo-Json
