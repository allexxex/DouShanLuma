[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Archive,
    [string]$Report,
    [switch]$ExpectLoginWindow,
    [switch]$FixtureOnly,
    [switch]$InspectorHelpOnly,
    [string]$TestRoot
)
$ErrorActionPreference = 'Stop'
if ($ExpectLoginWindow -and $FixtureOnly) { throw '官方登录窗口与模拟客户端不能同时选择' }
if ($InspectorHelpOnly -and !$FixtureOnly) { throw '独立探针启动检查只适用于隔离测试' }
$archivePath=(Resolve-Path -LiteralPath $Archive).Path
$checksum=(Get-FileHash -LiteralPath $archivePath).Hash.ToLowerInvariant()
$recorded=(Get-Content -LiteralPath ($archivePath+'.sha256') -Raw).Split(' ')[0]
if($checksum -ne $recorded) {throw '发布包校验失败'}
if (!$TestRoot) { $TestRoot=Join-Path ([IO.Path]::GetTempPath()) ('dsl-package-'+[guid]::NewGuid().ToString('N')) }
if (Test-Path -LiteralPath $TestRoot) { throw '运行包验证目录必须是新目录' }
New-Item -ItemType Directory -Path $testRoot|Out-Null
tar.exe -xf $archivePath -C $testRoot
if($LASTEXITCODE) {throw '解包失败'}
$appDir=(Resolve-Path -LiteralPath (Join-Path $testRoot 'DouShanLuma')).Path
$agentExe=Join-Path $appDir 'DouShanLuma.Agent.exe'
$nodeExe=Join-Path $appDir 'runtime/node.exe'
$listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$listener.Start()
$port=$listener.LocalEndpoint.Port
$listener.Stop()
$previousData=$env:DSL_HOME
$previousPort=$env:DSL_PORT
$env:DSL_HOME=Join-Path $testRoot 'data'
$env:DSL_PORT=[string]$port
$base="http://127.0.0.1:$port"
function Wait-For([scriptblock]$Check,[string]$Label) {
    $watch=[Diagnostics.Stopwatch]::StartNew()
    while($watch.Elapsed.TotalSeconds -lt 30) {
        try { $v=& $Check; if($v){ return $v } } catch {}
        Start-Sleep -Milliseconds 300
    }
    throw "超时 $Label"
}
function Ready {
    $status=Invoke-RestMethod ($base+'/api/status') -TimeoutSec 2
    if($status.agent){return $status}
}
function Verified-Child($owner) {
    $children=Get-CimInstance Win32_Process -Filter ("ParentProcessId="+$owner.Id+" AND Name='node.exe'")
    $children|Where-Object { $_.ExecutablePath -and [IO.Path]::GetFullPath($_.ExecutablePath) -eq [IO.Path]::GetFullPath($nodeExe) }|Select-Object -First 1
}
function Verified-Worker($owner) {
    $children=Get-CimInstance Win32_Process -Filter ("ParentProcessId="+$owner.Id+" AND Name='DouShanLuma.Agent.exe'")
    $children | Where-Object {
        $_.ExecutablePath -and [IO.Path]::GetFullPath($_.ExecutablePath) -eq [IO.Path]::GetFullPath($agentExe) -and
        $_.CommandLine -match ('--desktop-worker\s+'+$owner.Id+'\s+\d+(\s|$)')
    } | Select-Object -First 1
}
function Reliability {
    Invoke-RestMethod ($base+'/api/reliability') -TimeoutSec 2
}
$checks=@()
$agent=$null
try {
    $inspector=Join-Path $appDir 'DouShanLuma.Inspector.exe'
    $inspectArgs = @('--raw')
    $startArgs = @{FilePath=$agentExe;WorkingDirectory=$appDir;WindowStyle='Hidden';PassThru=$true}
    if ($FixtureOnly) {
        $inspectArgs += '--fixture'
        $startArgs.ArgumentList = @('--fixture')
    }
    if ($InspectorHelpOnly) {
        # Do not traverse a different test's actively changing WinForms tree.
        $helpText = & $inspector --help
        if ($LASTEXITCODE -or ($helpText -join ' ') -notmatch 'DouShanLuma\.Inspector') {throw '探针启动失败'}
        $checks+='inspector CLI launched, no UIA tree inspected'
    } else {
        $probe=& $inspector @inspectArgs | ConvertFrom-Json
        if($LASTEXITCODE -ne 0){throw '发布版探针退出异常'}
        if($ExpectLoginWindow -and !($probe.windows|Where-Object login)){throw '未观察到预期的官方登录窗口'}
        $checks+='self-contained inspector from extracted zip'
    }
    $agent=Start-Process @startArgs
    $status=Wait-For { Ready } 'Agent/Core 通信'
    if($status.enabled -or ($ExpectLoginWindow -and $status.agent.state -ne 'login_required')){throw '首次启动状态不符'}
    if((Invoke-WebRequest ($base+'/') -UseBasicParsing).StatusCode -ne 200){throw '控制台资源不可用'}
    $checks+='tray, bundled Node, IPC and WebUI with fresh user data'
    $old=Wait-For {Verified-Child $agent} '获取自有 Core'
    $firstDesktop=Wait-For {Verified-Worker $agent} '获取自有桌面进程'
    Stop-Process -Id $firstDesktop.ProcessId -Force
    $desktop=Wait-For {
        $n=Verified-Worker $agent
        if($n -and $n.ProcessId -ne $firstDesktop.ProcessId -and (Ready) -and (Reliability).workerRestarts -eq 1){return $n}
    } '桌面进程自动恢复'
    if((Verified-Child $agent).ProcessId -ne $old.ProcessId) { throw '桌面进程故障波及 Core' }
    $checks+='supervisor recovered only the terminated desktop worker, IPC reconnected'
    Stop-Process -Id $old.ProcessId -Force
    $new=Wait-For {
        $n=Verified-Child $agent
        if($n -and $n.ProcessId -ne $old.ProcessId -and (Ready) -and (Reliability).coreRestarts -eq 1){return $n}
    } 'Core 自动恢复'
    if((Verified-Worker $agent).ProcessId -ne $desktop.ProcessId) { throw 'Core 故障波及桌面进程' }
    $checks+='supervisor recovered a forcibly terminated Core'
    Stop-Process -Id $agent.Id -Force
    Wait-For {!(Get-Process -Id $new.ProcessId -ErrorAction SilentlyContinue)} '随 Agent 退出的 Core'|Out-Null
    $checks+='Windows job cleaned up Core on abrupt Agent exit'
    Wait-For {!(Get-Process -Id $desktop.ProcessId -ErrorAction SilentlyContinue)} '随 Agent 退出的桌面进程'|Out-Null
    $checks+='Windows job cleaned up desktop worker on abrupt tray exit'
    $agent=Start-Process @startArgs
    $status=Wait-For { Ready } '托盘重启'
    $checks+='same data directory reopened successfully'
    $result=[ordered]@{checksum=$checksum;fixtureOnly=[bool]$FixtureOnly;state=$status.agent.state;version=$status.agent.version;autoReply=$status.enabled;passed=$checks;finished=[DateTime]::UtcNow.ToString('o')}
    if($Report){ $result|ConvertTo-Json -Depth 4 |Set-Content -LiteralPath $Report -Encoding utf8 }
    $result|ConvertTo-Json -Depth 4
}finally {
    if($agent -and !$agent.HasExited){$agent.Kill();$agent.WaitForExit(5000)|Out-Null}
    $env:DSL_HOME=$previousData
    $env:DSL_PORT=$previousPort
}
