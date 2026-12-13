# Verify a packaged self-check without starting any agents. PowerShell 7.
[CmdletBinding()]
param(
    [string]$Root=(Join-Path $PSScriptRoot '..'),
    [string]$Report,
    [ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Candidate
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$resolved=(Resolve-Path -LiteralPath $Root).Path
$version=(Get-Content -LiteralPath (Join-Path $resolved 'package.json') -Raw|ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$'){throw '无效版本号'}
$folder=Join-Path $resolved 'artifacts'
if ($Candidate){$folder=Join-Path $folder "candidates/$Candidate"}
if (!$Report){$Report=Join-Path $folder 'tests/switch-check-verified/switch-check.json'}
$zip=Join-Path $folder "DouShanLuma-SelfCheck-win-x64-v$version.zip"
$base=Join-Path $folder 'DouShanLuma-win-x64-preview.zip'
function Get-DslFileDigest([string]$Path){
    (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}
function Get-DslCheckedDigest([string]$Path){
    $digest=Get-DslFileDigest $Path
    if($digest -ne ((Get-Content -LiteralPath ($Path+'.sha256') -Raw).Trim() -split '\s+')[0]){throw '压缩包校验和不符'}
    $digest
}
function Get-DslEntryDigest($Package,[string]$Name){
    $entry=$Package.GetEntry($Name)
    if (!$entry -or !$entry.Length){throw "缺少文件 $Name"}
    $stream=$entry.Open()
    try{[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)).ToLowerInvariant()}finally{$stream.Dispose()}
}
$baseHash=Get-DslCheckedDigest $base
$checkHash=Get-DslCheckedDigest $zip
$reportHash=Get-DslFileDigest $Report
$r=Get-Content -LiteralPath $Report -Raw|ConvertFrom-Json
if ($r.bundled -ne $false -or $r.result -ne 'pass' -or $r.isolated -ne $true -or $r.version -ne $version -or $r.runtimeSHA256 -ne $baseHash -or $r.externalRequests -ne 0 -or $r.widths -lt 12 -or $r.browserDownloads -ne 2 -or $r.verifiedStaticResponses -ne 3 -or $r.runs.Count -ne 2){
    throw '自检验收报告不完整，或与当前版本不符'
}
foreach($i in 0,1) {
    $run=$r.runs[$i]
    if ($run.profile -ne 'isolated-simulation' -or $run.realContacts -ne $false -or $run.realKeyboard -ne $false -or $run.result -ne 'pass' -or $run.slow -ne ($i -eq 0) -or !$run.verifiedStorage -or !$run.restarted -or $run.version -ne $version -or $run.revision -ne ($i+1) -or $run.inFlight.Count -or $run.receipts.Count -ne 6 -or $run.clicks -ne 6 -or $run.typed -ne 6 -or $run.received -ne 6 -or $run.confirmed -ne 6 -or $run.ignored -ne 2 -or $run.switches -lt 3 -or $run.captures -lt 1){
        throw '自检结果或收发次数异常'
    }
    if (($run.steps.stage -join ',') -ne 'prepare,first,restart,hidden,duplicate,recover,verify,done' -or ($run.ended -le $run.started)) {throw '自检阶段异常'}
    if ((($run.receipts |ForEach-Object {"$($_.round)-$($_.uid)"}|Sort-Object) -join ',') -ne '1-1,1-2,1-3,2-1,2-2,2-3'){throw '联系人与轮次对应关系错误'}
    $ids=@($run.receipts.sourceId)+@($run.receipts.outgoingId)
    if (@($ids|Sort-Object -Unique).Count -ne 12 -or @($run.receipts.jobId|Sort-Object -Unique).Count -ne 6 -or @($run.receipts | Where-Object { $_.jobId -lt 1 -or $_.sourceId -lt 1 -or $_.outgoingId -le $_.sourceId }).Count){throw '自检消息或发送编号重复或无效'}
}
$source=[IO.Compression.ZipFile]::OpenRead($base)
try{
    $driver=Get-DslEntryDigest $source 'DouShanLuma/DouShanLuma.Agent.dll'
    $core=Get-DslEntryDigest $source 'DouShanLuma/dist/server.cjs'
    $node=Get-DslEntryDigest $source 'DouShanLuma/runtime/node.exe'
}finally{$source.Dispose()}
$archive=[IO.Compression.ZipFile]::OpenRead($zip)
try{
    $stem='DouShanLuma-SelfCheck/'
    $rt=$stem+'runtime/'
    if ((Get-DslEntryDigest $archive ($rt+'identity.json')) -ne $r.identitySHA256){throw '自检清单与验收报告不一致'}
    $reader=[IO.StreamReader]::new($archive.GetEntry($rt+'identity.json').Open())
    try{$id=$reader.ReadToEnd()|ConvertFrom-Json -AsHashtable}finally{$reader.Dispose()}
    if ($id.version -ne $version -or $id.runtimeSHA256 -ne $baseHash -or $id.driverSHA256 -ne $driver -or $r.driverSHA256 -ne $driver -or $r.coreSHA256 -ne $core -or $id.files['server.cjs'] -ne $core -or $id.files['node.exe'] -ne $node -or $id.files['../DouShanLuma.Check.exe'] -ne $r.binarySHA256){throw '自检程序与 Windows 发行组件不一致'}
    $parts=@('../DouShanLuma.Check.exe','../使用说明.txt','check.mjs','trial.mjs','test-home.mjs','core-host.cjs','panel.js','panel.css','index.html','LICENSE','node.exe','server.cjs','ThirdParty/DotNet-LICENSE.txt','ThirdParty/DotNet-ThirdPartyNotices.txt','ThirdParty/JavaScript.txt','ThirdParty/NuGet.txt','ThirdParty/Project-LICENSE.txt')
    if ($archive.Entries.Count -ne (1+$parts.Count) -or $id.files.Count -ne $parts.Count) {throw '自检包文件数量异常'}
    foreach($part in $parts){
        $name=if($part.StartsWith('../')){$stem+$part.Substring(3)}else{$rt+$part}
        if ((Get-DslEntryDigest $archive $name) -ne $id.files[$part]){throw "自检文件不符 $name"}
    }
    foreach($filename in 'check.mjs','trial.mjs','panel.js','panel.css','index.html','core-host.cjs'){
        if ((Get-DslFileDigest (Join-Path $resolved "tools/switch-check/$filename")) -ne $id.files[$filename]){throw '自检源码与发行文件不同'}
    }
    if ((Get-DslFileDigest (Join-Path $resolved 'tests/windows-e2e/test-home.mjs')) -ne $id.files['test-home.mjs']){throw '自检临时目录工具已变化'}
}finally{$archive.Dispose()}
if ((Get-DslFileDigest $Report) -ne $reportHash){throw '验证过程中报告已变化'}
[ordered]@{
    version=$version
    result='verified'
    runtimeSha256=$baseHash
    selfCheckSha256=$checkHash
    reportSha256=$reportHash
    runs=2
    confirmed=12
    ignored=4
    realContacts=$false
} |ConvertTo-Json
