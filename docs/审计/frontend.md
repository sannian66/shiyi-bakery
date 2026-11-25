# 十一的面包 · 小程序前端与交付工程审计

- 仓库：`/workspace/projects/2c1c2c04-3d62-4dd3-959e-15b14a67edea/shiyi-bakery`（HEAD `56a2c7e`，只读审计，未修改仓库任何文件）
- 范围：`miniprogram/` 全部、`project.config.json`、`tools/check-frontend.cjs`、`tools/deploy.sh`、`tools/label-printer/`、文档与工程化。为确认前端信任边界，只读查看了 `cloudfunctions/api` 的相关入口。
- 审计日期：2026-11-25；Node v22.23.5

## 实际运行结果

| 命令 | 结果 |
|---|---|
| `node tools/check-frontend.cjs` | 24/24 PASS，JS 语法与全部 JSON 通过 |
| `node --test tools/test/`（README/CLAUDE.md 写法） | **失败**：`Cannot find module '.../tools/test'`，tests 1 / fail 1 |
| `node --test tools/test/*.test.js` | 126/126 PASS |
| 包体（`find -printf %s` 汇总，源码未压缩） | 主包约 1,196 KB；admin 分包约 195 KB。其中 `styles/font.wxss` 360 KB，`images/hero.png` 170 KB，`images/story.jpg` 166 KB |

## 已核实做得对的地方（不计为问题）

- **价格与角色不信任前端**：`createOrder` 只传 `productId/skuId/qty`，服务端在 `snapshotLines` 里按当前价格重算（`cloudfunctions/api/lib/orders.js:181-215`）。ADMIN 类 action 在服务端检查 `isAdmin`（`api/index.js:193-195`），店主操作再走 `requireOwner`。前端的 `isAdmin`、`isOwner` 只放在 `globalData`，只用来控制界面显示，不写入本地缓存，也不参与权限判断。
- **防重复提交**：下单、充值、补款、退款、改单、批量运单、标签打印都有 `busy/submitting` 锁和持久 `requestId`，服务端按 `requestId` 做幂等（`orders.js:196`）。报价有 `quoteSeq`，旧响应不会覆盖新的选择。
- **接口密钥**：读取时服务端已置空（`fulfillment.js:97-105`），只返回“是否已配置”。`project.private.config.json` 已加入 gitignore。
- **图文内容**：用受控块渲染（`rich-blocks.wxml`），没有使用 `rich-text` 或 `web-view`。
- **Windows 客户端基础安全**：只允许 HTTPS，拒绝重定向，开启 TLS1.2，令牌用 DPAPI（CurrentUser）加密，配对码输入框掩码显示，有单实例锁，并采用“先记录再提交打印、中断后标为待核对”的防重打策略。

---

## 问题清单

### F1 · P1 · 店员邀请码明文写在仓库里，新环境里第一个用它加入的人会成为店主
- **位置**：`cloudfunctions/api/shop.config.js:19`（`ADMIN_INVITE_CODE: 'YZC32FYR'`）；`cloudfunctions/api/lib/admin.js:41-43` 在没有 `settings/secret` 时回退到这个值；前端入口是 `miniprogram/pages/mine/mine.js:52-68`（连点 5 次打开加入框）。
- **问题**：只要能看到仓库或 git 历史，就能拿到一个有效的管理员邀请码。管理员可以退款、改单、看顾客电话和地址。CLAUDE.md 写明“店主为首位加入的店员”，所以换到公司环境首次部署时，**谁先用这个码加入，谁就是店主**，能动资金流水、接口密钥和店主转交。在店主于 App 内换码之前，这个码一直有效。“5 次失败锁 1 小时”对已经知道正确码的人不起作用。
- **复现**：在新环境里，顾客身份进入“我的”，连点底部小字 5 次，输入 `YZC32FYR`，即成为 admin。若此前没有店员，同时成为 owner。
- **修复**：
  1. `ADMIN_INVITE_CODE` 默认改为 `''`。没有邀请码时，`joinAdmin` 一律拒绝。
  2. 首位店主改为运维引导：在云控制台给 `settings/secret` 写入一次性随机码，或用环境变量注入，并限定 24 小时内有效。
  3. 这个码已经进入 git 历史，应视为泄露。当前环境立即在“店员”页换码，并核对 `users` 集合里有没有陌生的 admin。

