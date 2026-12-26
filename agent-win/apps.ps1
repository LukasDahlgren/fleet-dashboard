# Desktop apps in the Start menu, as { apps: [{ id, name, process }] }. The id is the shortcut's path.
# Microsoft Store apps have no .lnk file, so they aren't listed.
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

$shell = New-Object -ComObject WScript.Shell
$seen = @{}
$apps = foreach ($dir in [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('CommonPrograms')) {
    foreach ($file in Get-ChildItem -LiteralPath $dir -Recurse -Filter '*.lnk') {
        if ($file.BaseName -match 'uninstall|avinstallera') { continue }
        $link = $shell.CreateShortcut($file.FullName)
        if ($link.TargetPath -notmatch '\.exe$') { continue }
        $process = [IO.Path]::GetFileNameWithoutExtension($link.TargetPath)
        # Discord and similar start through Update.exe, which names the real program.
        if ($link.Arguments -match '--processStart[ =]"?([^"]+?)\.exe') { $process = $Matches[1] }
        # These share one program with unrelated windows, so running and Close would be about the wrong thing.
        if ($process -match '^(cmd|powershell|pwsh|control|mmc|wscript|cscript|rundll32)$') { continue }
        $key = "$($file.BaseName)|$process".ToLower()
        if ($seen[$key]) { continue }
        $seen[$key] = $true
        [PSCustomObject]@{ id = $file.FullName; name = $file.BaseName; process = $process }
    }
}
@{ apps = @($apps | Sort-Object name) } | ConvertTo-Json -Compress -Depth 3
