[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'DouShanLuma.Agent.exe'))) {
    throw '请从已解压的 Windows 发布包运行 Install.ps1。'
}
$base=Join-Path $env:LOCALAPPDATA 'Programs/DouShanLuma'
$destination=Join-Path $base ('preview-'+[guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Force $destination | Out-Null
Get-ChildItem -LiteralPath $PSScriptRoot | Copy-Item -Destination $destination -Recurse
$program=Join-Path $destination 'DouShanLuma.Agent.exe'
$shell=New-Object -ComObject WScript.Shell
$link=$shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'DouShanLuma.lnk'))
$link.TargetPath=$program
$link.WorkingDirectory=$destination
$link.Save()
Start-Process -FilePath $program -WorkingDirectory $destination -WindowStyle Hidden
Write-Output "已安装到 $destination"