### F2 · P2 · README/CLAUDE.md 里的测试命令在 Node 22 上跑不起来，文档里的“通过”结论无法按文档复现
- **位置**：`README.md:11`、`CLAUDE.md:55`、`CLAUDE.md:72`（“完整 `node --test tools/test/` 110/110 通过”）；`tools/package.json` 的 `scripts.test` 是 `echo "Error: no test specified" && exit 1`。
- **复现**：Node v22.23.5 下运行 `node --test tools/test/`，报 `Cannot find module '.../tools/test'`，fail 1。改用 `node --test tools/test/*.test.js` 则 126/126 通过。
- **修复**：所有文档统一写成 `node --test tools/test/*.test.js`，或 `node --test "tools/test/**/*.test.js"`（Node ≥21 支持 glob）。在根目录加 `package.json`，写 `"test": "node --test tools/test/*.test.js && node tools/check-frontend.cjs"`，并加 `"engines": {"node": ">=18"}`。同时修掉 `tools/package.json` 里那个占位的 test 脚本。

### F3 · P2 · 页面异步加载完成后才建定时器，页面已隐藏或卸载时会泄漏定时器并在后台一直轮询
- **位置**：
  - `miniprogram/pages/order/order.js:120-135`：`onShow → load()`，经过两次 `await`（order、wallet）后才 `setInterval(tick,1000)` 或 `setInterval(poll,15000)`。
  - `miniprogram/pages/index/index.js:31-39`：`await app.ready` 之后 `setInterval`，而且建之前不先 `clearInterval`。
  - `miniprogram/pages/group/group.js:168-187`：同样的模式。
- **问题**：如果用户在请求返回前返回或切走，`onUnload/onHide` 清掉的是一个还不存在的定时器。之后建的定时器不会再被清理：订单页每 15 秒调用一次 `order` 云函数，直到小程序被杀；首页每秒 `setData` 一次。首页冷启动后马上切 tab，下次 `onShow` 会再叠一个定时器。
- **复现**：弱网下打开一个已支付订单，在 loading 期间点返回，用开发者工具的 Network/云函数调用记录观察，`order` 每 15 秒被调用一次。
- **修复**：每页维护 `this.alive` 或一个代次号，`onShow` 里设为 true 或加一，`onHide/onUnload` 里设为 false 或加一。异步返回后先检查再建定时器。建定时器前一律先 `clearInterval`。`label-printer.js` 里的 `loadVersion/visible` 写法可以直接复用。

### F4 · P2 · 结算没有绑定报价：实际扣款可能和页面显示的金额不同，余额支付时没有任何确认
- **位置**：`miniprogram/pages/checkout/checkout.js:44-47`（payload 里没有 quoteToken）、`:81-92`；`CLAUDE.md:24` 声称“`checkoutQuote` 返回……`quoteToken`。提交重算，过期或失败不得付款”。实际上 `cloudfunctions/api/lib/orders.js:112-160` 不返回 quoteToken，`createOrder` 也不校验。
- **问题**：报价之后，如果店主改了运费、满减、跑腿阶梯，或者团价变了，`createOrder` 会按新价格建单。`method=balance` 时 `payOrder` 直接扣余额，不会像微信支付那样弹出金额让用户确认。前端的余额判断用的还是旧的 `quote.total`。另外，文档对接口契约的描述和代码不符。
- **复现**：结算页拿到报价后，在后台把配送费从 5 元改成 8 元，顾客选余额支付后点提交，实际扣款比页面显示多 3 元。
- **修复**：`checkoutQuote` 返回对 `{items, selection, address, total, policy version}` 签名的 quoteToken。`createOrder` 要求带上它，金额不一致时返回业务错误码，前端收到后重新报价并提示“价格已更新”。至少要做到：`createOrder` 返回的 `total` 与 `quote.total` 不一致时，弹窗确认后才调用 `payOrder`。同时修正 CLAUDE.md 的描述。

