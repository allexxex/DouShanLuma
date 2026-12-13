# Read a local model test result and bind it to the exact Windows package.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Archive,
    [Parameter(Mandatory)][string]$Report,
    [Parameter(Mandatory)][string]$Suite
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$Archive=(Resolve-Path -LiteralPath $Archive).Path
$Report=(Resolve-Path -LiteralPath $Report).Path
$hash=(Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash.ToLowerInvariant()
if ($hash -ne ((Get-Content -LiteralPath ($Archive+'.sha256') -Raw).Trim() -split '\s+')[0]) {throw '运行包校验和不一致'}
$bytes=[IO.File]::ReadAllBytes($Report)
$reportHash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
$data=[Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xFEFF) | ConvertFrom-Json
if ($data.PSObject.Properties['error'] -or $data.PSObject.Properties['launchError'] -or
    $data.suite -cne $Suite) {throw '报告未通过或场景不匹配'}
$zip=[IO.Compression.ZipFile]::OpenRead($Archive)
try {
    $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $zip.Entries) {
        if (!$seen.Add($entry.FullName)) {throw '运行包中出现重复路径'}
    }
    $meta=[IO.StreamReader]::new($zip.GetEntry('DouShanLuma/build-info.json').Open())
    try { $version=($meta.ReadToEnd()|ConvertFrom-Json).version } finally {$meta.Dispose()}
    if ($data.version -ne $version) {throw '验收版本与运行包不同'}
    $parts=@{coreSHA256='dist/server.cjs';workerSHA256='DouShanLuma.Agent.dll';nodeSHA256='runtime/node.exe'}
    foreach ($name in $parts.Keys) {
        $stream=$zip.GetEntry('DouShanLuma/'+$parts[$name]).Open()
        try { $digest=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)).ToLowerInvariant() }
        finally { $stream.Dispose() }
        if ($digest -ne $data.$name) {throw "运行包内的组件与测试不一致 $name"}
    }
} finally {$zip.Dispose()}
[pscustomobject]@{Data=$data; Version=$version; RuntimeSha256=$hash; ReportSha256=$reportHash}
