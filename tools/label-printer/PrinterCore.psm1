Set-StrictMode -Version 2.0

function Assert-ServiceUrl {
    param([Parameter(Mandatory = $true)][string] $ServiceUrl)
    $uri = $null
    if (-not [Uri]::TryCreate($ServiceUrl.Trim(), [UriKind]::Absolute, [ref] $uri) -or
        $uri.Scheme -ne 'https' -or -not $uri.Host -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
        throw '服务地址必须是完整的 HTTPS 地址，不能包含账号、查询参数或片段。'
    }
    return $uri.AbsoluteUri
}

function ConvertTo-PrintJob {
    param([Parameter(Mandatory = $true)] $Job)
    if (-not $Job.id -or $Job.id -notmatch '^[A-Za-z0-9_-]{1,128}$' -or
        -not $Job.leaseToken -or ([string] $Job.leaseToken).Length -gt 256) { throw '打印任务标识无效。' }
    $payload = $Job.payload
    if (-not $payload -or -not $payload.paper -or [double] $payload.paper.widthMm -ne 40 -or [double] $payload.paper.heightMm -ne 30) {
        throw '当前客户端只支持 40×30mm 标签。'
    }
    $orderNo = [string] $payload.orderNo
    if (-not $orderNo.Trim() -or $orderNo.Length -gt 80 -or $orderNo -match '[\x00-\x1f]') { throw '订单号无效。' }
    $labels = @($payload.labels)
    if ($labels.Count -lt 1 -or $labels.Count -gt 200) { throw '每个任务须包含 1 至 200 张标签。' }
    $cleanLabels = @()
    foreach ($label in $labels) {
        $name = [string] $label.name
        $skuName = [string] $label.skuName
        $index = 0; $count = 0
        if (-not $name.Trim() -or $name.Length -gt 80 -or $skuName.Length -gt 80 -or
            $name -match '[\x00-\x1f]' -or $skuName -match '[\x00-\x1f]' -or
            -not [int]::TryParse([string] $label.copyIndex, [ref] $index) -or
            -not [int]::TryParse([string] $label.copyCount, [ref] $count) -or
            $index -lt 1 -or $count -lt $index -or $count -gt 200) { throw '标签品名、规格或份数无效。' }
        $cleanLabels += @{ name = $name.Trim(); skuName = $skuName.Trim(); copyIndex = $index; copyCount = $count }
    }
    $shopName = [string] $payload.shopName
    if ($shopName.Length -gt 120 -or $shopName -match '[\x00-\x1f]') { throw '店铺名称无效。' }
    $isMock = if ($payload -is [Collections.IDictionary]) { [bool] $payload['mock'] } elseif ($payload.PSObject.Properties['mock']) { [bool] $payload.mock } else { $false }
    return @{ id = [string] $Job.id; leaseToken = [string] $Job.leaseToken; payload = @{
        orderNo = $orderNo; shopName = $shopName; mock = $isMock; labels = $cleanLabels; paper = @{ widthMm = 40; heightMm = 30 }
    } }
}

function New-PrintJournal { return @{ version = 1; entries = @() } }

function Find-JournalEntry {
    param($Journal, [string] $JobId)
    $matches = @($Journal.entries | Where-Object { $_.id -eq $JobId } | Select-Object -First 1)
    if ($matches.Count) { return $matches[0] }
    return $null
}

function Set-JournalResult {
    param($Journal, [string] $JobId, [string] $LeaseToken,
        [ValidateSet('printing', 'spooled', 'uncertain', 'failed')][string] $Status,
        [string] $ErrorText = '', [bool] $Acknowledged = $false)
    $entry = Find-JournalEntry $Journal $JobId
    if ($null -eq $entry) {
        $entry = @{ id = $JobId; leaseToken = $LeaseToken; status = $Status; error = ''; acknowledged = $Acknowledged; at = '' }
        $Journal.entries = @($Journal.entries) + @($entry)
    }
    $entry.leaseToken = $LeaseToken; $entry.status = $Status; $entry.acknowledged = $Acknowledged
    $entry.error = $ErrorText.Substring(0, [Math]::Min(180, $ErrorText.Length))
    $entry.at = [DateTime]::UtcNow.ToString('o')
    return $entry
}

