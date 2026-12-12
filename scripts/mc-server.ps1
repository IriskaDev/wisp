<#
.SYNOPSIS
  \u542f\u505c MC \u670d\u52a1\u5668\uff08\u8131\u79bb\u672c\u4f1a\u8bdd\u7684 Job\uff09\u3002

.DESCRIPTION
  **\u4e3a\u4ec0\u4e48\u8981\u8fd9\u4e2a**

  \u7528 `Start-Process` \u8d77\u7684\u8fdb\u7a0b\u4f1a\u8fdb\u540c\u4e00\u4e2a Windows Job\u3002
  \u672c\u73af\u5883\u91cc\u90a3\u4e2a Job \u5e26 `KILL_ON_JOB_CLOSE` \u8bed\u4e49\uff0c\u6240\u4ee5**\u4f1a\u8bdd\u4e00\u5173\uff0c
  java \u4e00\u8d77\u88ab\u6e05\u6389**\u2014\u2014\u8868\u73b0\u5c31\u662f\u300c\u5173\u6389\u5bf9\u8bdd\u7a97\u53e3\uff0cMC \u670d\u52a1\u5668\u4e5f\u6302\u4e86\u300d\u3002

  \u7528 WMI\uff08`Win32_Process.Create`\uff09\u8d77\u7684\u8fdb\u7a0b\uff0c\u7236\u8fdb\u7a0b\u662f `WmiPrvSE.exe`\uff0c
  **\u4e0d\u5728\u672c\u4f1a\u8bdd\u7684 Job \u91cc**\uff0c\u6240\u4ee5\u4f1a\u8bdd\u7ed3\u675f\u5b83\u7167\u5e38\u8dd1\u3002

.PARAMETER Action
  start / stop / restart / status

.PARAMETER ServerDir
  \u670d\u52a1\u5668\u76ee\u5f55\uff0c\u9ed8\u8ba4 D:\games\mc-ysm

.EXAMPLE
  .\scripts\mc-server.ps1 -Action start
  .\scripts\mc-server.ps1 -Action status
  .\scripts\mc-server.ps1 -Action restart
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('start', 'stop', 'restart', 'status')]
  [string]$Action,

  [string]$ServerDir = 'D:\games\mc-ysm'
)

$ErrorActionPreference = 'Stop'

function Get-McProcess {
  Get-CimInstance Win32_Process -Filter "Name='java.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*KnotServer*' -or $_.CommandLine -like "*$ServerDir*" }
}

function Test-ServerPort {
  (Test-NetConnection -ComputerName 127.0.0.1 -Port 25565 -WarningAction SilentlyContinue).TcpTestSucceeded
}

function Wait-Ready {
  param([int]$TimeoutSec = 120)
  $log = Join-Path $ServerDir 'logs\latest.log'
  for ($i = 0; $i -lt $TimeoutSec; $i++) {
    Start-Sleep -Seconds 1
    if (Test-ServerPort) {
      $text = Get-Content $log -Raw -ErrorAction SilentlyContinue
      if ($text -match 'Done \([\d.]+s\)! For help') { return $true }
    }
  }
  return $false
}

function Start-Mc {
  $existing = Get-McProcess
  if ($existing) {
    Write-Output "\u5df2\u5728\u8fd0\u884c\uff1apid=$($existing.ProcessId)"
    return
  }
  if (-not (Test-Path $ServerDir)) { throw "\u670d\u52a1\u5668\u76ee\u5f55\u4e0d\u5b58\u5728\uff1a$ServerDir" }

  $bat = Join-Path $ServerDir 'start-fabric.bat'
  if (-not (Test-Path $bat)) { throw "\u542f\u52a8\u811a\u672c\u4e0d\u5b58\u5728\uff1a$bat" }

  # \u5173\u952e\uff1a\u7528 WMI \u521b\u5efa\uff0c\u7236\u8fdb\u7a0b\u4f1a\u662f WmiPrvSE.exe\uff0c\u4e0d\u5728\u672c\u4f1a\u8bdd\u7684 Job \u91cc
  $cmd = "cmd.exe /c `"cd /d $ServerDir && start-fabric.bat`""
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine      = $cmd
    CurrentDirectory = $ServerDir
  }

  if ($r.ReturnValue -ne 0) { throw "WMI \u521b\u5efa\u8fdb\u7a0b\u5931\u8d25\uff0cReturnValue=$($r.ReturnValue)" }
  Write-Output "\u5df2\u542f\u52a8\uff1apid=$($r.ProcessId)\uff08\u7236\u8fdb\u7a0b WmiPrvSE\uff0c\u4e0d\u53d7\u672c\u4f1a\u8bdd\u5f71\u54cd\uff09"

  if (Wait-Ready) {
    Write-Output '\u5c31\u7eea\uff0825565 \u5df2\u5f00\uff09'
  } else {
    Write-Warning '120 \u79d2\u5185\u6ca1\u7b49\u5230\u5c31\u7eea\uff0c\u8bf7\u67e5\u770b logs\latest.log'
  }
}

function Stop-Mc {
  $procs = Get-McProcess
  if (-not $procs) { Write-Output '\u6ca1\u6709\u5728\u8fd0\u884c\u7684\u670d\u52a1\u5668\u8fdb\u7a0b'; return }
  foreach ($p in $procs) {
    Write-Output "\u505c\u6b62 pid=$($p.ProcessId)"
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    if (-not (Test-ServerPort)) { break }
  }
  if (Test-ServerPort) { Write-Warning '\u7aef\u53e3 25565 \u4ecd\u5728\u76d1\u542c' } else { Write-Output '\u5df2\u505c\u6b62' }
}

function Show-Status {
  $procs = Get-McProcess
  if ($procs) {
    foreach ($p in $procs) {
      $mb = [int]($p.WorkingSetSize / 1MB)
      $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)" -ErrorAction SilentlyContinue
      Write-Output "java pid=$($p.ProcessId)  ${mb}MB  \u7236\u8fdb\u7a0b=$($parent.Name)"
    }
  } else {
    Write-Output 'java \u672a\u8fd0\u884c'
  }
  Write-Output "\u7aef\u53e3 25565\uff1a$(Test-ServerPort)"
}

switch ($Action) {
  'start'   { Start-Mc }
  'stop'    { Stop-Mc }
  'restart' { Stop-Mc; Start-Sleep -Seconds 2; Start-Mc }
  'status'  { Show-Status }
}
