# Produces a separate synthetic self-check. Does not install, restart, or access the live tray.
[CmdletBinding()]
param(
    [string]$DotNet='dotnet',
    [ValidatePattern('^[a-zA-Z0-9_-]{1,24}$')][string]$Suffix,
    [ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Candidate
)
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
Push-Location -LiteralPath $root
try {
    $target=Join-Path $root 'artifacts'
    if ($Candidate){$target=Join-Path $target "candidates/$Candidate"}
    $archive=Join-Path $target 'DouShanLuma-win-x64-preview.zip'
    $sha=(Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($sha -ne ((Get-Content -LiteralPath ($archive+'.sha256') -Raw).Trim() -split '\s+')[0]) { throw 'Windows 运行包校验值不符' }
    $version=(Get-Content -LiteralPath 'package.json' -Raw|ConvertFrom-Json).version
    if ($version -notmatch '^\d+\.\d+\.\d+$') {throw '无效版本号'}
    $label="DouShanLuma-SelfCheck-win-x64-v$version"
    if ($Suffix) { $label+='-'+$Suffix }
    $dest=Join-Path $target ($label+'.zip')
    if ((Test-Path -LiteralPath $dest) -or (Test-Path -LiteralPath ($dest+'.sha256'))) {
        throw '已存在该版本自检包，请使用不同的 Suffix 保留旧包'
    }
    $base=Join-Path $target ('checks/'+[guid]::NewGuid().ToString('N'))
    $publish=Join-Path $base 'publish'
    $stage=Join-Path $base 'DouShanLuma-SelfCheck'
    $runtime=Join-Path $stage 'runtime'
    $notices=Join-Path $runtime 'ThirdParty'
    $null=New-Item -ItemType Directory -Path $publish,$notices -Force
    $zip=[IO.Compression.ZipFile]::OpenRead($archive)
    try{
        function Get-DslCheckEntry([string]$Name){
            $item=$zip.GetEntry('DouShanLuma/'+$Name)
            if (!$item -or !$item.Length) {throw "运行包缺少 $Name"}
            return $item
        }
        $reader=[IO.StreamReader]::new((Get-DslCheckEntry 'build-info.json').Open())
        try{$build=$reader.ReadToEnd()|ConvertFrom-Json}finally{$reader.Dispose()}
        if ($build.version -ne $version -or $build.platform -ne 'win-x64') {throw '运行包版本与源码不符'}
        $stream=(Get-DslCheckEntry 'DouShanLuma.Agent.dll').Open()
        try{$workerHash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream))}
        finally{$stream.Dispose()}
        foreach ($item in 'runtime/node.exe','dist/server.cjs','runtime/LICENSE'){
            [IO.Compression.ZipFileExtensions]::ExtractToFile((Get-DslCheckEntry $item),(Join-Path $runtime (Split-Path $item -Leaf)))
        }
        foreach ($item in 'DotNet-LICENSE.txt','DotNet-ThirdPartyNotices.txt','JavaScript.txt','NuGet.txt'){
            [IO.Compression.ZipFileExtensions]::ExtractToFile((Get-DslCheckEntry "ThirdParty/$item"),(Join-Path $notices $item))
        }
    }finally{$zip.Dispose()}
    & $DotNet publish tools/switch-check/SwitchCheck.csproj -o $publish -c Release -r win-x64 --self-contained true --nologo -p:PublishSingleFile=true -p:DebugType=None -p:DebugSymbols=false -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true "-p:ReleaseDriverSHA256=$workerHash"
    if ($LASTEXITCODE){throw '自检窗口构建失败，或打入的桌面组件与 Windows 包不一致'}
    $exe=Join-Path $stage 'DouShanLuma.Check.exe'
    Copy-Item -LiteralPath (Join-Path $publish 'DouShanLuma.Check.exe') -Destination $exe
    Copy-Item -LiteralPath 'tests/windows-e2e/test-home.mjs' -Destination $runtime
    foreach($name in 'check.mjs','trial.mjs','core-host.cjs','index.html','panel.css','panel.js'){
        Copy-Item -LiteralPath (Join-Path 'tools/switch-check' $name) -Destination $runtime
    }
    Copy-Item -LiteralPath 'LICENSE' -Destination (Join-Path $notices 'Project-LICENSE.txt')
    Copy-Item -LiteralPath 'tools/switch-check/使用说明.txt' -Destination $stage
    $hashes=[ordered]@{}
    foreach ($file in (Get-ChildItem -LiteralPath $stage -Recurse -File|Sort-Object FullName)){
        $rel=[IO.Path]::GetRelativePath($runtime,$file.FullName).Replace('\','/')
        $hashes[$rel]=(Get-FileHash -LiteralPath $file.FullName).Hash.ToLowerInvariant()
    }
    [ordered]@{
        version=$version
        runtimeSHA256=$sha
        driverSHA256=$workerHash.ToLowerInvariant()
        files=$hashes
    }|ConvertTo-Json -Depth 4 |Set-Content -LiteralPath (Join-Path $runtime 'identity.json') -Encoding utf8
    if ((Get-FileHash -LiteralPath $archive).Hash -ne $sha) {throw '打包期间源文件已变更'}
    $temp=Join-Path $base 'selfcheck.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($stage,$temp,[IO.Compression.CompressionLevel]::Fastest,$true)
    $verify=[IO.Compression.ZipFile]::OpenRead($temp)
    try{
        if ($verify.Entries.Count -ne 1+$hashes.Count) {throw '自检归档数量异常'}
        foreach($entry in $verify.Entries) {
            if (!$entry.FullName.StartsWith('DouShanLuma-SelfCheck/') -or $entry.FullName.Contains('..')) {throw '异常归档路径'}
            $inputStream=$entry.Open()
            try{$actual=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($inputStream))}
            finally{$inputStream.Dispose()}
            if ($actual -ne (Get-FileHash -LiteralPath (Join-Path $base $entry.FullName)).Hash) {throw '归档内容不符'}
        }
    }finally{$verify.Dispose()}
    Copy-Item -LiteralPath $temp -Destination $dest
    $packed=(Get-FileHash -LiteralPath $dest).Hash.ToLowerInvariant()
    "$packed  $label.zip" |Set-Content -LiteralPath ($dest+'.sha256') -Encoding ascii
    [ordered]@{file=$dest;version=$version;sha256=$packed;runtimeSha256=$sha;files=1+$hashes.Count;bytes=(Get-Item -LiteralPath $dest).Length}|ConvertTo-Json -Compress
}finally{Pop-Location}