### F5 · P2 · 订单列表快速切 tab 时，两次请求的结果会混在一起
- **位置**：`miniprogram/pages/orders/orders.js:90-109`；`miniprogram/admin/orders/orders.js:26-37`。
- **问题**：`switchTab → reload` 不检查 `loading`，也没有请求序号。A tab 的请求还没返回就切到 B，A 的结果会被 `concat` 到 B 的列表里，`this.page` 也会被多加一次，导致后续分页漏数据。在店员端，这可能导致“待出餐”列表里出现别的状态的单。
- **复现**：弱网下连续点“全部 → 待付款”，“待付款”列表里会出现已完成的订单。
- **修复**：仿照 `menu.js` 的 `menuSeq`：`fetch` 记下序号和 tab，返回时如果序号或 tab 不一致就丢弃结果，`page++` 也只在采纳结果时执行。

### F6 · P2 · Windows 标签客户端：服务端的 4xx 被一律显示成“无法连接”，单条回执失败会让整个队列永久卡住
- **位置**：`tools/label-printer/PrinterCore.psm1:84-90`；`tools/label-printer/LabelPrinter.ps1:59-62`、`:171`；对应的服务端 `cloudfunctions/api/lib/label-printing.js:82-84`、`:193-195`。
- **问题**：
  1. printBridge 对业务错误返回 HTTP 400/403。Windows PowerShell 5.1 的 `Invoke-WebRequest` 遇到非 2xx 会抛异常，代码捕获后统一提示“无法连接打印服务，请检查网络”。配对码错误、设备被撤销、店主转交后授权失效（`label-printing.js:84`）都会被误报成网络问题，`if ($value.ok -ne $true)` 这个分支实际上执行不到。
  2. `Invoke-Poll` 每次先补发所有未确认的回执。只要有一条被服务端永久拒绝（设备撤销返回 403，或任务已结束返回“打印任务已结束”），每次轮询都会在这里抛错，**永远走不到 claim**。
  3. 这时如果想重新配对，`pairButton` 会因为“还有未同步的打印结果”被拦住（`:171`），而 README 又要求不要删记录文件，客户端就进入死锁。
- **复现**：配对后，在小程序里“断开连接”，或者把店主转交给别人。客户端每 5 秒显示“无法连接打印服务”，重新配对被拒，只能手动删 `%LOCALAPPDATA%\ElevenBakery\LabelPrinter\journal.dat`。
- **修复**：在 catch 里读取 `$_.Exception.Response` 的响应体，解析 `msg` 并显示，用状态码区分网络错误和业务拒绝。回执遇到 403 或“已结束”时，把该条标为 `acknowledged=$true` 并加上 `rejected` 原因，不再阻塞后续轮询。授权失效时提示“请店主重新配对”，并允许在保留 journal 的前提下重新配对。另外，`Invoke-WebRequest` 运行在 WinForms 的 UI 线程，单次最长阻塞 12 秒，窗口会假死。建议改用 `Runspace` 或 `HttpClient` 异步调用（P3）。

### F7 · P2 · `tableList` 是公开接口，正式版里任何人都能拿到所有桌码 ID，不扫码也能下堂食单
- **位置**：`cloudfunctions/api/index.js:22`（PUBLIC，注释写着“开发版/体验版测试用”）；前端只在 `miniprogram/pages/menu/menu.js:119-131` 用 `envVersion !== 'release'` 隐藏这个入口。
- **问题**：堂食下单校验的唯一凭据是 `tableId`（`orders.js:189-191`）。正式版里，任何人在控制台调用 `wx.cloud.callFunction({name:'api',data:{action:'tableList'}})` 就能拿到全部桌号 ID，可以远程给任意桌下堂食单。顾客需要自己付款，所以资金损失有限，但会干扰出餐、产生恶作剧单。前端的 `envVersion` 判断不是安全边界。
- **修复**：服务端对 `tableList` 做 `requireAdmin`，或者校验 `ctx` 的环境版本、只对店员开放。前端在测试选桌时走管理员身份。

