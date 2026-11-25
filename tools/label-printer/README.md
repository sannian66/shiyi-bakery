# Windows 商品标签打印客户端

用于芯烨 XP-246B USB 打印机和 **40×30mm** 标签纸。每件商品打印一张，内容为店名、品名、规格、份数及完整订单号。Windows 电脑须保持开机并运行客户端，小程序通过店铺打印任务队列发送标签。

## 店内安装

1. 用 USB 连接 XP-246B，在 Windows 安装[芯烨官方 2/3 寸标签驱动](https://www.xprinter.net/companyfile/32.html)。厂商页面列出 XP-246B 的适用性。按驱动安装器要求完成安装。
2. 在 Windows 的打印机首选项里设置纸张 **宽40mm、高30mm**、纵向；校准标签间隙。关闭“适应页面”或额外缩放。
3. 将此文件夹整体复制到 Windows 电脑，双击 **启动标签打印.cmd**。不要只复制启动文件；`LabelPrinter.ps1`、`PrinterCore.psm1` 和 `LabelRenderer.cs` 都需要保留。
4. 选择 XP-246B，点击“打印本地测试标签”。核对出纸方向、中文、完整订单号与边缘没有裁切。本地测试不会连接云端或产生订单。
5. 在小程序的标签打印设置生成设备配对码，将服务的完整 HTTPS 地址及配对码填入客户端，点击“连接店铺”。服务地址由部署打印服务后提供，不是云环境 ID。
6. 点击“开始接收标签”；店员在小程序提交标签任务后，客户端每5秒检查并处理。关闭窗口或点“暂停接收标签”会停止接收。

客户端使用 Windows 自带 PowerShell、.NET、WinForms 和系统打印队列，没有额外 npm 依赖。如果电脑的脚本策略阻止启动，交由电脑管理员采用签名或单位允许的脚本运行方式；启动器不会更改系统策略。远程下载的文件可能需要在确认来源后，通过文件属性“解除锁定”允许运行。

## 打印结果与复打

“已提交 Windows 打印队列”表示驱动受理，**不等于标签已经出纸**。缺纸、卡纸、USB 断开等须在现场与 Windows 队列中核对。

客户端在调用打印机前保存任务标识。系统队列受理后记录 `spooled`；提交中出错或进程中断时记录 `uncertain`，避免恢复网络或重启后自动重复打印。已领取任务不会因过期自动重打；客户端优先重试原领取授权的结果同步，并防御性拦截重复任务 ID。需要补打时，应从订单页建立新的复打任务，先确认旧队列不会继续出纸。

配对授权和打印任务结果用 Windows 当前用户的 DPAPI 加密，存于 `%LOCALAPPDATA%\ElevenBakery\LabelPrinter\`。不保存顾客姓名、电话、地址或标签商品内容。请保留这些文件，不要通过删除记录解决打印问题；更换 Windows 用户时需要重新配对。

## 服务契约

客户端只接受 HTTPS 地址，POST JSON，并拒绝重定向。

```json
{"action":"pair","code":"一次性配对码"}
```

成功响应：`{"ok":true,"data":{"deviceId":"设备ID","token":"设备授权"}}`。

```json
{"action":"claim","deviceId":"设备ID","token":"设备授权"}
```

成功响应：`{"ok":true,"data":{"job":null}}`，或 `job` 包含 `id`、`leaseToken` 和 `payload`：

```json
{
  "orderNo": "TEST-20261117-0001",
  "shopName": "十一的面包",
  "mock": false,
  "paper": {"widthMm":40,"heightMm":30},
  "labels": [{"name":"海盐黄油卷","skuName":"标准","copyIndex":1,"copyCount":1}]
}
```

```json
{"action":"ack","deviceId":"设备ID","token":"设备授权","jobId":"任务ID","leaseToken":"领取授权","status":"spooled","error":""}
```

结果状态为 `spooled`、`uncertain` 或 `failed`。服务保留原设备、原领取授权的结果同步能力，已领取任务过期后进入人工核对。显式复打必须建立新任务 ID。每个任务最多200张；品名与规格各最多80字符，并须通过40×30mm版面完整显示检查。`mock: true` 会在纸上加“测试标签”标记。

## 验证范围

跨平台测试验证服务地址、任务数据和中断去重策略；PowerShell源已解析，并以.NET Framework4.8参考程序集编译标签绘制代码。真实 Windows 驱动、USB 通信、40×30mm 出纸与现场中文排版仍须用这台机器完成。代码不会将本地检查写成实际打印验收成功。

核心测试：`powershell.exe -NoProfile -File PrinterCore.Tests.ps1`。测试本身不调用打印机或云服务。
