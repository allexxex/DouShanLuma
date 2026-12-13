[CmdletBinding()]
param(
    [string]$DotNet = 'dotnet',
    [string]$Cache = (Join-Path $env:LOCALAPPDATA 'DouShanLuma.Build'),
    [ValidatePattern('^[a-zA-Z0-9_-]{1,36}$')][string]$Candidate
)
$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Push-Location -LiteralPath $projectRoot
try {
    $dist = Join-Path $projectRoot 'artifacts'
    if ($Candidate) {
        $dist=Join-Path $dist "candidates/$Candidate"
        if (Test-Path -LiteralPath $dist){throw '该候选目录已存在，请使用新的构建编号'}
        $null=New-Item -ItemType Directory -Path $dist
    }
    $stage = Join-Path $projectRoot ('artifacts/builds/' + [guid]::NewGuid().ToString('N').Substring(0,12) + '/DouShanLuma')
    New-Item -ItemType Directory -Force $stage,$Cache | Out-Null
    pnpm install --frozen-lockfile
    if ($LASTEXITCODE) { throw '依赖安装失败' }
    pnpm build
    if ($LASTEXITCODE) { throw 'Core 或 WebUI 构建失败' }
    foreach ($project in @('apps/windows-agent/DouShanLuma.Agent.csproj','tools/uia-inspector/DouShanLuma.Inspector.csproj','tools/switch-check/SwitchCheck.csproj')) {
        & $DotNet publish $project -c Release -r win-x64 --self-contained true -p:DebugType=None -p:DebugSymbols=false -o $stage --nologo
        if ($LASTEXITCODE) { throw "发布失败 $project" }
    }
    $version='24.22.3'
    $sha='e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
    $name="node-v$version-win-x64"
    $zip=Join-Path $Cache "$name.zip"
    if (!(Test-Path -LiteralPath $zip) -or (Get-FileHash -LiteralPath $zip).Hash -ne $sha) {
        Invoke-WebRequest "https://nodejs.org/dist/v$version/$name.zip" -OutFile $zip
    }
    if ((Get-FileHash -LiteralPath $zip).Hash -ne $sha) { throw 'Node 官方包 SHA-256 校验失败' }
    $runtime=Join-Path $stage 'runtime'
    New-Item -ItemType Directory $runtime | Out-Null
    tar.exe -xf $zip -C $runtime --strip-components 1 "$name/node.exe" "$name/LICENSE"
    if ($LASTEXITCODE) { throw 'Node 解包失败' }
    Copy-Item -LiteralPath (Join-Path $projectRoot 'dist'),(Join-Path $projectRoot 'docs') -Destination $stage -Recurse
    Copy-Item -LiteralPath 'README.md','LICENSE','scripts/Install.ps1' -Destination $stage
    $projectVersion = (Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json).version
    # The built-in self-check uses the existing runtime, Core and Agent.
    # The portable ZIP checksum is only known after compression. This manifest
    # therefore identifies the individual components used for a local trial.
    $checkParts=@('../DouShanLuma.Agent.dll','../dist/server.cjs','../DouShanLuma.Check.exe',
        '../DouShanLuma.Check.dll','../DouShanLuma.Check.deps.json','../DouShanLuma.Check.runtimeconfig.json','node.exe')
    foreach ($script in 'check.mjs','trial.mjs','core-host.cjs','panel.css','panel.js','index.html','test-home.mjs') {
        $dir=if($script -eq 'test-home.mjs'){'tests/windows-e2e'}else{'tools/switch-check'}
        Copy-Item -LiteralPath (Join-Path $dir $script) -Destination $runtime
        $checkParts+=$script
    }
    $checkHashes=[ordered]@{}
    foreach ($relative in $checkParts) {
        $checkHashes[$relative]=(Get-FileHash -LiteralPath (Join-Path $runtime $relative)).Hash.ToLowerInvariant()
    }
    [ordered]@{
        kind='windows-runtime'
        version=$projectVersion
        driverSHA256=$checkHashes['../DouShanLuma.Agent.dll']
        files=$checkHashes
    }|ConvertTo-Json -Depth 4|Set-Content -LiteralPath (Join-Path $runtime 'identity.json') -Encoding utf8
    $agentVersion = (Get-Item -LiteralPath (Join-Path $stage 'DouShanLuma.Agent.exe')).VersionInfo.ProductVersion
    if (($agentVersion -split '\+')[0] -ne $projectVersion) { throw 'Windows Agent 和核心项目的版本号不一致' }
    [ordered]@{
        project = 'DouShanLuma'
        version = $projectVersion
        platform = 'win-x64'
        node = $version
        builtUtc = [DateTimeOffset]::UtcNow.ToString('o')
    } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stage 'build-info.json') -Encoding utf8
    $sdkRoot = Split-Path -Parent (Get-Command -Name $DotNet -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    node scripts/notices.mjs $stage $sdkRoot
    if ($LASTEXITCODE) { throw '生成第三方声明失败' }
    $target=Join-Path $dist 'DouShanLuma-win-x64-preview.zip'
    $newZip=Join-Path (Split-Path $stage) 'portable.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($stage,$newZip,[IO.Compression.CompressionLevel]::Optimal,$true,[Text.Encoding]::UTF8)
    Copy-Item -LiteralPath $newZip -Destination $target -Force
    Remove-Item -LiteralPath $newZip
    $sum=(Get-FileHash -LiteralPath $target).Hash.ToLowerInvariant()
    Set-Content -LiteralPath "$target.sha256" -Value "$sum  DouShanLuma-win-x64-preview.zip" -Encoding ascii
    Set-Content -LiteralPath (Join-Path $dist 'last-build.txt') -Value $stage -Encoding utf8
    Write-Output $target
    Write-Output $sum
} finally { Pop-Location }
