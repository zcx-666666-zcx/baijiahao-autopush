Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

try { . (Join-Path $PSScriptRoot 'Get-WebView2.ps1') }
catch {
    [void][System.Windows.Forms.MessageBox]::Show('无法加载工作台组件。请检查网络连接与 WebView2 Runtime，然后重新启动。', '工作台不可用', 'OK', 'Error')
    exit 1
}

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
if ($principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
    [void][System.Windows.Forms.MessageBox]::Show('请在当前 Windows 用户桌面以普通权限打开客户端和 ego lite，不要使用管理员方式运行。', '请使用普通权限', 'OK', 'Warning')
    exit 1
}

$script:root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$script:agent = Join-Path $script:root 'local-agent\agent.mjs'
$script:process = $null
$script:outputTask = $null
$script:errorTask = $null
$script:mode = ''
$script:node = $null
$script:pairRequest = $false
$script:workspaceUri = $null
$script:configuredWorkspaceUri = $null
$script:pendingConfiguredUri = $null
$utf8 = New-Object System.Text.UTF8Encoding($false)

# Windows apps started from Explorer may have an old PATH after ego-lite installation.
$paths = @($env:Path, [Environment]::GetEnvironmentVariable('Path', 'User'), [Environment]::GetEnvironmentVariable('Path', 'Machine')) | Where-Object { $_ }
$env:Path = [Environment]::ExpandEnvironmentVariables(($paths -join ';'))

$form = New-Object System.Windows.Forms.Form
$form.Text = '百家号内容工作台 - 本机客户端'
$form.StartPosition = 'CenterScreen'
$form.Size = New-Object System.Drawing.Size(1280, 820)
$form.MinimumSize = New-Object System.Drawing.Size(800, 620)
$form.BackColor = [System.Drawing.Color]::FromArgb(248, 250, 249)
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)

$root = New-Object System.Windows.Forms.TableLayoutPanel
$root.Dock = 'Fill'
$root.Padding = New-Object System.Windows.Forms.Padding(24)
$root.ColumnCount = 1
$root.RowCount = 7
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 50))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 62))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 50))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 52))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 46))) | Out-Null
$advancedRow = New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 0)
$root.RowStyles.Add($advancedRow) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 100))) | Out-Null
$tabs = New-Object System.Windows.Forms.TabControl
$tabs.Dock = 'Fill'
$workspaceTab = New-Object System.Windows.Forms.TabPage
$workspaceTab.Text = '内容工作台'
$settingsTab = New-Object System.Windows.Forms.TabPage
$settingsTab.Text = '本机连接'
$tabs.TabPages.Add($workspaceTab)
$tabs.TabPages.Add($settingsTab)
$form.Controls.Add($tabs)
$settingsTab.Controls.Add($root)

$browser = New-Object Microsoft.Web.WebView2.WinForms.WebView2
$browser.Dock = 'Fill'
$creation = New-Object Microsoft.Web.WebView2.WinForms.CoreWebView2CreationProperties
$creation.UserDataFolder = Join-Path $env:LOCALAPPDATA 'BaijiahaoWorkspace\browser'
$browser.CreationProperties = $creation
$workspaceTab.Controls.Add($browser)

$heading = New-Object System.Windows.Forms.Label
$heading.Text = '本机连接'
$heading.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 17, [System.Drawing.FontStyle]::Bold)
$heading.Dock = 'Fill'
$root.Controls.Add($heading, 0, 0)

$status = New-Object System.Windows.Forms.Label
$status.Text = '自动发布暂未开放。'
$status.ForeColor = [System.Drawing.Color]::FromArgb(45, 89, 87)
$status.Dock = 'Fill'
$root.Controls.Add($status, 0, 1)