function Repair-InterruptedJobs {
    param($Journal)
    foreach ($entry in @($Journal.entries)) {
        if ($entry.status -eq 'printing') {
            $entry.status = 'uncertain'; $entry.acknowledged = $false
            $entry.error = '上次打印过程中客户端退出，请先核对已出纸标签再决定复打。'
        }
    }
    return $Journal
}

function New-PrintServiceError {
    param([string] $Kind, [int] $Status, [string] $Message)
    $text = $Message.Substring(0, [Math]::Min(180, $Message.Length))
    $exception = New-Object System.InvalidOperationException($text)
    $exception.Data['PrintServiceKind'] = $Kind
    $exception.Data['PrintServiceStatus'] = $Status
    return $exception
}

# kind: network（网络或服务暂时故障，稍后自动重试）、auth（HTTP 401/403 授权拒绝）、
#       rejected（服务明确拒绝本次请求）、invalid（地址或响应格式异常）。
function Resolve-PrintServiceResponse {
    param([int] $StatusCode, [string] $Content)
    $value = $null
    if ($Content) { try { $value = $Content | ConvertFrom-Json } catch { $value = $null } }
    $message = ''
    if ($null -ne $value -and $value.PSObject.Properties['msg']) { $message = [string] $value.msg }
    if ($StatusCode -eq 0) { throw (New-PrintServiceError 'network' 0 '网络不通或打印服务没有响应') }
    if ($StatusCode -ge 500 -or $StatusCode -eq 408 -or $StatusCode -eq 429) {
        if (-not $message) { $message = '打印服务暂时不可用（HTTP ' + $StatusCode + '）' }
        throw (New-PrintServiceError 'network' $StatusCode $message)
    }
    # 云函数中转失败时 printBridge 以 400 返回“请稍后再试”，属于临时故障，不能当作永久拒绝。
    if ($message -match '稍后再试|暂时不可用') { throw (New-PrintServiceError 'network' $StatusCode $message) }
    if ($StatusCode -ge 300 -and $StatusCode -lt 400) { throw (New-PrintServiceError 'invalid' $StatusCode '服务地址发生跳转，请从小程序重新复制完整服务地址。') }
    if ($null -eq $value -or -not $value.PSObject.Properties['ok']) {
        throw (New-PrintServiceError 'invalid' $StatusCode ('打印服务返回了无法识别的内容（HTTP ' + $StatusCode + '），请检查服务地址。'))
    }
    if ($StatusCode -ge 200 -and $StatusCode -lt 300 -and $value.ok -eq $true) {
        if ($value.PSObject.Properties['data']) { return $value.data }
        return $null
    }
    if (-not $message) { $message = '打印服务拒绝了请求（HTTP ' + $StatusCode + '）。' }
    $kind = if ($StatusCode -eq 401 -or $StatusCode -eq 403) { 'auth' } else { 'rejected' }
    throw (New-PrintServiceError $kind $StatusCode $message)
}

function Get-PrintServiceErrorKind {
    param($Exception)
    if ($null -ne $Exception -and $Exception.Data -and $Exception.Data.Contains('PrintServiceKind')) { return [string] $Exception.Data['PrintServiceKind'] }
    return ''
}

# 设备本身失效（被店主移除，或店主转交后旧授权作废），需要重新配对；区别于单个任务的凭证被拒。
function Test-PrintDeviceRevoked {
    param($Exception)
    return ((Get-PrintServiceErrorKind $Exception) -eq 'auth' -and [string] $Exception.Message -match '配对|授权已失效|已被移除')
}

function Format-PrintServiceError {
    param($Exception)
    $kind = Get-PrintServiceErrorKind $Exception
    $message = [string] $Exception.Message
    if ($kind -eq 'network') { return '无法连接打印服务（' + $message + '）。请检查网络与服务地址；客户端会保留任务结果，恢复后自动继续同步。' }
    return $message
}

