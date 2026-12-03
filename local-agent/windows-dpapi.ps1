param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('protect', 'unprotect')]
    [string]$Operation
)

$ErrorActionPreference = 'Stop'
try {
    Add-Type -AssemblyName System.Security
    $text = [Console]::In.ReadToEnd().Trim()
    if ($text.Length -gt 65536) { throw 'Input too large' }
    $bytes = [Convert]::FromBase64String($text)
    if ($Operation -eq 'protect') {
        $result = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    } else {
        $result = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    }
    [Console]::Out.Write([Convert]::ToBase64String($result))
} catch {
    exit 1
}
