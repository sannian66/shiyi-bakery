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
Write-Output ("PrinterCore: {0} assertions passed" -f $script:count)
