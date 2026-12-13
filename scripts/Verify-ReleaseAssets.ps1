[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Directory)
$ErrorActionPreference='Stop'
$folder=(Resolve-Path -LiteralPath $Directory).Path
$meta=Get-Content -LiteralPath (Join-Path $folder 'manifest.json') -Raw|ConvertFrom-Json
if($meta.channel -ne 'preview' -or $meta.unattendedValidated -ne $false -or $meta.productionDataIncluded -ne $false) {throw 'Unexpected release scope'}
$checked=0
foreach($line in Get-Content -LiteralPath (Join-Path $folder 'SHA256SUMS.txt')) {
    if($line -notmatch '^([a-f0-9]{64})  ([A-Za-z0-9_.-]+)$') {throw 'Invalid checksum row'}
    $digest=$Matches[1]
    $name=$Matches[2]
    if((Get-FileHash -LiteralPath (Join-Path $folder $name)).Hash -ne $digest) {throw "Checksum mismatch: $name"}
    $checked++
}
if($checked -ne @(Get-ChildItem -LiteralPath $folder -File).Count-1) {throw 'Unlisted release files'}
$archives=@(Get-ChildItem -LiteralPath $folder -Filter '*.zip' -File)
foreach($file in $archives) {
    $zip=[IO.Compression.ZipFile]::OpenRead($file.FullName)
    try {
        $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach($entry in $zip.Entries) {
            if(!$seen.Add($entry.FullName) -or $entry.FullName -match '(^/|\\|(^|/)\.\.(/|$)|:)') {throw 'Unsafe or duplicate archive path'}
            $name=($entry.FullName -split '/')[-1]
            if($name -match '^(?:\.env(?:\..*)?|connection\.json|visible-chat\.json|profile\.json|client-location\.json|ipc\.key)$|\.(?:sqlite|sqlite3|db)(?:-wal|-shm)?$|\.(?:key|pem|pfx|p12|log|user|pdb)$') {throw 'Private data in archive'}
        }
        if($file.Name -like '*-source-*') {
            if($zip.Entries.Count -ne $meta.sourceFiles.Count) {throw 'Source file count mismatch'}
            foreach($source in $meta.sourceFiles) {
                $entry=$zip.GetEntry('DouShanLuma/'+$source.path)
                if(!$entry) {throw 'Missing source entry'}
                $stream=$entry.Open()
                try{$digest=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream))}finally{$stream.Dispose()}
                if($digest -ne $source.sha256) {throw 'Source content mismatch'}
            }
        }
        if($file.Name -like 'DouShanLuma-win-x64-*') {
            foreach($required in @('DouShanLuma.Agent.exe','runtime/node.exe','hostfxr.dll','Start.cmd','README.md','ThirdParty/JavaScript.txt')) {
                if(!$zip.GetEntry('DouShanLuma/'+$required)) {throw "Missing runtime file: $required"}
            }
            $stream=$zip.GetEntry('DouShanLuma/DouShanLuma.Agent.dll').Open()
            try{$digest=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream))}finally{$stream.Dispose()}
            if($digest -ne $meta.driverSha256) {throw 'Runtime driver differs from manifest'}
        }
    }finally{$zip.Dispose()}
}
[ordered]@{result='verified';version=$meta.version;archives=$archives.Count;sourceFiles=$meta.sourceFiles.Count;checksums=$checked;unattendedValidated=$false}|ConvertTo-Json -Compress
