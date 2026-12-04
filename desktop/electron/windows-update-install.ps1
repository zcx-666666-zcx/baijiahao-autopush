param(
    [Parameter(Mandatory=$true)][string]$Archive,
    [Parameter(Mandatory=$true)][string]$Workspace,
    [Parameter(Mandatory=$true)][string]$Version,
    [Parameter(Mandatory=$true)][string]$Sha256,
    [Parameter(Mandatory=$true)][int]$AppPid
)
$ErrorActionPreference = 'Stop'
$stage = $null
$installed = $null
$shortcutUpdated = $false
$shortcutBytes = $null
$shortcutExisted = $false
try {
    if ($Version -notmatch '^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$' -or $Sha256 -notmatch '^[a-f0-9]{64}$') { throw 'Invalid update information' }
    if ((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Sha256) { throw 'Update verification failed' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead($Archive)
    try {
        if ($zip.Entries.Count -gt 20000) { throw 'Too many files in update' }
        $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
        $total = 0L
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName.Replace('\', '/')
            if (-not $name.StartsWith('Baijiahao Workspace-win32-x64/', [StringComparison]::Ordinal) -or
                $name -match '(^|/)\.\.?(/|$)|:|[\x00-\x1f]' -or -not $seen.Add($name)) { throw 'Invalid update path' }
            if (($entry.ExternalAttributes -shr 16 -band 0xF000) -eq 0xA000) { throw 'Links in update are not supported' }
            $total += $entry.Length
            if ($total -gt 2GB) { throw 'Update exceeds extraction limit' }
        }
        $target = Join-Path $Workspace "versions\$Version"
        if (Test-Path -LiteralPath $target) { throw 'Version directory already exists' }
        New-Item -ItemType Directory -Path (Join-Path $Workspace 'versions') -Force | Out-Null
        $stage = Join-Path $Workspace ('versions\.update-' + [guid]::NewGuid().ToString('N'))
        [System.IO.Compression.ZipFile]::ExtractToDirectory($Archive, $stage)
    } finally { $zip.Dispose() }
    $source = Join-Path $stage 'Baijiahao Workspace-win32-x64'
    if (-not (Test-Path -LiteralPath (Join-Path $source 'Baijiahao Workspace.exe') -PathType Leaf)) { throw 'Application missing from update' }
    $process = Get-Process -Id $AppPid -ErrorAction SilentlyContinue
    if ($process) { $process.WaitForExit(30000) | Out-Null; if (-not $process.HasExited) { throw 'Close the previous version and retry' } }
    Move-Item -LiteralPath $source -Destination $target
    $installed = $target
    $exe = Join-Path $target 'Baijiahao Workspace.exe'
    $shortcutPath = Join-Path $Workspace 'Open Workspace.lnk'
    $shortcutExisted = Test-Path -LiteralPath $shortcutPath -PathType Leaf
    if ($shortcutExisted) { $shortcutBytes = [System.IO.File]::ReadAllBytes($shortcutPath) }
    $shortcutTemp = Join-Path $stage 'new.lnk'
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcutTemp)
    $shortcut.TargetPath = $exe
    $shortcut.WorkingDirectory = $target
    $shortcut.Save()
    Move-Item -LiteralPath $shortcutTemp -Destination $shortcutPath -Force
    $shortcutUpdated = $true
    Start-Process -FilePath $exe -WorkingDirectory $target
    $installed = $null
} catch {
    if ($shortcutUpdated) {
        try {
            if ($shortcutExisted) { [System.IO.File]::WriteAllBytes($shortcutPath, $shortcutBytes) }
            else { Remove-Item -LiteralPath $shortcutPath -Force }
        } catch {}
    }
    if ($installed -and (Test-Path -LiteralPath $installed)) { Remove-Item -LiteralPath $installed -Recurse -Force -ErrorAction SilentlyContinue }
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show("Update failed: $($_.Exception.Message)`nThe previous version is still available.", 'Baijiahao Workspace') | Out-Null
} finally {
    if ($stage -and (Test-Path -LiteralPath $stage)) { Remove-Item -LiteralPath $stage -Recurse -Force }
    Remove-Item -LiteralPath $Archive -Force -ErrorAction SilentlyContinue
    $archiveDir = Split-Path -Parent $Archive
    if ((Split-Path -Leaf $archiveDir) -like 'baijiahao-update-*') { Remove-Item -LiteralPath $archiveDir -Force -ErrorAction SilentlyContinue }
}