$actions = New-Object System.Windows.Forms.FlowLayoutPanel
$actions.Dock = 'Fill'
$root.Controls.Add($actions, 0, 2)
$identify = New-Object System.Windows.Forms.Button
$identify.Text = '确认百家号'
$identify.AutoSize = $true
$actions.Controls.Add($identify)
$toggle = New-Object System.Windows.Forms.Button
$toggle.Text = '启动连接'
$toggle.AutoSize = $true
$actions.Controls.Add($toggle)
$check = New-Object System.Windows.Forms.Button
$check.Text = '检查浏览器'
$check.AutoSize = $true
$actions.Controls.Add($check)

$dependency = New-Object System.Windows.Forms.Label
$dependency.Text = '正在检查浏览器...'
$dependency.Dock = 'Fill'
$root.Controls.Add($dependency, 0, 3)

$advancedToggle = New-Object System.Windows.Forms.Button
$advancedToggle.Text = '高级设置'
$advancedToggle.AutoSize = $true
$advancedToggle.Anchor = 'Left'
$root.Controls.Add($advancedToggle, 0, 4)

$advanced = New-Object System.Windows.Forms.TableLayoutPanel
$advanced.Dock = 'Fill'
$advanced.ColumnCount = 1
$advanced.RowCount = 5
$advanced.Visible = $false
$advanced.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 28))) | Out-Null
$advanced.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 42))) | Out-Null
$advanced.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 28))) | Out-Null
$advanced.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 42))) | Out-Null
$advanced.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 50))) | Out-Null
$root.Controls.Add($advanced, 0, 5)

$urlLabel = New-Object System.Windows.Forms.Label
$urlLabel.Text = '服务地址'
$urlLabel.Dock = 'Fill'
$advanced.Controls.Add($urlLabel, 0, 0)
$urlInput = New-Object System.Windows.Forms.TextBox
$urlInput.Dock = 'Top'
$advanced.Controls.Add($urlInput, 0, 1)
$tokenLabel = New-Object System.Windows.Forms.Label
$tokenLabel.Text = '设备凭证'
$tokenLabel.Dock = 'Fill'
$advanced.Controls.Add($tokenLabel, 0, 2)
$tokenInput = New-Object System.Windows.Forms.TextBox
$tokenInput.UseSystemPasswordChar = $true
$tokenInput.Dock = 'Top'
$advanced.Controls.Add($tokenInput, 0, 3)
$advancedActions = New-Object System.Windows.Forms.FlowLayoutPanel
$advancedActions.Dock = 'Fill'
$advanced.Controls.Add($advancedActions, 0, 4)
$save = New-Object System.Windows.Forms.Button
$save.Text = '保存连接'
$save.AutoSize = $true
$advancedActions.Controls.Add($save)
$open = New-Object System.Windows.Forms.Button
$open.Text = '打开工作台'
$open.AutoSize = $true
$advancedActions.Controls.Add($open)

$tooltip = New-Object System.Windows.Forms.ToolTip
$tooltip.SetToolTip($tokenInput, '一般情况下无需填写。')
$tooltip.SetToolTip($identify, '检查已登录的百家号。')

function Refresh-Dependencies {
    $nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $egoCommand = Get-Command ego-browser.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $script:node = if ($nodeCommand) { $nodeCommand.Source } else { $null }
    if (-not $nodeCommand) { $dependency.Text = '客户端缺少运行组件，请重新安装。' }
    elseif (-not $egoCommand) { $dependency.Text = '请先安装并打开 ego lite。' }
    else { $dependency.Text = '已找到 ego lite。' }
}

function Set-Controls {
    $running = $null -ne $script:process
    $matched = $script:workspaceUri -and $script:configuredWorkspaceUri -and
        [string]::Equals($script:workspaceUri.AbsoluteUri, $script:configuredWorkspaceUri.AbsoluteUri, [StringComparison]::Ordinal)
    $save.Enabled = -not $running
    $identify.Enabled = -not $running -and $matched
    $urlInput.Enabled = -not $running
    $tokenInput.Enabled = -not $running
    $open.Enabled = -not $running
    $toggle.Text = if ($running -and $script:mode -eq 'run') { '停止连接' } else { '启动连接' }
    $toggle.Enabled = ((-not $running) -and $matched) -or $script:mode -eq 'run'
}

