[CmdletBinding()]
param([Parameter(Mandatory=$true)][ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Candidate)
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$version=(Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw|ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') {throw 'Invalid version'}
$inputDir=Join-Path $root "artifacts/candidates/$Candidate"
$base=Join-Path $inputDir 'DouShanLuma-win-x64-preview.zip'
$baseHash=(Get-FileHash -LiteralPath $base).Hash.ToLowerInvariant()
if ($baseHash -ne ((Get-Content -LiteralPath "$base.sha256" -Raw).Trim() -split '\s+')[0]) {throw 'Runtime digest mismatch'}
$out=Join-Path $root "artifacts/release-v$version"
if (Test-Path -LiteralPath $out) {throw 'Release directory already exists. Preserve previous delivery.'}
$work=Join-Path $root ('artifacts/release-work/'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Path $work,$out
$source=Join-Path $work 'source/DouShanLuma'
$null=New-Item -ItemType Directory -Path $source
$skip=@('node_modules','bin','obj','.git','.venv','venv','__pycache__','.local','.pnpm-store')
$blocked='^(?:\.env(?:\..*)?|connection\.json|visible-chat\.json|profile\.json|client-location\.json|ipc\.key)$|\.(?:sqlite|sqlite3|db)(?:-wal|-shm)?$|\.(?:key|pem|pfx|p12|log|pyc|user|pdb|dll|exe|gguf|safetensors)$'
function Copy-ReleaseTree([string]$folder) {
    foreach($entry in Get-ChildItem -LiteralPath $folder -Force) {
        if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Source links require review'}
        if($entry.PSIsContainer) {
            if($entry.Name -notin $skip) {Copy-ReleaseTree $entry.FullName}
        } elseif($entry.Name -notmatch $blocked) {
            $relative=[IO.Path]::GetRelativePath($root,$entry.FullName)
            $target=Join-Path $source $relative
            $null=New-Item -ItemType Directory -Force -Path (Split-Path $target)
            Copy-Item -LiteralPath $entry.FullName -Destination $target
        }
    }
}
foreach($folder in @('apps','packages','scripts','tests','tools','docs','.github')) {Copy-ReleaseTree (Join-Path $root $folder)}
foreach($name in @('.gitignore','Directory.Build.props','global.json','LICENSE','package.json','pnpm-lock.yaml','pnpm-workspace.yaml','README.md','tsconfig.json')) {
    Copy-Item -LiteralPath (Join-Path $root $name) -Destination $source
}
$handoffText=Get-Content -LiteralPath (Join-Path $root "docs/HANDOFF-$version.md") -Raw
$handoffText=[regex]::Replace($handoffText,'\]\((?!https?://)([^)]+\.md)\)','](docs/$1)')
[IO.File]::WriteAllText((Join-Path $source 'HANDOFF.md'),$handoffText,[Text.UTF8Encoding]::new($false))
$notes=Join-Path $root "docs/RELEASE-$version.md"
Copy-Item -LiteralPath $notes -Destination (Join-Path $out 'README.md')
function Write-ReleaseZip([string]$folder,[string]$name) {
    $zip=Join-Path $out $name
    [IO.Compression.ZipFile]::CreateFromDirectory($folder,$zip,[IO.Compression.CompressionLevel]::Optimal,$false,[Text.Encoding]::UTF8)
    $zip
}
$runtimeFolder=Join-Path $work 'runtime'
$baseZip=[IO.Compression.ZipFile]::OpenRead($base)
try {
    foreach($entry in $baseZip.Entries) {
        if(!$entry.FullName.StartsWith('DouShanLuma/') -or $entry.FullName -match '(?:^|/)\.\.(?:/|$)|\\') {throw 'Unexpected runtime path'}
        $leaf=($entry.FullName -split '/')[-1]
        if($leaf -match '^(?:\.env(?:\..*)?|connection\.json|visible-chat\.json|ipc\.key)$|\.(?:sqlite|db|key|pem|pfx)(?:-wal|-shm)?$') {throw 'Runtime includes private data'}
    }
}finally{$baseZip.Dispose()}
[IO.Compression.ZipFile]::ExtractToDirectory($base,$runtimeFolder)
$runtime=Join-Path $runtimeFolder 'DouShanLuma'
if((Get-Content -LiteralPath (Join-Path $runtime 'build-info.json') -Raw|ConvertFrom-Json).version -ne $version) {throw 'Version mismatch'}
$manifest=Get-Content -LiteralPath (Join-Path $runtime 'runtime/identity.json') -Raw|ConvertFrom-Json
foreach($field in $manifest.files.PSObject.Properties) {
    if((Get-FileHash -LiteralPath (Join-Path $runtime ('runtime/'+$field.Name))).Hash -ne $field.Value) {throw 'Runtime component mismatch'}
}
Copy-Item -LiteralPath $notes -Destination (Join-Path $runtime 'README.md')
[IO.File]::WriteAllText((Join-Path $runtime 'Start.cmd'),"@echo off`r`ncd /d `"%~dp0`"`r`nstart `"`" `"%~dp0DouShanLuma.Agent.exe`" --no-client-restart`r`n",[Text.Encoding]::ASCII)
$runtimeName="DouShanLuma-win-x64-v$version-preview.zip"
$null=Write-ReleaseZip $runtimeFolder $runtimeName
$sourceName="DouShanLuma-source-v$version.zip"
$null=Write-ReleaseZip (Split-Path $source) $sourceName
$check=Join-Path $inputDir "DouShanLuma-SelfCheck-win-x64-v$version.zip"
if(Test-Path -LiteralPath $check) {
    if((Get-FileHash -LiteralPath $check).Hash -ne ((Get-Content -LiteralPath "$check.sha256" -Raw).Trim() -split '\s+')[0]) {throw 'Self-check digest mismatch'}
    Copy-Item -LiteralPath $check -Destination $out
}
$handoff=Join-Path $work 'handoff'
$null=New-Item -ItemType Directory -Path $handoff
Copy-Item -LiteralPath (Join-Path $source 'HANDOFF.md') -Destination $handoff
Copy-Item -LiteralPath (Join-Path $source 'docs') -Destination $handoff -Recurse
Copy-Item -LiteralPath (Join-Path $out $sourceName),(Join-Path $out $runtimeName),(Join-Path $out 'README.md') -Destination $handoff
$files=@(Get-ChildItem -LiteralPath $source -Recurse -File|ForEach-Object {
    [ordered]@{path=[IO.Path]::GetRelativePath($source,$_.FullName).Replace('\','/');sha256=(Get-FileHash -LiteralPath $_.FullName).Hash.ToLowerInvariant()}
})
$identity=[ordered]@{version=$version;channel='preview';baseRuntimeSha256=$baseHash;driverSha256=$manifest.driverSHA256;sourceFiles=$files;unattendedValidated=$false;productionDataIncluded=$false}
$identity|ConvertTo-Json -Depth 5|Set-Content -LiteralPath (Join-Path $out 'manifest.json') -Encoding utf8
Copy-Item -LiteralPath (Join-Path $out 'manifest.json') -Destination $handoff
$null=Write-ReleaseZip $handoff "DouShanLuma-handoff-v$version.zip"
$sums=@(Get-ChildItem -LiteralPath $out -File|Sort-Object Name|ForEach-Object { (Get-FileHash -LiteralPath $_.FullName).Hash.ToLowerInvariant()+'  '+$_.Name })
[IO.File]::WriteAllLines((Join-Path $out 'SHA256SUMS.txt'),$sums,[Text.UTF8Encoding]::new($false))
[ordered]@{version=$version;folder=$out;sourceCount=$files.Count;baseRuntimeSha256=$baseHash;files=@(Get-ChildItem -LiteralPath $out -File|Select-Object Name,Length)}|ConvertTo-Json -Depth 4