### F8 · P2 · 新建商品或团的保存没有幂等保护，网络超时后重试会重复上架
- **位置**：`miniprogram/admin/product-edit/product-edit.js:114-136`（虽然设置了 `saving`，但 `save()` 开头不检查它；新建时 `_id: undefined`，也不带 requestId）；`miniprogram/admin/group-edit/group-edit.js:98-117`（没有 busy 锁，也没有 requestId）。
- **问题**：`showLoading` 的 mask 能挡住大部分连点，但云函数在服务端已经写入、客户端却超时（显示“网络不太好，请重试”）时，店员再点一次保存，就会生成第二个商品或第二个团。团购还会被重复分享出去。
- **修复**：`save()` 开头判断 `saving/busy`。新建时在页面生成并保留 `requestId`，服务端按它去重，返回已创建的那条记录。

### F9 · P2 · 登录或设置拉取失败后不会自动重试，整个会话 `globalData` 都是空的
- **位置**：`miniprogram/app.js:15-18`、`:37-45`。
- **问题**：`app.ready = login()` 失败时返回 null，之后不再重试。`settings`、`tmplIds`、`isAdmin` 在整个会话里都保持为空：结算页门店地址显示“暂未填写”，订阅消息不再弹出，店员看不到管理入口。只有首页下拉刷新会补拉 settings，而且 `isAdmin` 和 `tmplIds` 还是补不回来。
- **修复**：`login()` 失败时做指数退避重试（例如 1s/3s/10s），`ready` 改为一个可以重新获取的 Promise。各页面的 `onShow` 发现 `settings` 为空时，触发 `app.refreshSettings()` 或 `app.login()`。

### F10 · P2 · 部署脚本已过时：默认只部署 2 个云函数，CLI 路径只适配 macOS，没有任何预检
- **位置**：`tools/deploy.sh:8`、`:15`、`:20`。
- **问题**：仓库现在有 5 个云函数（api、payNotify、fulfillmentWorker、logisticsNotify、printBridge），脚本默认只部署 `api payNotify`。在“改了 api 和 worker 共用逻辑”这类场景下，很容易只上线一半。CLI 路径写死为 `/Applications/...`，Windows 上无法使用。部署前不跑测试，不提示 `MOCK_PAY`、`MCH_ID` 的当前状态，也不提醒 printBridge 默认超时只有 3 秒（文档要求 60 秒）。各 `config.json` 里都没有声明 `timeout`。文档里也没有提到这个脚本。
- **修复**：默认部署全部 5 个函数，或者在不带参数时直接报错并列出函数名。CLI 路径支持 `WX_CLI` 环境变量。部署前先跑 `npm test`，并打印 `MOCK_PAY`、`MCH_ID`、`LABEL_PRINT_SERVICE_URL`、目标环境，要求输入 `yes` 确认。在每个函数的 `config.json` 里写上 `"timeout": 60`。在《上线指南》里写明这个脚本的用法。

### F11 · P2 · 没有 CI 和 lint，前端检查脚本也覆盖不到定时器和异步竞态
- **位置**：仓库里没有 `.github/` 或其他 CI 配置，也没有 ESLint/Prettier 配置。`tools/check-frontend.cjs:37` 的测试环境把 `setTimeout/setInterval` 都替换成了空实现。
- **问题**：所有质量门槛都靠人手动执行，而且 F2 说明文档给的命令本身就跑不起来。F3、F5 这类竞态和定时器泄漏，现有的冒烟测试从结构上就测不到。代码里有大量单行 200 字以上的超长语句（例如 `checkout.js:30`、`order.js:144`），可维护性差，也很难 review。
- **修复**：加一个 GitHub Actions 或 CODING CI，在 Node 18/22 上跑 `node --test tools/test/*.test.js` 和 `node tools/check-frontend.cjs`。引入 ESLint（`eslint:recommended` 加上 `no-floating-promises` 类规则）和 Prettier，并在 CI 中执行。在 check-frontend 的测试环境里实现可控的假定时器，补上“卸载后不应再有定时器”的断言。

