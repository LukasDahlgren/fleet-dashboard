<#
.SYNOPSIS
  Fetch and verify an official Node.js 20+ LTS build into a Fleet-owned directory.

.DESCRIPTION
  Downloads from nodejs.org, checks SHA-256 from SHASUMS256.txt, and unpacks the
  zip under %LOCALAPPDATA%\fleet\node. Does not need a separate Node install.

.EXAMPLE
  .\bundle-node.ps1
  .\bundle-node.ps1 -Dest D:\fleet-node
  .\bundle-node.ps1 -Force
#>
[CmdletBinding()]
param(
    [string]$Dest = '',
    [switch]$Force,
    [switch]$PrintPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$MinMajor = 20
$IndexUrl = 'https://nodejs.org/dist/index.json'
$AllowedHost = 'nodejs.org'

if (-not $Dest) {
    if ($env:FLEET_NODE_DIR) { $Dest = $env:FLEET_NODE_DIR }
    elseif ($env:LOCALAPPDATA) { $Dest = Join-Path $env:LOCALAPPDATA 'fleet\node' }
    else { $Dest = Join-Path $HOME 'AppData\Local\fleet\node' }
}

$NodeExe = Join-Path $Dest 'node.exe'

function Get-NodeMajor([string]$Bin) {
    try {
        $ver = & $Bin -p "process.versions.node.split('.')[0]" 2>$null
        if ($ver -match '^\d+$') { return [int]$ver }
    } catch { }
    return 0
}

if ($PrintPath) {
    if (Test-Path $NodeExe) { Write-Output $NodeExe; exit 0 }
    Write-Error "No bundled Node at $NodeExe"
    exit 1
}

if (-not $Force -and (Test-Path $NodeExe) -and (Get-NodeMajor $NodeExe) -ge $MinMajor) {
    Write-Host "Node.js is already bundled at $NodeExe"
    exit 0
}

function Assert-NodeUrl([string]$Url) {
    $uri = [Uri]$Url
    if ($uri.Scheme -ne 'https' -or $uri.Host -ne $AllowedHost -or -not $uri.AbsolutePath.StartsWith('/dist/')) {
        throw 'Node.js download left nodejs.org.'
    }
}

function Get-NodeFile([string]$Url, [string]$OutFile) {
    Assert-NodeUrl $Url
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing -UserAgent 'Fleet-Dashboard'
}

function Get-NodeArch {
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
    switch -Regex ($arch) {
        'ARM64' { return 'arm64' }
        'AMD64' { return 'x64' }
        default { throw "No official Node.js build for Windows $arch." }
    }
}

$arch = Get-NodeArch
$fileKey = if ($arch -eq 'arm64') { 'win-arm64-zip' } else { 'win-x64-zip' }

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("fleet-node-" + [guid]::NewGuid().ToString('n'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $indexFile = Join-Path $tmp 'index.json'
    Get-NodeFile $IndexUrl $indexFile
    $index = Get-Content -Raw -Path $indexFile | ConvertFrom-Json
    $release = $null
    foreach ($rel in $index) {
        if (-not $rel.lts) { continue }
        $version = [string]$rel.version
        if ($version -notmatch '^v\d+\.\d+\.\d+$') { continue }
        $major = [int]($version.TrimStart('v').Split('.')[0])
        if ($major -lt $MinMajor) { continue }
        if (@($rel.files) -notcontains $fileKey) { continue }
        $release = $rel
        break
    }
    if (-not $release) { throw "No official Node.js $MinMajor+ LTS build for Windows $arch." }

    $version = [string]$release.version
    $archive = "node-$version-win-$arch.zip"
    $sumsFile = Join-Path $tmp 'SHASUMS256.txt'
    $archiveFile = Join-Path $tmp $archive
    Get-NodeFile "https://nodejs.org/dist/$version/SHASUMS256.txt" $sumsFile
    Get-NodeFile "https://nodejs.org/dist/$version/$archive" $archiveFile

    $expected = $null
    foreach ($line in Get-Content -Path $sumsFile) {
        if ($line -match '^([a-fA-F0-9]{64})\s+\*?(.+)$' -and $Matches[2].Trim() -eq $archive) {
            $expected = $Matches[1].ToLowerInvariant()
            break
        }
    }
    if (-not $expected) { throw "No SHA-256 for $archive." }

    $got = (Get-FileHash -Path $archiveFile -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($got -ne $expected) {
        Remove-Item -Force $archiveFile
        throw 'SHA-256 did not match for the Node.js download.'
    }

    $unpack = Join-Path $tmp 'unpack'
    Expand-Archive -LiteralPath $archiveFile -DestinationPath $unpack -Force
    $extracted = Join-Path $unpack "node-$version-win-$arch"
    $extractedNode = Join-Path $extracted 'node.exe'
    if (-not (Test-Path $extractedNode)) { throw 'The Node.js archive has no node.exe.' }

    $staged = "$Dest.installing"
    if (Test-Path $staged) { Remove-Item -Recurse -Force $staged }
    New-Item -ItemType Directory -Path (Split-Path $Dest) -Force | Out-Null
    Copy-Item -Path $extracted -Destination $staged -Recurse
    Set-Content -Path (Join-Path $staged 'VERSION') -Value $version -Encoding ASCII
    if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest }
    Move-Item -Path $staged -Destination $Dest
    Write-Host "Installed Node.js $version at $NodeExe"
} finally {
    if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
}
