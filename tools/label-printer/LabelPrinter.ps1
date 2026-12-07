param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw '本客户端用于 Windows 电脑。' }
if ($PSVersionTable.PSVersion.Major -lt 5) { throw '当前系统 PowerShell 版本过低（Win7 需先安装 WMF 5.1、.NET 4.8 与 TLS 1.2 补丁，或换用 Win10/11 电脑）。' }
if ([Threading.Thread]::CurrentThread.ApartmentState -ne 'STA') { throw '请双击 启动标签打印.cmd 启动。' }
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, System.Security
Import-Module (Join-Path $PSScriptRoot 'PrinterCore.psm1') -Force
$script:rendererCode = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'LabelRenderer.cs'), [Text.Encoding]::UTF8)
Add-Type -TypeDefinition $script:rendererCode -ReferencedAssemblies System.Drawing
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
[Windows.Forms.Application]::EnableVisualStyles()
$script:instanceMutex = New-Object Threading.Mutex($false, ('Local\ElevenBakery.LabelPrinter.' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value))
try { $ownsMutex = $script:instanceMutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
if (-not $ownsMutex) {
    [Windows.Forms.MessageBox]::Show('标签打印客户端已经在运行，请使用已有窗口。', '十一的面包') | Out-Null
    $script:instanceMutex.Dispose()
    exit
}

$script:folder = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'ElevenBakery\LabelPrinter'
$script:configPath = Join-Path $script:folder 'device.dat'
$script:journalPath = Join-Path $script:folder 'journal.dat'
$script:device = $null
$script:journal = New-PrintJournal
$script:running = $false
$script:working = $false

function Save-Journal { Write-ProtectedJson $script:journalPath $script:journal }
function Write-Status([string] $Message) {
    $script:status.Text = $Message
    if ($script:log.TextLength -gt 20000) {
        $script:log.Text = $script:log.Text.Substring($script:log.TextLength - 10000)
    }
    $script:log.AppendText(([DateTime]::Now.ToString('HH:mm:ss')) + '  ' + $Message + "`r`n")
}
function Stop-Polling([string] $Message) {
    $script:running = $false
    $script:pollTimer.Stop()
    $script:startButton.Text = '开始接收标签'
    Write-Status $Message
}
function ConvertTo-RendererLabels($Job) {
    $labels = New-Object 'System.Collections.Generic.List[ElevenBakery.LabelPrinting.Label]'
    foreach ($item in @($Job.payload.labels)) {
        $label = New-Object ElevenBakery.LabelPrinting.Label
        $label.Name = $item.name; $label.SkuName = $item.skuName
        $label.CopyIndex = $item.copyIndex; $label.CopyCount = $item.copyCount
        $labels.Add($label)
    }
    return ,$labels.ToArray()
}
function Send-Acknowledgment($Entry) {
    $body = @{ action = 'ack'; deviceId = $script:device.deviceId; token = $script:device.token;
        jobId = $Entry.id; leaseToken = $Entry.leaseToken; status = $Entry.status; error = $Entry.error }
    try {
        $receipt = Invoke-PrintService $script:device.serviceUrl $body
    } catch {
        $httpCode = if ($_.Exception -and $_.Exception.Data -and $_.Exception.Data.Contains('HttpStatus')) { [int] $_.Exception.Data['HttpStatus'] } else { 0 }
        if ($httpCode -eq 400) {
            # 云端已终结该任务（例如超时/已取消），标记本机回执结束，避免永久卡死后续新任务
            if ($Entry.status -eq 'failed') { $Entry.status = 'uncertain' }
            $Entry.error = ('云端已结束该任务：' + $_.Exception.Message).Substring(0, [Math]::Min(180, ('云端已结束该任务：' + $_.Exception.Message).Length))
            $Entry.acknowledged = $true
            Save-Journal
            Write-Status ("任务 {0} 云端已结束，已放行后续队列；请现场核对。" -f $Entry.id)
            return
        }
        throw
    }
    if ($Entry.status -eq 'failed' -and $null -ne $receipt -and ($receipt.PSObject.Properties['status'] -or
        ($receipt -is [Collections.IDictionary] -and $receipt.Contains('status'))) -and $receipt.status -eq 'uncertain') {
        $Entry.status = 'uncertain'
        $Entry.error = '本机记录打印准备失败，云端已将任务列为待核对。' + $Entry.error
        Write-Status ("任务 {0} 已同步，请在小程序和 Windows 队列核对。" -f $Entry.id)
    }
    $Entry.acknowledged = $true
    Save-Journal
}
function Connect-Shop([string] $Url, [string] $Code) {
    $url = Assert-ServiceUrl $Url
    $code = $Code.Trim()
    if (-not $code -or $code.Length -gt 32) { throw '请填写小程序生成的配对码。' }
    $data = Invoke-PrintService $url @{ action = 'pair'; code = $code }
    if (-not $data.deviceId -or -not $data.token -or ([string] $data.token).Length -gt 256) { throw '服务没有返回有效的设备授权。' }

    # Commit the new journal before switching credentials. An interrupted pairing leaves the old records reachable.
    $journal = New-PrintJournal
    $name = 'journal-' + [Guid]::NewGuid().ToString('N') + '.dat'
    $path = Join-Path $script:folder $name
    $device = @{ serviceUrl = $url; deviceId = [string] $data.deviceId; token = [string] $data.token; journalName = $name }
    Write-ProtectedJson $path $journal
    Write-ProtectedJson $script:configPath $device
    $script:device = $device
    $script:journalPath = $path
    $script:journal = $journal
}
function Restore-Connection {
    $savedDevice = Read-ProtectedJson $script:configPath
    $path = Join-Path $script:folder 'journal.dat'
    if ($null -ne $savedDevice -and $savedDevice.PSObject.Properties['journalName']) {
        if ($savedDevice.journalName -notmatch '^journal-[0-9a-f]{32}\.dat$') { throw '设备日志名无效。' }
        $path = Join-Path $script:folder $savedDevice.journalName
        if (-not [IO.File]::Exists($path)) { throw '设备日志缺失。' }
    }
    $savedJournal = Read-ProtectedJson $path
    if ($null -ne $savedJournal) {
        $journal = Repair-InterruptedJobs $savedJournal
        Write-ProtectedJson $path $journal
        $script:journal = $journal
    }
    $script:device = $savedDevice
    $script:journalPath = $path
}
function Show-ReviewEntries {
    $count = 0
    foreach ($file in @(Get-ChildItem -LiteralPath $script:folder -Filter 'journal*.dat' -File -ErrorAction SilentlyContinue)) {
        $journal = Read-ProtectedJson $file.FullName
        $source = if ($file.FullName -eq $script:journalPath) { '当前配对' } else { '历史配对' }
        foreach ($entry in @($journal.entries)) {
            if ($entry.acknowledged -and $entry.status -ne 'uncertain') { continue }
            Write-Status ("{0} · 任务 {1} · {2} · {3} · {4}" -f $source, $entry.id, $entry.at, $entry.status, $entry.error)
            $count++
        }
    }
    Write-Status ("共 {0} 条待核对记录。请用任务号核对小程序记录、Windows 队列和实物。" -f $count)
}
function Invoke-Poll {
    if (-not $script:running -or $script:working -or $null -eq $script:device) { return }
    $script:working = $true
    try {
        foreach ($entry in @($script:journal.entries)) {
            if (-not $entry.acknowledged -and $entry.status -ne 'printing') { Send-Acknowledgment $entry }
        }
        $reply = Invoke-PrintService $script:device.serviceUrl @{ action = 'claim'; deviceId = $script:device.deviceId; token = $script:device.token }
        if ($null -eq $reply -or $null -eq $reply.job) {
            $script:idlePolls = ($script:idlePolls + 1)
            $script:pollTimer.Interval = if ($script:idlePolls -ge 4) { 20000 } else { 15000 }
            $script:status.Text = '已连接，等待店员提交标签任务。'
            return
        }
        $script:idlePolls = 0
        $script:pollTimer.Interval = 5000
        try {
            $job = ConvertTo-PrintJob $reply.job
        } catch {
            $rawId = if ($reply.job.PSObject.Properties['id']) { [string] $reply.job.id } else { '' }
            $rawLease = if ($reply.job.PSObject.Properties['leaseToken']) { [string] $reply.job.leaseToken } else { '' }
            if ($rawId -and $rawLease) {
                $badEntry = Set-JournalResult $script:journal $rawId $rawLease 'failed' ('任务数据校验失败：' + $_.Exception.Message)
                Save-Journal
                Send-Acknowledgment $badEntry
            }
            Write-Status ('跳过无效标签任务：' + $_.Exception.Message)
            return
        }
        $old = Find-JournalEntry $script:journal $job.id
        if ($null -ne $old) {
            # Defensive de-duplication: an existing job ID is never submitted to the spooler again.
            $old.leaseToken = $job.leaseToken; $old.acknowledged = $false
            if ($old.status -eq 'printing') { $old.status = 'uncertain'; $old.error = '已有打印记录，请在 Windows 队列和标签纸上核对后决定复打。' }
            Save-Journal
            Send-Acknowledgment $old
            Write-Status '已同步此前的任务结果；没有重复打印。'
            return
        }
        $printer = [string] $script:printers.SelectedItem
        $labels = ConvertTo-RendererLabels $job
        try { [ElevenBakery.LabelPrinting.LabelPrinter]::Preflight($printer, $job.payload.shopName, $job.payload.orderNo, $labels, $job.payload.mock) }
        catch {
            $entry = Set-JournalResult $script:journal $job.id $job.leaseToken 'failed' '纸张、打印机或标签布局校验失败，请检查客户端后重新提交任务。'
            Save-Journal; Send-Acknowledgment $entry
            Stop-Polling ('尚未打印：' + $_.Exception.Message)
            return
        }
        # Commit before touching the spooler. If the process exits here, the job becomes uncertain on restart.
        Set-JournalResult $script:journal $job.id $job.leaseToken 'printing' | Out-Null
        Save-Journal
        try {
            [ElevenBakery.LabelPrinting.LabelPrinter]::Print($printer, $job.payload.shopName, $job.payload.orderNo, $labels, $job.payload.mock)
            $entry = Set-JournalResult $script:journal $job.id $job.leaseToken 'spooled'
            Save-Journal
            Write-Status ('已提交 Windows 打印队列，共 ' + $labels.Length + ' 张。请核对实际出纸。')
        } catch {
            $entry = Set-JournalResult $script:journal $job.id $job.leaseToken 'uncertain' '打印提交未能确认，可能已有部分标签出纸；请核对后从订单页重新提交复打任务。'
            Save-Journal
            Stop-Polling '打印结果待核对；已暂停接收。请检查 Windows 队列和实际标签，避免重复出纸。'
        }
        Send-Acknowledgment $entry
    } catch {
        $httpCode = if ($_.Exception -and $_.Exception.Data -and $_.Exception.Data.Contains('HttpStatus')) { [int] $_.Exception.Data['HttpStatus'] } else { 0 }
        if ($httpCode -eq 403) {
            Stop-Polling ('设备授权已失效，已停止接收：' + $_.Exception.Message)
        } else {
            Write-Status $_.Exception.Message
        }
    } finally { $script:working = $false }
}

$script:form = New-Object Windows.Forms.Form
$script:form.Text = '十一的面包 · 商品标签打印'
$script:form.ClientSize = New-Object Drawing.Size(690, 555)
$script:form.StartPosition = 'CenterScreen'
$script:form.Font = New-Object Drawing.Font('Microsoft YaHei', 9)
$script:form.FormBorderStyle = 'FixedDialog'
$script:form.MaximizeBox = $false

function Add-Label([string] $Text, [int] $X, [int] $Y, [int] $Width = 650, [int] $Height = 24) {
    $control = New-Object Windows.Forms.Label; $control.Text = $Text
    $control.Location = New-Object Drawing.Point($X, $Y); $control.Size = New-Object Drawing.Size($Width, $Height)
    $script:form.Controls.Add($control); return $control
}
function Add-TextBox([int] $X, [int] $Y, [int] $Width, [string] $Text = '') {
    $control = New-Object Windows.Forms.TextBox; $control.Text = $Text
    $control.Location = New-Object Drawing.Point($X, $Y); $control.Size = New-Object Drawing.Size($Width, 27)
    $script:form.Controls.Add($control); return $control
}
function Add-Button([string] $Text, [int] $X, [int] $Y, [int] $Width) {
    $control = New-Object Windows.Forms.Button; $control.Text = $Text
    $control.Location = New-Object Drawing.Point($X, $Y); $control.Size = New-Object Drawing.Size($Width, 32)
    $script:form.Controls.Add($control); return $control
}
Add-Label '芯烨 XP-246B · USB · 40×30mm · 每件商品一张标签' 20 18 | Out-Null
Add-Label '先在 Windows 安装芯烨驱动，将纸张设为 40×30mm，再打印本地测试标签。' 20 47 | Out-Null
Add-Label '打印机' 20 89 90 | Out-Null
$script:printers = New-Object Windows.Forms.ComboBox
$script:printers.Location = New-Object Drawing.Point(110, 85); $script:printers.Size = New-Object Drawing.Size(415, 28)
$script:printers.DropDownStyle = 'DropDownList'; $script:form.Controls.Add($script:printers)
$script:refreshButton = Add-Button '刷新' 545 82 120
Add-Label '服务地址' 20 133 90 | Out-Null
$script:urlInput = Add-TextBox 110 128 555
Add-Label '从小程序“标签打印”设置中复制完整 HTTPS 服务地址。' 110 158 550 | Out-Null
Add-Label '配对码' 20 196 90 | Out-Null
$script:codeInput = Add-TextBox 110 191 235
$script:codeInput.MaxLength = 32; $script:codeInput.UseSystemPasswordChar = $true
$script:pairButton = Add-Button '连接店铺' 365 189 140
$script:testButton = Add-Button '打印本地测试标签' 20 241 200
$script:startButton = Add-Button '开始接收标签' 240 241 200
$script:reviewButton = Add-Button '查看待核对记录' 460 241 205
Add-Label '客户端须保持运行。队列受理不等于已经出纸，请检查缺纸、卡纸和标签方向。' 20 288 | Out-Null
$script:status = Add-Label '尚未连接店铺。可以先打印本地测试标签。' 20 318 650 40
$script:log = New-Object Windows.Forms.TextBox
$script:log.Location = New-Object Drawing.Point(20, 365); $script:log.Size = New-Object Drawing.Size(650, 168)
$script:log.Multiline = $true; $script:log.ReadOnly = $true; $script:log.ScrollBars = 'Vertical'
$script:form.Controls.Add($script:log)
$script:idlePolls = 0
$script:pollTimer = New-Object Windows.Forms.Timer
$script:pollTimer.Interval = 15000
$script:pollTimer.Add_Tick({ Invoke-Poll })

function Refresh-Printers {
    $previous = [string] $script:printers.SelectedItem
    $script:printers.Items.Clear()
    foreach ($name in [ElevenBakery.LabelPrinting.LabelPrinter]::Printers()) { $script:printers.Items.Add($name) | Out-Null }
    if ($script:printers.Items.Contains($previous)) { $script:printers.SelectedItem = $previous }
    elseif ($script:printers.Items.Count) { $script:printers.SelectedIndex = 0 }
}
$script:refreshButton.Add_Click({ try { Refresh-Printers } catch { Write-Status '无法读取 Windows 打印机列表。' } })
$script:reviewButton.Add_Click({ try { Show-ReviewEntries } catch { Write-Status '无法读取本地待核对记录，请保留日志文件。' } })
$script:testButton.Add_Click({
    if ($script:working) { return }
    try {
        $label = New-Object ElevenBakery.LabelPrinting.Label
        $label.Name = '海盐黄油卷'; $label.SkuName = '标准 · 现烤'; $label.CopyIndex = 1; $label.CopyCount = 1
        [ElevenBakery.LabelPrinting.LabelPrinter]::Print([string] $script:printers.SelectedItem, '十一的面包', 'TEST-20261117-0001', [ElevenBakery.LabelPrinting.Label[]] @($label), $true)
        Write-Status '测试标签已提交 Windows 打印队列。请确认 40×30mm、中文清楚、完整订单号和无裁切。'
    } catch { Write-Status $_.Exception.Message }
})
$script:pairButton.Add_Click({
    if ($script:working -or $script:running) { Write-Status '请先暂停接收标签，再连接店铺。'; return }
    try {
        $script:pairButton.Enabled = $false
        Connect-Shop $script:urlInput.Text $script:codeInput.Text
        $script:codeInput.Clear()
        Write-Status '店铺已连接。更换设备后的旧任务可在“查看待核对记录”中查看。'
    } catch { Write-Status $_.Exception.Message }
    finally { $script:pairButton.Enabled = $true }
})
$script:startButton.Add_Click({
    if ($script:running) { Stop-Polling '已暂停接收标签。'; return }
    if ($null -eq $script:device) { Write-Status '请先填写服务地址和配对码，连接店铺。'; return }
    if (-not $script:printers.SelectedItem) { Write-Status '请先选择已安装的芯烨打印机。'; return }
    $script:running = $true; $script:startButton.Text = '暂停接收标签'; $script:pollTimer.Start()
    Invoke-Poll
})
$script:form.Add_FormClosing({ $script:running = $false; $script:pollTimer.Stop() })
try {
    Refresh-Printers
    Restore-Connection
    if ($null -ne $script:device) {
        $script:urlInput.Text = $script:device.serviceUrl
        Write-Status '已恢复店铺连接。先核对测试标签，再点“开始接收标签”。'
    }
} catch {
    $script:device = $null
    $script:pairButton.Enabled = $false; $script:startButton.Enabled = $false
    Write-Status '本地授权或打印记录无法读取。请保留文件并联系维护人员，避免清空记录后重复打印。'
}
$script:form.ShowDialog() | Out-Null
$script:pollTimer.Dispose(); $script:form.Dispose()
$script:instanceMutex.ReleaseMutex(); $script:instanceMutex.Dispose()
