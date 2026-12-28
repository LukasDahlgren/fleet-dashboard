<#
.SYNOPSIS
  Install or remove the Tailscale-only PC Status Dashboard background service (port 8787).

.DESCRIPTION
  Registers a Scheduled Task (PCDashboard) running Node.js hidden at logon with Highest privileges
  so Remote/Normal buttons work from your phone without UAC prompts.
  Adds a Windows Firewall rule scoped strictly to TCP 8787 on the Tailscale interface.

.EXAMPLE
  .\setup-dashboard.ps1 -Install -Elevate
  .\setup-dashboard.ps1 -Remove -Elevate
#>
[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$Remove,
    [switch]$Elevate,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $Install -and -not $Remove) {
    Write-Host "Specify -Install or -Remove (add -Elevate if not Admin)." -ForegroundColor Yellow
    exit 1
}

function Test-IsAdmin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p  = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($Elevate -and -not (Test-IsAdmin) -and -not $DryRun) {
    $argsList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
    if ($Install) { $argsList += '-Install' }
    if ($Remove)  { $argsList += '-Remove' }
    Start-Process powershell.exe -Verb RunAs -ArgumentList $argsList
    exit 0
}

$TaskName = 'PCDashboard'
$RuleName = 'PC Dashboard (Tailscale 8787)'
$ServerJs = Join-Path $PSScriptRoot 'server.js'
$NodeExe  = (Get-Command node.exe -ErrorAction Stop).Source
$VbsPath  = Join-Path $PSScriptRoot 'run-hidden.vbs'
$Port     = 8787

if ($Remove) {
    if ($DryRun) {
        Write-Host "[DRY-RUN] Stop & remove task '$TaskName' and firewall rule '$RuleName'" -ForegroundColor Yellow
        exit 0
    }
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like "*pc-dashboard*server.js*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Host "[REMOVED] $TaskName and firewall rule removed." -ForegroundColor Green
    exit 0
}

if (-not (Test-IsAdmin) -and -not $DryRun) {
    throw "Administrator privileges required. Re-run with -Elevate (or from an Admin/SSH shell)."
}

$vbsContent = "Set sh = CreateObject(`"WScript.Shell`")`r`nsh.Run `"`"`"$NodeExe`"`" `"`"$ServerJs`"`"`", 0, False`r`n"

if ($DryRun) {
    Write-Host "[DRY-RUN] Write hidden launcher: $VbsPath" -ForegroundColor Yellow
    Write-Host "[DRY-RUN] Register task '$TaskName' (AtLogon +15s, Highest, InteractiveToken)" -ForegroundColor Yellow
    Write-Host "[DRY-RUN] Add firewall rule '$RuleName' (TCP $Port, Tailscale interface only)" -ForegroundColor Yellow
    Write-Host "[DRY-RUN] Start task immediately" -ForegroundColor Yellow
    exit 0
}

Set-Content -Path $VbsPath -Value $vbsContent -Encoding ASCII

$userId   = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$userName = [Security.Principal.WindowsIdentity]::GetCurrent().Name

$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Tailscale-only mobile PC status dashboard (port $Port).</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <Delay>PT15S</Delay>
      <UserId>$userName</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$userId</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Hidden>true</Hidden>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>"$VbsPath"</Arguments>
    </Exec>
  </Actions>
</Task>
"@

# Stop any prior instance cleanly
Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like "*pc-dashboard*server.js*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Register-ScheduledTask -TaskName $TaskName -Xml $xml -Force | Out-Null
Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -InterfaceAlias 'Tailscale' -Profile Any | Out-Null

Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 2
$tsIp = (& tailscale ip -4 | Select-Object -First 1).Trim()
Write-Host "[INSTALLED] Dashboard running at http://${tsIp}:${Port}" -ForegroundColor Green