function Add-Status($event) {
    if (-not $event -or -not $event.state) { return }
    $messages = @{
        configured = '已准备好。自动发布暂未开放。'; identity_required = '请先确认百家号。';
        browser_unavailable = '请先打开 ego lite。'; offline = '无法连接，请检查网络。';
        device_revoked = '本机连接已失效，请重新连接。'; paused = '本机已连接。自动发布暂未开放。';
        stopped = '连接已停止。自动发布暂未开放。'; error = '操作未完成，请重试。'
    }
    if ($event.state -eq 'identity_pending' -and $event.message -is [string]) {
        $tail = [regex]::Match($event.message, '\d{4}')
        $status.Text = if ($tail.Success) { "已找到百家号（尾号 $($tail.Value)），请在工作台确认。" } else { '请在工作台确认百家号。' }
    }
    elseif ($messages[[string]$event.state]) { $status.Text = $messages[[string]$event.state] }
}

function Resolve-WorkspaceUri([string]$value) {
    $uri = $null
    $value = $value.Trim()
    if ($value -match '%(?:2f|2e|5c)' -or $value.Contains('\') -or
        -not [Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$uri) -or
        -not ($uri.Scheme -eq 'https' -or ($uri.Scheme -eq 'http' -and $uri.IsLoopback)) -or
        $uri.UserInfo -or $uri.Query -or $uri.Fragment) { return $null }
    $builder = [UriBuilder]::new($uri)
    $builder.Path = $uri.AbsolutePath.TrimEnd('/') + '/'
    return $builder.Uri
}

function Same-WorkspaceOrigin([string]$value) {
    $uri = $null
    if (-not $script:workspaceUri -or $value -match '%(?:2f|2e|5c)' -or $value.Contains('\') -or
        -not [Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$uri)) { return $false }
    return $uri.Scheme -eq $script:workspaceUri.Scheme -and $uri.DnsSafeHost -eq $script:workspaceUri.DnsSafeHost -and
        $uri.Port -eq $script:workspaceUri.Port -and $uri.AbsolutePath.StartsWith($script:workspaceUri.AbsolutePath, [StringComparison]::Ordinal)
}

function Complete-BridgePair([bool]$ok) {
    if (-not $script:pairRequest) { return }
    $script:pairRequest = $false
    if (-not $browser.CoreWebView2 -or -not (Same-WorkspaceOrigin $browser.Source.AbsoluteUri)) { return }
    $message = if ($ok) { '设备已连接。' } else { '设备连接失败，请检查服务与设备状态。' }
    $json = @{ ok = $ok; message = $message } | ConvertTo-Json -Compress
    [void]$browser.CoreWebView2.ExecuteScriptAsync("window.dispatchEvent(new CustomEvent('localAgentPairResult',{detail:$json}))")
}

function Start-Agent([string]$mode, [string]$inputJson = '') {
    if ($script:process) { return }
    if ($mode -in @('identify', 'run') -and (-not $script:workspaceUri -or -not $script:configuredWorkspaceUri -or
        -not [string]::Equals($script:workspaceUri.AbsoluteUri, $script:configuredWorkspaceUri.AbsoluteUri, [StringComparison]::Ordinal))) {
        $status.Text = '请先在工作台连接这台电脑。'
        return
    }
    Refresh-Dependencies
    if (-not $script:node -or -not (Test-Path -LiteralPath $script:agent -PathType Leaf)) {
        $status.Text = '客户端缺少运行组件，请重新安装。'
        return
    }
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $script:node
    $start.Arguments = '"' + $script:agent + '" ' + $mode + $(if ($mode -eq 'configure') { ' --stdin-json' } else { '' })
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = $utf8
    $start.StandardErrorEncoding = $utf8
    $child = New-Object System.Diagnostics.Process
    $child.StartInfo = $start
    try {
        if (-not $child.Start()) { throw 'start failed' }
        $script:process = $child
        $script:mode = $mode
        $script:errorTask = $child.StandardError.ReadToEndAsync()
        $script:outputTask = $child.StandardOutput.ReadLineAsync()
        if ($mode -eq 'configure') { $child.StandardInput.Write($inputJson) }
        $child.StandardInput.Close()
        $status.Text = if ($mode -eq 'identify') { '正在确认百家号...' } elseif ($mode -eq 'configure') { '正在连接...' } else { '正在启动连接...' }
        Set-Controls
    } catch {
        $child.Dispose()
        $script:process = $null
        $status.Text = '无法启动，请检查客户端后重试。'
        Set-Controls
    }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 250
$timer.Add_Tick({
    if (-not $script:process) { return }
    try {
        $count = 0
        while ($script:outputTask -and $script:outputTask.IsCompleted -and $count -lt 20) {
            $line = $script:outputTask.GetAwaiter().GetResult()
            if ($null -eq $line) { $script:outputTask = $null; break }
            try { Add-Status ($line | ConvertFrom-Json -ErrorAction Stop) } catch { }
            $script:outputTask = $script:process.StandardOutput.ReadLineAsync()
            $count++
        }
        if ($script:process.HasExited -and -not $script:outputTask) {
            $exitCode = $script:process.ExitCode
            $script:process.Dispose()
            $script:process = $null
            if ($script:mode -eq 'configure') {
                if ($exitCode -eq 0 -and $script:pendingConfiguredUri) { $script:configuredWorkspaceUri = $script:pendingConfiguredUri }
                $script:pendingConfiguredUri = $null
                Complete-BridgePair ($exitCode -eq 0)
            }
            if ($exitCode -ne 0) { $status.Text = '操作未完成，请检查连接后重试。' }
            elseif ($script:mode -eq 'run') { $status.Text = '连接已停止。自动发布暂未开放。' }
            $script:mode = ''
            Set-Controls
        }
    } catch {
        $status.Text = '连接出现问题，请重新打开客户端。'
    }
})
$timer.Start()

$advancedToggle.Add_Click({
    $advanced.Visible = -not $advanced.Visible
    $advancedRow.Height = if ($advanced.Visible) { 190 } else { 0 }
    $advancedToggle.Text = if ($advanced.Visible) { '收起高级设置' } else { '高级设置' }
})
$check.Add_Click({ Refresh-Dependencies })
$save.Add_Click({
    $url = $urlInput.Text.Trim()
    $token = $tokenInput.Text.Trim()
    if (-not $url -or -not $token) { $status.Text = '请填写服务地址和设备凭证。'; return }
    $script:pendingConfiguredUri = Resolve-WorkspaceUri $url
    if (-not $script:pendingConfiguredUri) { $status.Text = '服务地址无效，请检查后重试。'; return }
    $payload = @{ url = $url; token = $token } | ConvertTo-Json -Compress
    $tokenInput.Clear()
    Start-Agent 'configure' $payload
    $payload = $null; $token = $null
})
$identify.Add_Click({ Start-Agent 'identify' })
$toggle.Add_Click({
    if ($script:process -and $script:mode -eq 'run') {
        # Publishing is disabled in the current agent; no active publish may be interrupted.
        try { $script:process.Kill() } catch { $status.Text = '停止失败，请关闭客户端后重试。' }
    } elseif (-not $script:process) { Start-Agent 'run' }
})
$open.Add_Click({
    $uri = Resolve-WorkspaceUri $urlInput.Text
    if (-not $uri) { $status.Text = '请输入 HTTPS 服务地址，或本机 HTTP 地址。'; return }
    $script:workspaceUri = $uri
    $browser.Source = $uri
    Set-Controls
    if (-not $script:configuredWorkspaceUri -or -not [string]::Equals($uri.AbsoluteUri, $script:configuredWorkspaceUri.AbsoluteUri, [StringComparison]::Ordinal)) {
        $status.Text = '请先在工作台连接这台电脑。'
    }
    $tabs.SelectedTab = $workspaceTab
})
$form.Add_FormClosing({
    $timer.Stop()
    if ($script:process -and -not $script:process.HasExited) { try { $script:process.Kill() } catch { } }
})

$configPath = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.baijiahao-autopush\device.dpapi'
if (Test-Path -LiteralPath $configPath -PathType Leaf) {
    try {
        $info = Get-Item -LiteralPath $configPath -Force
        if ($info.Length -gt 32768 -or ($info.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Invalid file' }
        Add-Type -AssemblyName System.Security
        $ciphertext = [System.IO.File]::ReadAllBytes($configPath)
        $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($ciphertext, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
        $saved = [System.Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json
        if ($saved.url -is [string]) {
            $script:configuredWorkspaceUri = Resolve-WorkspaceUri $saved.url
            if ($script:configuredWorkspaceUri) { $urlInput.Text = $script:configuredWorkspaceUri.AbsoluteUri; $status.Text = '已准备好。自动发布暂未开放。' }
        }
        [Array]::Clear($plain, 0, $plain.Length)
        $saved = $null
    } catch { $status.Text = '无法读取设备配置，请重新配置。' }
}
if (-not $urlInput.Text) { $urlInput.Text = 'https://zhanhui.cloud/baijiahao/' }
Refresh-Dependencies
Set-Controls
$browser.Add_CoreWebView2InitializationCompleted({
    param($sender, $args)
    if (-not $args.IsSuccess) { $status.Text = '工作台组件启动失败。'; $tabs.SelectedTab = $settingsTab; return }
    $browser.CoreWebView2.Settings.AreDevToolsEnabled = $false
    $browser.CoreWebView2.Settings.AreDefaultContextMenusEnabled = $false
    $browser.CoreWebView2.Add_NavigationStarting({
        param($sender, $args)
        if (-not (Same-WorkspaceOrigin $args.Uri)) { $args.Cancel = $true }
    })
    $browser.CoreWebView2.Add_NewWindowRequested({ param($sender, $args) $args.Handled = $true })
    $browser.CoreWebView2.Add_DownloadStarting({ param($sender, $args) $args.Cancel = $true })
    $browser.CoreWebView2.Add_PermissionRequested({
        param($sender, $args)
        $args.State = [Microsoft.Web.WebView2.Core.CoreWebView2PermissionState]::Deny
    })
    $browser.CoreWebView2.Add_WebMessageReceived({
        param($sender, $args)
        if (-not (Same-WorkspaceOrigin $args.Source) -or -not (Same-WorkspaceOrigin $browser.Source.AbsoluteUri)) { return }
        try { $data = $args.WebMessageAsJson | ConvertFrom-Json -ErrorAction Stop } catch { return }
        if ($data.type -ne 'device_pair' -or $data.token -isnot [string] -or $data.token -notmatch '^[A-Za-z0-9_-]{32,256}$') { return }
        if ($script:process) {
            $script:pairRequest = $true
            Complete-BridgePair $false
            return
        }
        $script:pairRequest = $true
        $script:pendingConfiguredUri = $script:workspaceUri
        $payload = @{ url = $script:workspaceUri.AbsoluteUri.TrimEnd('/'); token = $data.token } | ConvertTo-Json -Compress
        Start-Agent 'configure' $payload
        $payload = $null
        if (-not $script:process) { Complete-BridgePair $false }
    })
})
$form.Add_Shown({
    $uri = Resolve-WorkspaceUri $urlInput.Text
    if ($uri) { $script:workspaceUri = $uri; $browser.Source = $uri; Set-Controls }
    else { $tabs.SelectedTab = $settingsTab; $status.Text = '暂时无法打开工作台，请检查连接设置。' }
})
[void]$form.ShowDialog()
