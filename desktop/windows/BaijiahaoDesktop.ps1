Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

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
$utf8 = New-Object System.Text.UTF8Encoding($false)

# Windows apps started from Explorer may have an old PATH after ego-lite installation.
$paths = @($env:Path, [Environment]::GetEnvironmentVariable('Path', 'User'), [Environment]::GetEnvironmentVariable('Path', 'Machine')) | Where-Object { $_ }
$env:Path = [Environment]::ExpandEnvironmentVariables(($paths -join ';'))

$form = New-Object System.Windows.Forms.Form
$form.Text = '百家号内容工作台 - 本机客户端'
$form.StartPosition = 'CenterScreen'
$form.Size = New-Object System.Drawing.Size(720, 680)
$form.MinimumSize = New-Object System.Drawing.Size(620, 590)
$form.BackColor = [System.Drawing.Color]::FromArgb(248, 250, 249)
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)

$root = New-Object System.Windows.Forms.TableLayoutPanel
$root.Dock = 'Fill'
$root.Padding = New-Object System.Windows.Forms.Padding(24)
$root.ColumnCount = 1
$root.RowCount = 9
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 50))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 52))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 34))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 50))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 34))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 50))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 48))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Absolute, 48))) | Out-Null
$root.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 100))) | Out-Null
$form.Controls.Add($root)

$heading = New-Object System.Windows.Forms.Label
$heading.Text = '百家号内容工作台'
$heading.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 17, [System.Drawing.FontStyle]::Bold)
$heading.Dock = 'Fill'
$root.Controls.Add($heading, 0, 0)

$status = New-Object System.Windows.Forms.Label
$status.Text = '尚未启动。自动发布尚未开放。'
$status.ForeColor = [System.Drawing.Color]::FromArgb(45, 89, 87)
$status.Dock = 'Fill'
$root.Controls.Add($status, 0, 1)

$urlLabel = New-Object System.Windows.Forms.Label
$urlLabel.Text = '服务地址'
$urlLabel.Dock = 'Fill'
$root.Controls.Add($urlLabel, 0, 2)
$urlInput = New-Object System.Windows.Forms.TextBox
$urlInput.Dock = 'Top'
$root.Controls.Add($urlInput, 0, 3)

$tokenLabel = New-Object System.Windows.Forms.Label
$tokenLabel.Text = '设备令牌'
$tokenLabel.Dock = 'Fill'
$root.Controls.Add($tokenLabel, 0, 4)
$tokenInput = New-Object System.Windows.Forms.TextBox
$tokenInput.UseSystemPasswordChar = $true
$tokenInput.Dock = 'Top'
$root.Controls.Add($tokenInput, 0, 5)

$actions = New-Object System.Windows.Forms.FlowLayoutPanel
$actions.Dock = 'Fill'
$root.Controls.Add($actions, 0, 6)
$save = New-Object System.Windows.Forms.Button
$save.Text = '保存设备配置'
$save.AutoSize = $true
$actions.Controls.Add($save)
$identify = New-Object System.Windows.Forms.Button
$identify.Text = '核验登录身份'
$identify.AutoSize = $true
$actions.Controls.Add($identify)
$toggle = New-Object System.Windows.Forms.Button
$toggle.Text = '启动'
$toggle.AutoSize = $true
$actions.Controls.Add($toggle)
$open = New-Object System.Windows.Forms.Button
$open.Text = '打开工作台'
$open.AutoSize = $true
$actions.Controls.Add($open)

$dependency = New-Object System.Windows.Forms.Label
$dependency.Text = '正在检查本机依赖...'
$dependency.Dock = 'Fill'
$root.Controls.Add($dependency, 0, 7)
$activity = New-Object System.Windows.Forms.ListBox
$activity.Dock = 'Fill'
$activity.IntegralHeight = $false
$root.Controls.Add($activity, 0, 8)

$tooltip = New-Object System.Windows.Forms.ToolTip
$tooltip.SetToolTip($tokenInput, '令牌只在设备创建时显示。配置完成后无需再次输入。')
$tooltip.SetToolTip($identify, '读取本机 ego lite 中登录的百家号身份候选。')

