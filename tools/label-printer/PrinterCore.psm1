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

function Read-Utf8Stream {
    param($Stream)
    if ($null -eq $Stream) { return '' }
    if ($Stream.CanSeek) { $Stream.Position = 0 }
    $reader = New-Object IO.StreamReader($Stream, [Text.Encoding]::UTF8, $true)
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
}

function Invoke-PrintService {
    param([string] $ServiceUrl, [hashtable] $Body)
    $url = Assert-ServiceUrl $ServiceUrl
    $json = ConvertTo-Json -InputObject $Body -Depth 15 -Compress
    $httpStatus = 0
    $rawText = ''
    try {
        $response = Invoke-WebRequest -Uri $url -Method Post -ContentType 'application/json; charset=utf-8' `
            -Body ([Text.Encoding]::UTF8.GetBytes($json)) -UseBasicParsing -TimeoutSec 12 -MaximumRedirection 0
        $httpStatus = [int] $response.StatusCode
        $rawText = if ($response.PSObject.Properties['RawContentStream'] -and $null -ne $response.RawContentStream) {
            Read-Utf8Stream $response.RawContentStream
        } else { [string] $response.Content }
    } catch {
        $resp = if ($_.Exception -and $_.Exception.PSObject.Properties['Response']) { $_.Exception.Response } else { $null }
        if ($null -ne $resp) {
            try { $httpStatus = [int] $resp.StatusCode } catch { $httpStatus = 0 }
            try { $rawText = Read-Utf8Stream ($resp.GetResponseStream()) } catch { $rawText = '' }
            $errMsg = ''
            if ($rawText) {
                try {
                    $parsed = $rawText | ConvertFrom-Json
                    if ($parsed -and $parsed.PSObject.Properties['msg']) { $errMsg = [string] $parsed.msg }
                } catch {}
            }
            if (-not $errMsg) { $errMsg = '打印服务拒绝了请求。' }
            $errMsg = $errMsg.Substring(0, [Math]::Min(180, $errMsg.Length))
            $ex = New-Object InvalidOperationException(("[HTTP {0}] {1}" -f $httpStatus, $errMsg))
            $ex.Data['HttpStatus'] = $httpStatus
            throw $ex
        }
        throw '无法连接打印服务，请检查网络与服务地址。客户端会保留任务结果，恢复后继续同步。'
    }
    try { $value = $rawText | ConvertFrom-Json } catch {
        throw '打印服务返回格式异常，请稍后重试。'
    }
    if ($value.ok -ne $true) {
        $message = if ($value.PSObject.Properties['msg']) { [string] $value.msg } else { '' }
        if (-not $message) { $message = '打印服务拒绝了请求。' }
        $ex = New-Object InvalidOperationException($message.Substring(0, [Math]::Min(180, $message.Length)))
        if ($httpStatus) { $ex.Data['HttpStatus'] = $httpStatus }
        throw $ex
    }
    return $value.data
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
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temp, $Path, [System.Management.Automation.Language.NullString]::Value) }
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

Export-ModuleMember -Function Assert-ServiceUrl, ConvertTo-PrintJob, New-PrintJournal, Find-JournalEntry, Set-JournalResult, Repair-InterruptedJobs, Invoke-PrintService, Write-ProtectedJson, Read-ProtectedJson
