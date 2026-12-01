$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
Import-Module (Join-Path $PSScriptRoot 'PrinterCore.psm1') -Force
$script:count = 0
function Assert-True($Value, [string] $Message) { if (-not $Value) { throw $Message }; $script:count++ }
function Assert-Throws([scriptblock] $Action, [string] $Message) {
    $threw = $false
    try { & $Action | Out-Null } catch { $threw = $true }
    Assert-True $threw $Message
}
function New-Job {
    return @{ id = 'label-job-1'; leaseToken = 'claim-token-1'; payload = @{ orderNo = '261117135500123456'; shopName = '十一的面包'; mock = $false; paper = @{ widthMm = 40; heightMm = 30 }; labels = @(@{ name = '海盐黄油卷'; skuName = '标准'; copyIndex = 1; copyCount = 2 }, @{ name = '海盐黄油卷'; skuName = '标准'; copyIndex = 2; copyCount = 2 }) } }
}
Assert-True ((Assert-ServiceUrl 'https://example.com/print') -eq 'https://example.com/print') 'HTTPS 地址应正常。'
Assert-Throws { Assert-ServiceUrl 'http://example.com/print' } '拒绝 HTTP。'
Assert-Throws { Assert-ServiceUrl 'https://user:password@example.com/print' } '拒绝带凭据的地址。'
Assert-Throws { Assert-ServiceUrl 'https://example.com/print?token=secret' } '拒绝带查询参数的地址。'
Assert-Throws { Assert-ServiceUrl 'https://example.com/print#token' } '拒绝片段。'
$job = ConvertTo-PrintJob (New-Job)
Assert-True ($job.payload.labels.Count -eq 2 -and $job.payload.orderNo -eq '261117135500123456') '按每件一张保留完整订单号。'
Assert-True (-not $job.payload.ContainsKey('address')) '仅传必要标签字段。'
Assert-True ($job.payload.mock -eq $false) '正式任务保持正式标识。'
$testJob = New-Job; $testJob.payload.mock = $true
Assert-True ((ConvertTo-PrintJob $testJob).payload.mock -eq $true) '模拟订单保留测试标签标识。'
Assert-Throws { $j = New-Job; $j.payload.paper.widthMm = 100; ConvertTo-PrintJob $j } '拒绝面单尺寸。'
Assert-Throws { $j = New-Job; $j.payload.labels[0].copyIndex = 3; ConvertTo-PrintJob $j } '份数不能超限。'
Assert-Throws { $j = New-Job; $j.payload.labels = @(); ConvertTo-PrintJob $j } '拒绝空标签。'
Assert-Throws { $j = New-Job; $j.payload.labels = @(1..201 | ForEach-Object { @{name='商品';skuName='标准';copyIndex=1;copyCount=1} }); ConvertTo-PrintJob $j } '拒绝超过200张标签的任务。'
Assert-Throws { $j = New-Job; $j.payload.labels[0].name = "商品`n异常"; ConvertTo-PrintJob $j } '拒绝控制字符。'
Assert-Throws { $j = New-Job; $j.id = '../../file'; ConvertTo-PrintJob $j } '拒绝无效任务ID。'
$journal = New-PrintJournal
Assert-True ($null -eq (Find-JournalEntry $journal 'new')) '尚无任务时不误判已打印。'
Set-JournalResult $journal 'label-job-1' 'lease-1' 'printing' | Out-Null
$journal = Repair-InterruptedJobs $journal
$entry = Find-JournalEntry $journal 'label-job-1'
Assert-True ($entry.status -eq 'uncertain' -and -not $entry.acknowledged) '中断打印变为不确定，需要核对，不能重打。'
Set-JournalResult $journal 'label-job-1' 'lease-2' 'spooled' '' $true | Out-Null
Assert-True ($journal.entries.Count -eq 1 -and $entry.leaseToken -eq 'lease-2') '相同任务ID只更新结果和领取授权。'
$roundTrip = $journal | ConvertTo-Json -Depth 20 | ConvertFrom-Json
$roundTrip = Repair-InterruptedJobs $roundTrip
Assert-True ((Find-JournalEntry $roundTrip 'label-job-1').status -eq 'spooled') '保存恢复后的受理任务仍保持已受理。'
Assert-True ((Find-JournalEntry $roundTrip 'label-job-1').acknowledged -eq $true) '确认结果在重启后保留。'
$other = Set-JournalResult $roundTrip 'label-job-2' 'lease-3' 'failed' ('x' * 300)
Assert-True ($other.error.Length -eq 180 -and $roundTrip.entries.Count -eq 2) '错误内容限制长度，复打使用新任务ID。'
# Run the actual client workflows headlessly. Stand-ins supply the service, storage and Windows controls.
$parserErrors = $null
$client = [Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'LabelPrinter.ps1'), [ref]$null, [ref]$parserErrors)
Assert-True ($parserErrors.Count -eq 0) '客户端代码应能解析。'
foreach ($name in @('Restore-Connection', 'Connect-Shop', 'Send-Acknowledgment', 'Save-Journal', 'Invoke-Poll', 'Show-ReviewEntries')) {
    $definition = $client.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name}, $true)
    . ([scriptblock]::Create($definition.Extent.Text))
}
$script:events = @()
function Write-Status($Text) { $script:events += [string] $Text }
function Read-ProtectedJson($Path) {
    if ([IO.File]::Exists($Path)) { return [IO.File]::ReadAllText($Path) | ConvertFrom-Json }
}
function Write-ProtectedJson($Path, $Value) {
    if ($script:failConfigWrite -and $Path -eq $script:configPath) { throw '模拟写入授权失败' }
    [IO.File]::WriteAllText($Path, (ConvertTo-Json -InputObject $Value -Depth 20))
}
function Invoke-PrintService($Url, $Body) {
    if ($Body.action -eq 'pair') {
        if ($Body.code -ne 'new-code') { throw '配对码无效' }
        return @{ deviceId = 'new-device'; token = 'new-token' }
    }
    if ($Body.action -eq 'ack') {
        $script:calls += "ack/$($Body.deviceId)/$($Body.jobId)"
        if (-not $script:online) { throw '网络中断' }
        if ($Body.jobId -eq 'timed-out') { return [pscustomobject]@{ ok = $true; status = 'uncertain' } }
        return [pscustomobject]@{ ok = $true }
    }
    $script:calls += "claim/$($Body.deviceId)"
    return @{ job = $null }
}
$script:folder = Join-Path ([IO.Path]::GetTempPath()) ('bakery-print-test-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($script:folder) | Out-Null
try {
    $script:configPath = Join-Path $script:folder 'device.dat'
    $legacyPath = Join-Path $script:folder 'journal.dat'
    $script:failConfigWrite = $false
    $script:status = @{ Text = '' }; $script:running = $true; $script:working = $false
    $script:online = $false; $script:calls = @()
    Write-ProtectedJson $script:configPath @{ serviceUrl = 'https://old.example.test/'; deviceId = 'old-device'; token = 'old-token' }
    $original = New-PrintJournal
    Set-JournalResult $original 'timed-out' 'first-lease' 'failed' '纸张校验失败' | Out-Null
    Write-ProtectedJson $legacyPath $original
    Restore-Connection
    Invoke-Poll
    Assert-True (-not (Find-JournalEntry $script:journal 'timed-out').acknowledged) '断网保留旧设备未同步回执。'
    $script:online = $true
    Invoke-Poll; Invoke-Poll
    $late = Find-JournalEntry $script:journal 'timed-out'
    Assert-True ($late.acknowledged -and $late.status -eq 'uncertain') '超时回执按云端待核对状态保留。'
    Assert-True (($script:calls -join ',') -eq 'ack/old-device/timed-out,ack/old-device/timed-out,claim/old-device,claim/old-device') '断网恢复后只补一次回执，随即恢复领单。'
    Set-JournalResult $script:journal 'pending-old' 'another-lease' 'spooled' | Out-Null
    Save-Journal
    Assert-Throws { Connect-Shop 'https://new.example.test/' 'invalid' } '配对无效应保留原授权。'
    $script:failConfigWrite = $true
    Assert-Throws { Connect-Shop 'https://new.example.test/' 'new-code' } '授权写入失败应保留原日志与设备。'
    $script:failConfigWrite = $false
    Restore-Connection
    Assert-True ($script:device.deviceId -eq 'old-device' -and $script:journalPath -eq $legacyPath) '配对中断后重启仍能打开旧客户端日志。'
    Connect-Shop 'https://new.example.test/' 'new-code'
    Restore-Connection
    Assert-True ($script:device.deviceId -eq 'new-device' -and $script:journal.entries.Count -eq 0) '旧回执不阻止换机，新设备重启仍打开自己的日志。'
    $script:calls = @()
    Invoke-Poll
    Assert-True (($script:calls -join ',') -eq 'claim/new-device') '新设备领取标签时不会重发旧回执。'
    $archive = Read-ProtectedJson $legacyPath
    Assert-True ((Find-JournalEntry $archive 'pending-old').status -eq 'spooled') '历史回执保留可供核对。'
    Show-ReviewEntries
    Assert-True (@($script:events | Where-Object { $_ -like '*历史配对*pending-old*' }).Count -eq 1) '店员能看到旧配对的待核对任务。'
    Remove-Item -LiteralPath $script:journalPath
    Assert-Throws { Restore-Connection } '当前设备日志缺失时阻止接收任务。'
} finally {
    [IO.Directory]::Delete($script:folder, $true)
}
Write-Output ("PrinterCore: {0} assertions passed" -f $script:count)
