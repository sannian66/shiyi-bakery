param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw '本客户端用于 Windows 电脑。' }
if ([Threading.Thread]::CurrentThread.ApartmentState -ne 'STA') { throw '请双击 启动标签打印.cmd 启动。' }
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, System.Security
Import-Module (Join-Path $PSScriptRoot 'PrinterCore.psm1') -Force
Add-Type -Path (Join-Path $PSScriptRoot 'LabelRenderer.cs') -ReferencedAssemblies System.Drawing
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
$script:authRevoked = $false

function Save-Journal { Write-ProtectedJson $script:journalPath $script:journal }
function Write-Status([string] $Message) {
    $script:status.Text = $Message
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
    Invoke-PrintService $script:device.serviceUrl $body | Out-Null
    Set-JournalField $Entry 'acknowledged' $true
    Save-Journal
}
# 同步单条结果。服务永久拒绝这一条（任务已结束、领取凭证已换）时本机记为需核对并继续；
# 设备授权失效或网络故障则抛给上层：前者提示重新配对，后者保留结果下次自动重试。
function Sync-Entry($Entry) {
    try { Send-Acknowledgment $Entry }
    catch {
        $err = $_.Exception
        if (Test-PrintDeviceRevoked $err) { throw }
        $kind = Get-PrintServiceErrorKind $err
        if ($kind -ne 'rejected' -and $kind -ne 'auth') { throw }
        Set-JournalRejected $Entry ('服务未接受此结果：' + $err.Message + '。请在小程序订单页核对该任务。') | Out-Null
        Save-Journal
        Write-Status ('任务 ' + $Entry.id + ' 的结果未被服务接受（' + $err.Message + '）。已在本机记为需人工核对，继续接收新任务。')
    }
}
function Set-AuthRevoked {
    $script:authRevoked = $true
    $pending = @(Get-UnsyncedEntries $script:journal).Count
    $tail = if ($pending) { '本机有 ' + $pending + ' 条结果未能回传，已保留，不会重复打印；重新配对后它们会标为“需在小程序核对”。' } else { '' }
    Stop-Polling ('这台电脑的打印授权已失效（店主已移除此电脑，或店铺已转交）。请店主在小程序“标签打印”里重新生成配对码，填入后点“连接店铺”。' + $tail)
}
function Invoke-Poll {
    if (-not $script:running -or $script:working -or $null -eq $script:device) { return }
    $script:working = $true
    try {
        foreach ($entry in @($script:journal.entries)) {
            if (-not $entry.acknowledged -and $entry.status -ne 'printing') { Sync-Entry $entry }
        }
        $reply = Invoke-PrintService $script:device.serviceUrl @{ action = 'claim'; deviceId = $script:device.deviceId; token = $script:device.token }
        if ($null -eq $reply -or $null -eq $reply.job) { $script:status.Text = '已连接，等待店员提交标签任务。'; return }
        $job = ConvertTo-PrintJob $reply.job
        $old = Find-JournalEntry $script:journal $job.id
        if ($null -ne $old) {
            # Defensive de-duplication: an existing job ID is never submitted to the spooler again.
            $old.leaseToken = $job.leaseToken; $old.acknowledged = $false
            if ($old.status -eq 'printing') { $old.status = 'uncertain'; $old.error = '已有打印记录，请在 Windows 队列和标签纸上核对后决定复打。' }
            Save-Journal
            Sync-Entry $old
            Write-Status '已同步此前的任务结果；没有重复打印。'
            return
        }
        $printer = [string] $script:printers.SelectedItem
        $labels = ConvertTo-RendererLabels $job
        try { [ElevenBakery.LabelPrinting.LabelPrinter]::Preflight($printer, $job.payload.shopName, $job.payload.orderNo, $labels, $job.payload.mock) }
        catch {
            $reason = $_.Exception.Message
            $entry = Set-JournalResult $script:journal $job.id $job.leaseToken 'failed' '纸张、打印机或标签布局校验失败，请检查客户端后重新提交任务。'
            Save-Journal
            # 先暂停，避免纸张或驱动问题让后续任务连续失败；再回传本条“未打印”结果。
            Stop-Polling ('尚未打印：' + $reason)
            Sync-Entry $entry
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
        Sync-Entry $entry
    } catch {
        $err = $_.Exception
        if ((Get-PrintServiceErrorKind $err) -eq 'auth') { Set-AuthRevoked }
        else { Write-Status (Format-PrintServiceError $err) }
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
Add-Label '客户端须保持运行。队列受理不等于已经出纸，请检查缺纸、卡纸和标签方向。' 20 288 | Out-Null
$script:status = Add-Label '尚未连接店铺。可以先打印本地测试标签。' 20 318 650 40
$script:log = New-Object Windows.Forms.TextBox
$script:log.Location = New-Object Drawing.Point(20, 365); $script:log.Size = New-Object Drawing.Size(650, 168)
$script:log.Multiline = $true; $script:log.ReadOnly = $true; $script:log.ScrollBars = 'Vertical'
$script:form.Controls.Add($script:log)
$script:pollTimer = New-Object Windows.Forms.Timer
$script:pollTimer.Interval = 5000
$script:pollTimer.Add_Tick({ Invoke-Poll })

function Refresh-Printers {
    $previous = [string] $script:printers.SelectedItem
    $script:printers.Items.Clear()
    foreach ($name in [ElevenBakery.LabelPrinting.LabelPrinter]::Printers()) { $script:printers.Items.Add($name) | Out-Null }
    if ($script:printers.Items.Contains($previous)) { $script:printers.SelectedItem = $previous }
    elseif ($script:printers.Items.Count) { $script:printers.SelectedIndex = 0 }
}
$script:refreshButton.Add_Click({ try { Refresh-Printers } catch { Write-Status '无法读取 Windows 打印机列表。' } })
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
    if (@(Get-UnsyncedEntries $script:journal).Count -and -not $script:authRevoked) {
        Write-Status '还有未同步的打印结果。请先点“开始接收标签”让客户端同步；网络恢复后会自动完成。若店主已移除这台电脑或转交店铺，客户端会提示授权失效，之后即可重新配对。'
        return
    }
    try {
        $url = Assert-ServiceUrl $script:urlInput.Text
        $code = $script:codeInput.Text.Trim()
        if (-not $code -or $code.Length -gt 32) { throw '请填写小程序生成的配对码。' }
        $script:pairButton.Enabled = $false
        $data = Invoke-PrintService $url @{ action = 'pair'; code = $code }
        if (-not $data.deviceId -or -not $data.token -or ([string] $data.token).Length -gt 256) { throw '服务没有返回有效的设备授权。' }
        $device = @{ serviceUrl = $url; deviceId = [string] $data.deviceId; token = [string] $data.token }
        Write-ProtectedJson $script:configPath $device
        $script:device = $device; $script:codeInput.Clear()
        $closed = 0
        if ($script:authRevoked) {
            $closed = Close-UnsyncedEntries $script:journal '原电脑授权失效前未能回传结果，请在小程序订单页核对该任务是否已出纸。'
            Save-Journal
            $script:authRevoked = $false
        }
        $note = if ($closed) { '原授权下有 ' + $closed + ' 条结果未能回传，记录已保留，请在小程序订单页核对这些任务。' } else { '' }
        Write-Status ('店铺已连接。授权已由 Windows 当前用户加密保存。' + $note)
    } catch { Write-Status (Format-PrintServiceError $_.Exception) }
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
    $savedDevice = Read-ProtectedJson $script:configPath
    if ($null -ne $savedDevice) { $script:device = $savedDevice; $script:urlInput.Text = $script:device.serviceUrl }
    $savedJournal = Read-ProtectedJson $script:journalPath
    if ($null -ne $savedJournal) { $script:journal = Repair-InterruptedJobs $savedJournal; Save-Journal }
    if ($null -ne $script:device) { Write-Status '已恢复店铺连接。先核对测试标签，再点“开始接收标签”。' }
} catch {
    $script:device = $null
    $script:pairButton.Enabled = $false; $script:startButton.Enabled = $false
    Write-Status '本地授权或打印记录无法读取。请保留文件并联系维护人员，避免清空记录后重复打印。'
}
$script:form.ShowDialog() | Out-Null
$script:pollTimer.Dispose(); $script:form.Dispose()
$script:instanceMutex.ReleaseMutex(); $script:instanceMutex.Dispose()
