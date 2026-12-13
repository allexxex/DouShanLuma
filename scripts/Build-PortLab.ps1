# Build a disposable local integration port from the verified standalone check.
# It never installs or starts the real tray.
[CmdletBinding()]
param(
    [switch]$StageOnly,
    [ValidatePattern('^[A-Za-z0-9_-]{1,22}$')][string]$Suffix,
    [ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Candidate
)
$ErrorActionPreference='Stop'
$root=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
Push-Location -LiteralPath $root
try {
    $release=Join-Path $root 'artifacts'
    $scope=@{}
    if ($Candidate){
        $release=Join-Path $release "candidates/$Candidate"
        $scope.Candidate=$Candidate
    }
    $id = & .\scripts\Verify-SwitchCheck.ps1 @scope | ConvertFrom-Json
    if ($id.result -ne 'verified' -or $id.realContacts -ne $false) {throw '请先校验独立自检包'}
    $version=$id.version
    $base=Join-Path $release ('lab/'+[guid]::NewGuid().ToString('N'))
    $stage=Join-Path $base 'DouShanLuma-PortLab'
    $engine=Join-Path $stage 'engine'
    $lab=Join-Path $stage 'lab'
    $archive=(Resolve-Path -LiteralPath (Join-Path $release "DouShanLuma-SelfCheck-win-x64-v$version.zip")).Path
    if ((Get-FileHash -LiteralPath $archive).Hash -ne $id.selfCheckSha256) {throw '自检组件已变化'}
    $label="DouShanLuma-PortLab-win-x64-v$version"
    if ($Suffix) {$label+='-'+$Suffix}
    $zip=Join-Path $release "$label.zip"
    if (!$StageOnly -and ((Test-Path -LiteralPath $zip) -or (Test-Path -LiteralPath "$zip.sha256"))) {
        throw '同名联调包已存在，请更换 Suffix'
    }
    $null=New-Item -ItemType Directory -Path $lab
    [IO.Compression.ZipFile]::ExtractToDirectory($archive,(Join-Path $base 'extract'))
    Copy-Item -LiteralPath (Join-Path $base 'extract/DouShanLuma-SelfCheck') -Destination $engine -Recurse
    $runtime=Join-Path $engine 'runtime'
    $settings=Get-Content -LiteralPath (Join-Path $runtime 'identity.json') -Raw |ConvertFrom-Json
    if ($settings.version -ne $version -or $settings.runtimeSHA256 -ne $id.runtimeSha256) {throw '版本不一致'}
    foreach ($f in $settings.files.PSObject.Properties) {
        $src=(Resolve-Path -LiteralPath (Join-Path $runtime $f.Name)).Path
        if (!$src.StartsWith($engine+'\',[StringComparison]::OrdinalIgnoreCase) -or (Get-FileHash -LiteralPath $src).Hash -ne $f.Value) {
            throw '独立自检文件摘要不符'
        }
    }
    $compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $exe=Join-Path $stage 'DouShanLuma.Lab.exe'
    $launcher=(Resolve-Path -LiteralPath 'tools/port-lab/Launcher.cs').Path
    if (!(Get-Content -LiteralPath $launcher -Raw).Contains('AssemblyVersion("'+$version+'.0")')) {throw '需要更新联调启动器版本'}
    & $compiler /nologo /codepage:65001 /platform:x64 /target:winexe /warnaserror+ /optimize+ /r:System.Windows.Forms.dll "/out:$exe" $launcher
    if ($LASTEXITCODE -or !(Test-Path -LiteralPath $exe)) {throw '联调启动器构建失败'}
    $files=[ordered]@{}
    foreach ($name in 'start.mjs','desktop.mjs','session.mjs','page.html','view.css','view.js','example.mjs') {
        $path=Join-Path 'tools/port-lab' $name
        if ($name -match '\.m?js$') {
            & node --check $path
            if ($LASTEXITCODE) {throw "脚本检查失败 $name"}
        }
        Copy-Item -LiteralPath $path -Destination $lab
        $files[$name]=(Get-FileHash -LiteralPath (Join-Path $lab $name)).Hash.ToLowerInvariant()
    }
    Copy-Item -LiteralPath 'tools/port-lab/Guide.txt' -Destination (Join-Path $stage '使用说明.txt')
    $marker=[ordered]@{ version=$version; runtime=$id.runtimeSha256; worker=$settings.driverSHA256
        launcherSource=(Get-FileHash -LiteralPath $launcher).Hash.ToLowerInvariant()
        core=$settings.files.'server.cjs'; selfCheck=$id.selfCheckSha256; files=$files; kind='isolated-port-lab' }
    $marker|ConvertTo-Json -Depth 5|Set-Content -LiteralPath (Join-Path $lab 'release.json') -Encoding utf8
    $result=[ordered]@{version=$version; stage=$stage; runtime=$id.runtimeSha256; source=$id.selfCheckSha256}
    if (!$StageOnly) {
        $built=Join-Path $base 'verified.zip'
        [IO.Compression.ZipFile]::CreateFromDirectory($stage,$built,[IO.Compression.CompressionLevel]::Fastest,$true)
        $check=[IO.Compression.ZipFile]::OpenRead($built)
        try {
            if ($check.Entries.Count -ne @(Get-ChildItem -LiteralPath $stage -Recurse -File).Count) {throw '联调包文件数不符'}
            foreach ($entry in $check.Entries) {
                if (!$entry.FullName.StartsWith('DouShanLuma-PortLab/') -or $entry.FullName.Contains('..') -or
                    $entry.FullName -match '(\.sqlite|\.sqlite3|\.key|\.log|visible-chat\.json|connection\.json|\.pfx)$') {throw '联调包文件名异常'}
                $stream=$entry.Open()
                try {$digest=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream))}
                finally {$stream.Dispose()}
                if ($digest -ne (Get-FileHash -LiteralPath (Join-Path $base $entry.FullName)).Hash) {throw '联调包校验失败'}
            }
            $result.members=$check.Entries.Count
        } finally {$check.Dispose()}
        [IO.File]::Copy($built,$zip,$false)
        $result.archive=$zip
        $result.sha256=(Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
        $result.bytes=(Get-Item -LiteralPath $zip).Length
        ($result.sha256+'  '+[IO.Path]::GetFileName($zip)) |Set-Content -LiteralPath "$zip.sha256" -Encoding ascii
    }
    $result|ConvertTo-Json -Compress
}finally { Pop-Location }
