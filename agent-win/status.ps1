$ErrorActionPreference = 'SilentlyContinue'

$scheme = (& powercfg /getactivescheme) -join ' '
$planName = if ($scheme -match '\(([^)]+)\)') { $Matches[1] } else { 'Unknown' }
$planGuid = if ($scheme -match '([0-9a-fA-F-]{36})') { $Matches[1].ToLower() } else { '' }

$allProcs = @(Get-Process)
$procNameSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$nameById = @{}
$cpuByName = @{}
foreach ($p in $allProcs) {
    $pname = $p.ProcessName
    if ($pname) { [void]$procNameSet.Add($pname) }
    if ($p.Id -eq 0) { continue }
    $nameById[[int]$p.Id] = $pname
    if (-not $cpuByName.ContainsKey($pname)) { $cpuByName[$pname] = [double]0 }
}
$locked = $procNameSet.Contains('LogonUI')

$cpuPerf = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" | Select-Object -First 1
$cpuPct = if ($cpuPerf -and $null -ne $cpuPerf.PercentProcessorTime) {
    [int]$cpuPerf.PercentProcessorTime
} else {
    $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 LoadPercentage
    if ($cpu -and $null -ne $cpu.LoadPercentage) { [int]$cpu.LoadPercentage } else { 0 }
}

$os = Get-CimInstance Win32_OperatingSystem
$ramTotalGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
$ramUsedGb  = [math]::Round(($os.TotalVisibleMemorySize - $os.FreePhysicalMemory) / 1MB, 1)
$uptimeSec  = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalSeconds)

$diskFreeGb = 0
$diskTotalGb = 0
try {
    $drive = [System.IO.DriveInfo]::new('C')
    if ($drive.IsReady) {
        $diskFreeGb = [math]::Round($drive.AvailableFreeSpace / 1GB, 0)
        $diskTotalGb = [math]::Round($drive.TotalSize / 1GB, 0)
    }
} catch {}

$rxBytes = [double]0
$txBytes = [double]0
try {
    $nic = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object { $_.Name -eq 'Ethernet' } | Select-Object -First 1
    if ($nic) {
        $stats = $nic.GetIPv4Statistics()
        $rxBytes = [double]$stats.BytesReceived
        $txBytes = [double]$stats.BytesSent
    }
} catch {}

$vc = Get-CimInstance Win32_VideoController | Where-Object { $_.Name -like '*NVIDIA*' } | Select-Object -First 1
$hz = if ($vc -and $vc.CurrentRefreshRate) { [int]$vc.CurrentRefreshRate } else { 0 }

$procNames = @('Lumex', 'caddy', 'sshd', 'tailscaled')
$procs = @{}
foreach ($n in $procNames) {
    $procs[$n] = $procNameSet.Contains($n)
}

$bloatList = @('ArmouryCrateService', 'AsusFanControlService', 'DiagTrack', 'LightingService', 'ROG Live Service', 'SysMain', 'WSearch')
$svcByName = @{}
foreach ($s in @(Get-Service -Name (@('LumexWebShareCaddy', 'LumexWebShareGateway') + $bloatList) -ErrorAction SilentlyContinue)) {
    $svcByName[$s.Name] = $s.Status
}
$caddyRunning = $svcByName['LumexWebShareCaddy'] -eq 'Running'
$gatewayRunning = $svcByName['LumexWebShareGateway'] -eq 'Running'
$procs['caddy'] = $caddyRunning -or $procs['caddy']
$procs['gateway'] = $gatewayRunning
$bloatRunning = @($bloatList | Where-Object { $svcByName[$_] -eq 'Running' })

$browserListening = $false
try {
    $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    foreach ($ep in $listeners) {
        if ($ep.Port -eq 47102 -and (
            $ep.Address.Equals([System.Net.IPAddress]::Loopback) -or
            $ep.Address.Equals([System.Net.IPAddress]::Any) -or
            $ep.Address.Equals([System.Net.IPAddress]::IPv6Loopback) -or
            $ep.Address.Equals([System.Net.IPAddress]::IPv6Any)
        )) {
            $browserListening = $true
            break
        }
    }
} catch {}

$cores = [Environment]::ProcessorCount
# Every running process, summed per name. Get-Process supplies the real names (including idle
# processes); the perf class only adds CPU, joined by process ID.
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
    cpuPct           = $cpuPct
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