function Refresh-Dependencies {
    $nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $egoCommand = Get-Command ego-browser.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $script:node = if ($nodeCommand) { $nodeCommand.Source } else { $null }
    $nodeText = if ($nodeCommand) { '已检测到 Node.js' } else { '未检测到 Node.js 20+' }
    $egoText = if ($egoCommand) { '已检测到 ego lite 控制程序' } else { '未检测到 ego lite 控制程序' }
    $dependency.Text = "$nodeText；$egoText"
}

function Set-Controls {
    $running = $null -ne $script:process
    $save.Enabled = -not $running
    $identify.Enabled = -not $running
    $urlInput.Enabled = -not $running
    $tokenInput.Enabled = -not $running
    $toggle.Text = if ($running -and $script:mode -eq 'run') { '停止' } else { '启动' }
    $toggle.Enabled = (-not $running) -or $script:mode -eq 'run'
}

function Add-Status($event) {
    if (-not $event -or -not $event.state) { return }
    if ($event.message -is [string]) { $status.Text = $event.message }
    $names = @{
        configured = '设备已配置'; identity_pending = '等待账号确认'; identity_required = '等待身份核验';
        browser_unavailable = '浏览器不可用'; offline = '服务连接失败'; device_revoked = '设备已撤销';
        paused = '自动发布未开放'; stopped = '已停止'; error = '操作失败'
    }
    $name = $names[[string]$event.state]
    if (-not $name) { $name = '状态已更新' }
    $activity.Items.Insert(0, ('{0:HH:mm}  {1}' -f (Get-Date), $name))
    while ($activity.Items.Count -gt 20) { $activity.Items.RemoveAt($activity.Items.Count - 1) }
}

function Start-Agent([string]$mode, [string]$inputJson = '') {
    if ($script:process) { return }
    Refresh-Dependencies
    if (-not $script:node -or -not (Test-Path -LiteralPath $script:agent -PathType Leaf)) {
        $status.Text = '请安装 Node.js 20 或更新版本，并确认本机执行器文件完整。'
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
        $status.Text = if ($mode -eq 'identify') { '正在核验登录身份...' } elseif ($mode -eq 'configure') { '正在连接设备...' } else { '正在启动本机执行器...' }
        Set-Controls
    } catch {
        $child.Dispose()
        $script:process = $null
        $status.Text = '无法启动本机执行器，请检查 Node.js 和文件路径。'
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
            if ($exitCode -ne 0) { $status.Text = '执行器已停止，请检查本机依赖和设备连接。' }
            elseif ($script:mode -eq 'run') { $status.Text = '本机执行器已停止。' }
            $script:mode = ''
            Set-Controls
        }
    } catch {
        $status.Text = '读取客户端状态失败，请重新启动客户端。'
    }
})
$timer.Start()

$save.Add_Click({
    $url = $urlInput.Text.Trim()
    $token = $tokenInput.Text.Trim()
    if (-not $url -or -not $token) { $status.Text = '请输入服务地址和工作台提供的设备令牌。'; return }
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
    $uri = $null
    if ([Uri]::TryCreate($urlInput.Text.Trim(), [UriKind]::Absolute, [ref]$uri) -and
        ($uri.Scheme -eq 'https' -or ($uri.Scheme -eq 'http' -and $uri.IsLoopback)) -and
        -not $uri.UserInfo) { Start-Process $uri.AbsoluteUri }
    else { $status.Text = '请输入 HTTPS 服务地址，或本机 HTTP 地址。' }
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
        if ($saved.url -is [string]) { $urlInput.Text = $saved.url; $status.Text = '已读取设备配置，可以启动执行器。' }
        [Array]::Clear($plain, 0, $plain.Length)
        $saved = $null
    } catch { $status.Text = '无法读取设备配置，请重新配置。' }
}
Refresh-Dependencies
Set-Controls
[void]$form.ShowDialog()
