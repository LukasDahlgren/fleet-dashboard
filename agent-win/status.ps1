$ErrorActionPreference = 'SilentlyContinue'

$scheme = (& powercfg /getactivescheme) -join ' '
$planName = if ($scheme -match '\(([^)]+)\)') { $Matches[1] } else { 'Unknown' }
$planGuid = if ($scheme -match '([0-9a-fA-F-]{36})') { $Matches[1].ToLower() } else { '' }
$locked = [bool](Get-Process -Name 'LogonUI' -ErrorAction SilentlyContinue)

$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 LoadPercentage
$os = Get-CimInstance Win32_OperatingSystem
$ramTotalGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
$ramUsedGb  = [math]::Round(($os.TotalVisibleMemorySize - $os.FreePhysicalMemory) / 1MB, 1)
$uptimeSec  = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalSeconds)

$disk = Get-Volume -DriveLetter C
$diskFreeGb = [math]::Round($disk.SizeRemaining / 1GB, 0)
$diskTotalGb = [math]::Round($disk.Size / 1GB, 0)

$net = Get-NetAdapterStatistics -Name 'Ethernet'
$rxBytes = if ($net) { [double]$net.ReceivedBytes } else { 0 }
$txBytes = if ($net) { [double]$net.SentBytes } else { 0 }

$vc = Get-CimInstance Win32_VideoController | Where-Object { $_.Name -like '*NVIDIA*' } | Select-Object -First 1
$hz = if ($vc -and $vc.CurrentRefreshRate) { [int]$vc.CurrentRefreshRate } else { 0 }

$procNames = @('Lumex', 'caddy', 'sshd', 'tailscaled')
$procs = @{}
foreach ($n in $procNames) {
    $procs[$n] = [bool](Get-Process -Name $n -ErrorAction SilentlyContinue)
}

$caddySvc = Get-Service -Name 'LumexWebShareCaddy' -ErrorAction SilentlyContinue
$gatewaySvc = Get-Service -Name 'LumexWebShareGateway' -ErrorAction SilentlyContinue
$caddyRunning = [bool]($caddySvc -and $caddySvc.Status -eq 'Running')
$gatewayRunning = [bool]($gatewaySvc -and $gatewaySvc.Status -eq 'Running')
$procs['caddy'] = $caddyRunning -or $procs['caddy']
$procs['gateway'] = $gatewayRunning

$browserListening = [bool](Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort 47102 -State Listen -ErrorAction SilentlyContinue)

$bloatList = @('ArmouryCrateService', 'AsusFanControlService', 'DiagTrack', 'LightingService', 'ROG Live Service', 'SysMain', 'WSearch')
$bloatRunning = @(Get-Service -Name $bloatList -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Running' } | Select-Object -ExpandProperty Name)

$cores = [Environment]::ProcessorCount
# Every running process, summed per name. Get-Process supplies the real names (including idle
# processes); the perf class only adds CPU, joined by process ID.
$nameById = @{}
$cpuByName = @{}
foreach ($p in Get-Process) {
    if ($p.Id -eq 0) { continue }
    $nameById[[int]$p.Id] = $p.ProcessName
    if (-not $cpuByName.ContainsKey($p.ProcessName)) { $cpuByName[$p.ProcessName] = [double]0 }
}
foreach ($row in Get-CimInstance Win32_PerfFormattedData_PerfProc_Process) {
    $rowId = [int]$row.IDProcess
    if ($rowId -eq 0 -or -not $nameById.ContainsKey($rowId)) { continue }
    $cpuByName[$nameById[$rowId]] += [double]$row.PercentProcessorTime
}
$processes = @($cpuByName.GetEnumerator() |
    Sort-Object -Property @{ Expression = 'Value'; Descending = $true }, @{ Expression = 'Key'; Descending = $false } |
    ForEach-Object {
        [PSCustomObject]@{
            name = [string]$_.Key
            pct  = [math]::Round($_.Value / $cores, 1)
        }
    })
$top = @($processes | Where-Object { $_.pct -gt 0 -and $_.name -ne 'Memory Compression' } | Select-Object -First 8)

[PSCustomObject]@{
    planName         = $planName
    planGuid         = $planGuid
    locked           = $locked
    cpuPct           = if ($cpu -and $null -ne $cpu.LoadPercentage) { [int]$cpu.LoadPercentage } else { 0 }
    ramUsedGb        = $ramUsedGb
    ramTotalGb       = $ramTotalGb
    uptimeSec        = $uptimeSec
    diskFreeGb       = $diskFreeGb
    diskTotalGb      = $diskTotalGb
    rxBytes          = $rxBytes
    txBytes          = $txBytes
    hz               = $hz
    services         = $procs
    lumexHost        = @{
        appRunning       = [bool]$procs['Lumex']
        caddyRunning     = $caddyRunning
        gatewayRunning   = $gatewayRunning
        browserListening = $browserListening
    }
    bloatRunning     = $bloatRunning
    bloatTotal       = $bloatList.Count
    topProcs         = $top
    processes        = $processes
} | ConvertTo-Json -Compress -Depth 4