function Invoke-PrintHttp {
    param([string] $Url, [byte[]] $Body)
    try {
        $response = Invoke-WebRequest -Uri $Url -Method Post -ContentType 'application/json; charset=utf-8' `
            -Body $Body -UseBasicParsing -TimeoutSec 12 -MaximumRedirection 0 -ErrorAction Stop
        return @{ status = [int] $response.StatusCode; content = [string] $response.Content }
    } catch {
        $status = 0; $content = ''
        $webResponse = $null
        if ($_.Exception.PSObject.Properties['Response']) { $webResponse = $_.Exception.Response }
        if ($null -ne $webResponse) {
            try { $status = [int] $webResponse.StatusCode } catch { $status = 0 }
            if ($null -ne $_.ErrorDetails -and $_.ErrorDetails.Message) { $content = [string] $_.ErrorDetails.Message }
            elseif ($webResponse -is [Net.HttpWebResponse]) {
                try {
                    $reader = New-Object IO.StreamReader($webResponse.GetResponseStream(), [Text.Encoding]::UTF8)
                    try { $content = $reader.ReadToEnd() } finally { $reader.Dispose() }
                } catch { $content = '' }
            }
        }
        return @{ status = $status; content = $content }
    }
}

function Invoke-PrintService {
    param([string] $ServiceUrl, [hashtable] $Body, [scriptblock] $Transport = $null)
    $url = Assert-ServiceUrl $ServiceUrl
    $json = ConvertTo-Json -InputObject $Body -Depth 15 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    if ($null -eq $Transport) { $reply = Invoke-PrintHttp $url $bytes } else { $reply = & $Transport $url $bytes }
    return Resolve-PrintServiceResponse ([int] $reply.status) ([string] $reply.content)
}

function Set-JournalField {
    param($Entry, [string] $Name, $Value)
    if ($Entry -is [Collections.IDictionary]) { $Entry[$Name] = $Value }
    elseif ($Entry.PSObject.Properties[$Name]) { $Entry.$Name = $Value }
    else { $Entry | Add-Member -NotePropertyName $Name -NotePropertyValue $Value }
}

function Get-UnsyncedEntries {
    param($Journal)
    return @($Journal.entries | Where-Object { -not $_.acknowledged -and $_.status -ne 'printing' })
}

# 服务永久拒绝某条结果（任务已结束、凭证已换）时，本机标为已处理并保留原因，避免阻塞后续轮询；记录不删除，仍用于防重复打印。
function Set-JournalRejected {
    param($Entry, [string] $Reason)
    $text = $Reason.Substring(0, [Math]::Min(180, $Reason.Length))
    Set-JournalField $Entry 'acknowledged' $true
    Set-JournalField $Entry 'rejected' $text
    Set-JournalField $Entry 'at' ([DateTime]::UtcNow.ToString('o'))
    return $Entry
}

# 原设备授权失效、重新配对成功后调用：旧设备的未同步结果无法再回传，转为“需在小程序核对”。
function Close-UnsyncedEntries {
    param($Journal, [string] $Reason)
    $closed = 0
    foreach ($entry in (Get-UnsyncedEntries $Journal)) { Set-JournalRejected $entry $Reason | Out-Null; $closed++ }
    return $closed
}

function Write-ProtectedJson {
    param([string] $Path, $Value)
    $json = ConvertTo-Json -InputObject $Value -Depth 20 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $entropy = [Text.Encoding]::UTF8.GetBytes('ElevenBakery.LabelPrinter.v1')
    $protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    $parent = [IO.Path]::GetDirectoryName($Path)
    [IO.Directory]::CreateDirectory($parent) | Out-Null
    $temp = $Path + '.tmp-' + [Guid]::NewGuid().ToString('N')
    try {
        [IO.File]::WriteAllBytes($temp, $protected)
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temp, $Path, $null) }
        else { [IO.File]::Move($temp, $Path) }
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

function Read-ProtectedJson {
    param([string] $Path)
    if (-not [IO.File]::Exists($Path)) { return $null }
    $entropy = [Text.Encoding]::UTF8.GetBytes('ElevenBakery.LabelPrinter.v1')
    $plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Path), $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    return [Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json
}

Export-ModuleMember -Function Assert-ServiceUrl, ConvertTo-PrintJob, New-PrintJournal, Find-JournalEntry, Set-JournalResult, Repair-InterruptedJobs, `
    Resolve-PrintServiceResponse, Get-PrintServiceErrorKind, Test-PrintDeviceRevoked, Format-PrintServiceError, Invoke-PrintHttp, Invoke-PrintService, `
    Set-JournalField, Get-UnsyncedEntries, Set-JournalRejected, Close-UnsyncedEntries, Write-ProtectedJson, Read-ProtectedJson