### F12 · P3 · 主包里的资源过大：手写字体 base64 内联进 app.wxss，首页 logo 用的是 170KB 原图
- **位置**：`miniprogram/app.wxss:4` 用 `@import "/styles/font.wxss"` 引入 360KB，每个页面（含 admin 分包）启动时都要解析。`pages/index/index.wxml:7` 用 624×730 RGBA 的 `hero.png`（170KB），只显示成 46×48rpx 的小 logo。`story.jpg` 166KB（1131×2000）。只有 admin 用到的 `upload.png`、`stats.png` 也放在主包。
- **问题**：主包约 1.2MB，没有超过 2MB，但字体每加一批字就会继续变大（CLAUDE.md 记录已有 807 字、263.7KB），WXSS 解析也会拖慢冷启动。
- **修复**：字体文件放到云存储或 CDN，用 `wx.loadFontFace({global:true})` 异步加载，加载完成前用楷体兜底。另做一张 96×96 左右的 logo 小图替换 hero.png。`story.jpg` 改为云存储 fileID（后台本来就支持 `brandStoryImage`）。只有后台用到的图标移到 `admin/` 分包。

### F13 · P3 · 隐私与收录配置偏宽
- **位置**：`miniprogram/sitemap.json` 是 `allow *`；`app.json` 没有自定义隐私弹窗，也没有注册 `wx.onNeedPrivacyAuthorization`，小程序内没有隐私政策入口；`checkout.js:70-72` 和 `mine.js:42` 把 `chooseAddress` 拿到的原始对象（含 `telNumber`）以及跑腿位置明文存进本地 Storage。
- **问题**：admin、checkout、order、member 这些页面都允许被微信搜索爬虫收录，没有意义，还会让后台路径暴露在搜索结果里。隐私授权完全依赖平台的默认弹窗，小程序内找不到隐私政策。《上线指南》第 118 行列出了需要声明的项目，基本完整，这一项依赖后台配置。
- **修复**：sitemap 设为 `disallow`：`admin/*`、`pages/checkout/checkout`、`pages/order/order`、`pages/member/member`，只 allow 首页、菜单、团购、故事页。在“我的”页加一个隐私政策入口，在需要隐私授权的地方用 `<button open-type="agreePrivacyAuthorization">` 做自定义弹窗。本地只缓存必要的地址字段，并提供“清除已保存地址”的入口。

### F14 · P3 · 时间按设备时区处理，和服务端的北京时间不一致
- **位置**：`miniprogram/admin/settings/settings.js:8-9`、`:145`；`admin/group-edit/group-edit.js:7`；`admin/finance/finance.js:14`；`utils/util.js:8-13`；`pages/checkout/checkout.js:39`。对比 `admin/verification/verification.js:20`、`:94`，那里显式用了 +08:00。
- **问题**：店员手机时区不是 Asia/Shanghai 时（出差、海外家属代管），开团、截团时间、临时暂停截止时间、资金流水的日期筛选都会偏移，界面上显示的时间也和实际不一致。
- **修复**：统一写一个 `cnTs(date,time)` 和 `cnFormat(ts)`，固定用 +08:00，替换上述各处。

### F15 · P3 · 后台页面栈可能超过 10 层；店主身份缓存后不会刷新
- **位置**：`admin/order/order.js:27`（navigateTo 履约页）和 `admin/fulfillment/fulfillment.js:46`（navigateTo 订单页）会互相跳转；`admin/order/order.js:16` 读的是 `globalData.isOwner`，而 `admin/staff/staff.js:49-52` 转交店主后不会更新这个值。
- **问题**：订单页和履约页来回点 5 次左右，页面栈就会超过 10 层，之后 `navigateTo` 静默失败，用户会觉得按钮没反应。转交店主后，订单页仍显示店主专属按钮，点了会被服务端拒绝。
- **修复**：目标页已经在栈里时用 `navigateBack({delta})` 返回，或者改用 `redirectTo`。`navigateTo` 加上 `fail` 提示。转交店主或退出后调用 `app.login()` 刷新身份。

