# Installs the pinned Microsoft WebView2 SDK components into the current user cache.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$sdkVersion = '1.0.3800.47'
$packageHash = 'EASM6IwWa38ppWP825SH1xusVyN3fNCpi1xaDnHP80RVGgvCdBCwyw+Egqns3sdFSkWtDSp66Zj8NH6tFVmIiQ=='
$architecture = if ([System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString() -eq 'Arm64') { 'arm64' } elseif ([Environment]::Is64BitProcess) { 'x64' } else { 'x86' }
$loaderHashes = @{
    x64 = '86545b66cdb0603bc26b626fb9ad610cb6e71f28d468f5ea66df23b03dda96d5'
    x86 = '161dc6673084a31f64670ace8e61cb0e1b55af815b6c7c8217a0cdd8503454e2'
    arm64 = 'a0de1844933a10c898f833771a85f0ab9a0e3c745d4715f63d2d9730f9416025'
}
$expected = @{
    'Microsoft.Web.WebView2.Core.dll' = '4b50632e5ddfb83b185ebddeb5e1fb233a05aeeda9cfdec96bee269e11c5b49d'
    'Microsoft.Web.WebView2.WinForms.dll' = '6ac2725b90837eba6cb3aab84c57f8927aa43dabdcdb00d1701b29aa1bbca50d'
    'WebView2Loader.dll' = $loaderHashes[$architecture]
}
$cacheRoot = Join-Path $env:LOCALAPPDATA "BaijiahaoWorkspace\webview2\$sdkVersion\$architecture"

function Test-Components([string]$directory) {
    foreach ($name in $expected.Keys) {
        $file = Join-Path $directory $name
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $false }
        $info = Get-Item -LiteralPath $file -Force
        if ($info.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return $false }
        if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected[$name]) { return $false }
    }
    return $true
}

if (-not (Test-Components $cacheRoot)) {
    if (Test-Path -LiteralPath $cacheRoot) { throw 'Existing WebView2 components failed integrity verification.' }
    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('bjh-wv2-' + [guid]::NewGuid().ToString('N'))
    [void](New-Item -ItemType Directory -Path $tempRoot)
    $package = Join-Path $tempRoot 'webview2.nupkg'
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $client = New-Object System.Net.WebClient
        try { $client.DownloadFile("https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$sdkVersion/microsoft.web.webview2.$sdkVersion.nupkg", $package) }
        finally { $client.Dispose() }
        $stream = [System.IO.File]::OpenRead($package)
        $sha = [System.Security.Cryptography.SHA512]::Create()
        try { $actual = [Convert]::ToBase64String($sha.ComputeHash($stream)) }
        finally { $sha.Dispose(); $stream.Dispose() }
        if ($actual -ne $packageHash) { throw 'WebView2 package failed integrity verification.' }
        $components = Join-Path $tempRoot 'components'
        [void](New-Item -ItemType Directory -Path $components)
        $archive = [System.IO.Compression.ZipFile]::OpenRead($package)
        try {
            $entries = @{
                'Microsoft.Web.WebView2.Core.dll' = 'lib/net462/Microsoft.Web.WebView2.Core.dll'
                'Microsoft.Web.WebView2.WinForms.dll' = 'lib/net462/Microsoft.Web.WebView2.WinForms.dll'
                'WebView2Loader.dll' = "runtimes/win-$architecture/native/WebView2Loader.dll"
                'LICENSE.txt' = 'LICENSE.txt'
            }
            foreach ($name in $entries.Keys) {
                $entry = $archive.GetEntry($entries[$name])
                if ($null -eq $entry) { throw 'Missing WebView2 package component.' }
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $components $name), $false)
            }
        } finally { $archive.Dispose() }
        if (-not (Test-Components $components)) { throw 'WebView2 component failed integrity verification.' }
        [void](New-Item -ItemType Directory -Force -Path (Split-Path -Parent $cacheRoot))
        Move-Item -LiteralPath $components -Destination $cacheRoot
    } finally { Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue }
}

$env:Path = $cacheRoot + ';' + $env:Path
Add-Type -Path (Join-Path $cacheRoot 'Microsoft.Web.WebView2.Core.dll')
Add-Type -Path (Join-Path $cacheRoot 'Microsoft.Web.WebView2.WinForms.dll')
