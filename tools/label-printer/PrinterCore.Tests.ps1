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
# —— 服务响应分类：网络故障、授权失效与业务拒绝须区分显示 ——
function Get-Thrown([scriptblock] $Action) { try { & $Action | Out-Null } catch { return $_.Exception }; return $null }
function Reply([int] $Status, $Body) { $content = if ($Body -is [string]) { $Body } else { ConvertTo-Json -InputObject $Body -Compress }; return @{ status = $Status; content = $content } }
$data = Resolve-PrintServiceResponse 200 '{"ok":true,"data":{"job":null}}'
Assert-True ($null -ne $data -and $null -eq $data.job) '200 且 ok 返回 data。'
$e = Get-Thrown { Resolve-PrintServiceResponse 0 '' }
Assert-True ((Get-PrintServiceErrorKind $e) -eq 'network' -and (Format-PrintServiceError $e) -match '无法连接') '无响应归为网络故障。'
$e = Get-Thrown { Resolve-PrintServiceResponse 502 '{"ok":false,"code":502,"msg":"打印服务暂时不可用"}' }
Assert-True ((Get-PrintServiceErrorKind $e) -eq 'network') '5xx 归为临时故障。'
$e = Get-Thrown { Resolve-PrintServiceResponse 400 '{"ok":false,"code":400,"msg":"打印请求处理失败，请稍后再试"}' }
Assert-True ((Get-PrintServiceErrorKind $e) -eq 'network') '中转失败的“请稍后再试”不当作永久拒绝。'
$e = Get-Thrown { Resolve-PrintServiceResponse 403 '{"ok":false,"code":403,"msg":"打印电脑尚未配对或已被移除"}' }
Assert-True ((Get-PrintServiceErrorKind $e) -eq 'auth' -and (Test-PrintDeviceRevoked $e)) '设备被移除识别为授权失效。'
Assert-True ((Format-PrintServiceError $e) -notmatch '无法连接' -and $e.Message -eq '打印电脑尚未配对或已被移除') '授权失效显示服务原因，不误报网络。'
$e = Get-Thrown { Resolve-PrintServiceResponse 403 '{"ok":false,"code":403,"msg":"打印电脑授权已失效，请店主重新配对"}' }
Assert-True (Test-PrintDeviceRevoked $e) '店主转交后旧授权识别为需重新配对。'
$e = Get-Thrown { Resolve-PrintServiceResponse 403 '{"ok":false,"code":403,"msg":"打印任务凭证无效"}' }
Assert-True ((Get-PrintServiceErrorKind $e) -eq 'auth' -and -not (Test-PrintDeviceRevoked $e)) '单个任务凭证被拒不等于设备失效。'
$e = Get-Thrown { Resolve-PrintServiceResponse 400 '{"ok":false,"code":400,"msg":"打印任务已结束，请刷新"}' }
Assert-True ((Get-PrintServiceErrorKind $e) -eq 'rejected' -and $e.Message -eq '打印任务已结束，请刷新') '4xx 业务拒绝保留服务原因。'
$e = Get-Thrown { Resolve-PrintServiceResponse 200 '{"ok":false,"msg":"配对码无效或已过期"}' }
Assert-True ((Get-PrintServiceErrorKind $e) -eq 'rejected') '200 但 ok=false 视为业务拒绝。'
$e = Get-Thrown { Resolve-PrintServiceResponse 200 '<html>login</html>' }
Assert-True ((Get-PrintServiceErrorKind $e) -eq 'invalid') '非 JSON 响应提示检查服务地址。'
$e = Get-Thrown { Resolve-PrintServiceResponse 302 '' }
Assert-True ((Get-PrintServiceErrorKind $e) -eq 'invalid') '重定向不被跟随并提示。'
$e = Get-Thrown { Resolve-PrintServiceResponse 403 ('{"ok":false,"msg":"' + ('长' * 300) + '"}') }
Assert-True ($e.Message.Length -eq 180) '服务原因限制长度。'
$script:sent = $null
$value = Invoke-PrintService 'https://example.com/print' @{ action = 'claim'; deviceId = 'd1'; token = 't1' } { param($u, $b) $script:sent = @{ url = $u; json = [Text.Encoding]::UTF8.GetString($b) }; Reply 200 @{ ok = $true; data = @{ job = $null } } }
Assert-True ($script:sent.url -eq 'https://example.com/print' -and ($script:sent.json | ConvertFrom-Json).action -eq 'claim') '请求以 JSON 发往 HTTPS 地址。'
$e = Get-Thrown { Invoke-PrintService 'https://example.com/print' @{ action = 'ack' } { param($u, $b) Reply 403 @{ ok = $false; code = 403; msg = '打印电脑尚未配对或已被移除' } } }
Assert-True (Test-PrintDeviceRevoked $e) '通过传输层返回的 403 同样识别为设备失效。'
Assert-Throws { Invoke-PrintService 'http://example.com/print' @{ action = 'claim' } { param($u, $b) Reply 200 @{ ok = $true } } } '发送前仍拒绝 HTTP。'

# —— 被拒回执不阻塞轮询；授权失效后可重新配对且保留防重记录 ——
$j2 = New-PrintJournal
Set-JournalResult $j2 'job-a' 'lease-a' 'spooled' | Out-Null
Set-JournalResult $j2 'job-b' 'lease-b' 'uncertain' '待核对' | Out-Null
Set-JournalResult $j2 'job-c' 'lease-c' 'spooled' '' $true | Out-Null
$j2 = $j2 | ConvertTo-Json -Depth 20 | ConvertFrom-Json
Assert-True (@(Get-UnsyncedEntries $j2).Count -eq 2) '只列出未同步的结果。'
Set-JournalRejected (Find-JournalEntry $j2 'job-a') '服务未接受此结果：打印任务已结束，请刷新' | Out-Null
$a = Find-JournalEntry $j2 'job-a'
Assert-True ($a.acknowledged -eq $true -and $a.rejected -match '已结束' -and $a.status -eq 'spooled') '被拒结果标为已处理并保留原因与原状态。'
Assert-True (@(Get-UnsyncedEntries $j2).Count -eq 1) '被拒结果不再阻塞后续同步。'
$closed = Close-UnsyncedEntries $j2 '原电脑授权失效'
Assert-True ($closed -eq 1 -and @(Get-UnsyncedEntries $j2).Count -eq 0) '重新配对后关闭旧授权下的未同步结果。'
Assert-True ($j2.entries.Count -eq 3 -and (Find-JournalEntry $j2 'job-b').status -eq 'uncertain') '记录不删除，原任务 ID 仍用于防重复打印。'
$j2 = Repair-InterruptedJobs ($j2 | ConvertTo-Json -Depth 20 | ConvertFrom-Json)
Assert-True ((Find-JournalEntry $j2 'job-b').acknowledged -eq $true -and (Find-JournalEntry $j2 'job-b').rejected -eq '原电脑授权失效') '关闭状态在重启后保留。'
Write-Output ("PrinterCore: {0} assertions passed" -f $script:count)