### F16 · P3 · 无障碍：整个项目没有任何 aria 属性，所有可点击元素都是 view+bindtap
- **位置**：全部 WXML 共有 240 处 `bindtap`，`aria-` 出现 0 次。`custom-tab-bar/index.wxml` 的 tab 项、`stepper` 组件的 +/− 都只是手绘图形加文字。index、home-btn、tab 角标、管理统计等处有 17–21rpx 的小字号。
- **问题**：开启读屏时，+/−、tab、支付按钮无法被识别。部分说明文字小于 22rpx，在小屏手机上看不清。
- **修复**：给 `stepper`、tab、底部主按钮加上 `aria-role="button"` 和 `aria-label`（例如“增加 海盐黄油卷”）。正文最小 24rpx。

### F17 · P3 · 上传失败时没有提示，客户端直传依赖存储权限配置
- **位置**：`admin/group-edit/group-edit.js:58-66`（`pickCover` 的 catch 是空的）、`admin/settings/settings.js:84-95`、`components/block-editor/block-editor.js:18`。
- **问题**：上传失败时，店员只看到 loading 消失，没有任何提示。图片通过 `wx.cloud.uploadFile` 从客户端直传，路径由客户端指定，能否防止顾客滥用上传完全取决于控制台的存储规则，仓库里没有对应的配置或检查（《上线指南》第 37 行只说“应限制”）。
- **修复**：统一封装成 `try { … } catch { toast('上传失败') } finally { hideLoading }`。在文档里写明存储规则：只允许 admin 写入 `products/`、`groups/`、`shop/` 前缀（用安全规则 `auth.openid in admins` 或改为云函数签发上传），其他人只读。

### F18 · P3 · 文档与代码在细节上不一致
- `CLAUDE.md:14` 写“四个云函数均已保存为60秒”，`docs/上线指南.md:5` 写“四个云函数”，但实际有 5 个，而且 printBridge 当前是 3 秒（同一文档第 114 行自己也写了）。
- `CLAUDE.md:24` 的 quoteToken 描述与代码不符（见 F4）。
- `README.md` 没有写 Node 版本要求，也没有提到 `tools/` 需要先 `npm ci`（`build-assets` 依赖 sharp 等包）。
- **修复**：统一改为“5 个云函数”，在 README 写明 Node ≥18 和 `cd tools && npm ci`，删除或修正 quoteToken 的描述。

### F19 · P3 · AppID 和云环境 ID 写死在代码里，开发和正式共用一个环境
- **位置**：`project.config.json:5`（`wxe8ac741538a5d136`）、`miniprogram/config.js:4`（`shiyi-d2g87uocx75ceb07e`）。
- **问题**：这两个值不是密钥，但它们是个人主体的配置，《公司账号上线计划》要迁到公司主体。开发版、体验版、正式版共用同一个数据库，测试数据只能靠 `mock` 标记隔离，误操作会直接影响正式数据。
- **修复**：`config.js` 按 `wx.getAccountInfoSync().miniProgram.envVersion` 选择 dev 或 prod 环境 ID。公司迁移清单里加上“替换 appid 和 env 并重新生成桌码”。

---

## 商业可交付评分（本范围）：**70 / 100**

**加分项**：
- 资金和角色的信任边界做得正确：价格、权限都由服务端重算和判定。
- 支付、退款、改单、运单、标签都有幂等 requestId 和 busy 锁。
- 报价请求有序号防乱序。
- 密钥读取时脱敏。
- 前端冒烟测试 24 项、业务测试 126 项都能通过（测试命令要改，见 F2）。
- Windows 客户端的防重打设计谨慎，文档对“未真机验证”的边界写得很诚实。

**扣分项**：
1. 管理员邀请码明文进了仓库，而且换新环境时第一个加入的人会成为店主（F1，P1）。这一项上线前必须修。
2. 文档给的测试命令跑不起来，没有 CI，没有 lint，部署脚本也过时（F2、F10、F11）。交付后店主一方没有可靠的回归手段。
3. 定时器泄漏、列表竞态、余额支付没有报价确认，这类真机上会出现的问题，在现有测试结构下都覆盖不到（F3、F4、F5）。
4. 打印客户端遇到撤销或授权失效会死锁，报错信息也有误导（F6）。
5. 包体和隐私细节还有优化空间（F12、F13）。

修完 F1–F6 并补上 CI 后，预计可以到 80 分以上。真机上的支付、地图、扫码和打印仍需按《上线指南》逐项实测，本次审计不代替这些验收。
