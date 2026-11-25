# 十一的面包 · 代码逻辑 / 可维护性 / 性能 / 工程化审计

- 审计对象：`/workspace/projects/2c1c2c04-3d62-4dd3-959e-15b14a67edea/shiyi-bakery`（main 分支，HEAD `56a2c7e`，工作区干净，只读审计，未改仓库；c8 等依赖装在 `/workspace/work/audit/c8`，覆盖率产物也在这个目录）
- 范围：`cloudfunctions/**`、`miniprogram/utils/**`、`miniprogram/pages|admin/**/*.js`、`miniprogram/images`、工程化配置。资金安全、订单并发、前端安全由其他同事负责；本文碰到相关问题时只按“代码结构 / 性能”角度写，标了【交叉】。
- 严重度：**P1** = 线上有明确的超时、数据错误或扩容风险，近期必须处理；**P2** = 明显影响可维护性或性能，下一个迭代处理；**P3** = 改进项。
- 行号以 HEAD 为准。

---

## 一、总览（数据）

| 指标 | 数值 |
|---|---|
| 云函数业务代码 | `lib/*.js` 共 3,616 行；`finance.js` 742 行 / 52.9KB，`fulfillment.js` 617 行 / 45.2KB |
| 超过 160 列的行 | 后端 128 行（`fulfillment.js` 49 行，最长 393 列；`finance.js` 28 行），前端 160+ 行（`member.js:13` 852 列，`order.js:38` 726 列，`checkout.js:30` 706 列） |
| 字符数最多的函数 | `finance.markPaymentPaid` 4.5K 字符，`catalog.saveGroup` 3.9K，`admin.stats` 3.8K，`fulfillment.processShipment` 3.6K，`createShipmentBatch` 3.6K，`orders.createOrder` 3.6K |
| 测试 | `node --test tools/test/*.test.js`：126/126 通过（Node 22）；用 Node 16.13.0 + 自写 node:test 垫片也是 126/126 通过 |
| 覆盖率（c8，含 miniprogram/utils） | 语句/行 88.19%，**分支 75.72%**，函数 79.36%（细节见第四节） |
| Lint / 格式化 / CI | 都没有（没有 `.eslintrc*`、`.prettierrc*`、`.github/`、`.editorconfig`、`engines` 字段） |

---

## 二、问题清单

### A. 模块结构与重复逻辑

**C1 · P2 · 订单履约方式和来源的归一化写了 5 份，而且语义不一致**
- 位置：`api/lib/orders.js:12-16 orderShape`、`orders.js:17-26 selectionOf`、`fulfillment.js:12-13 fulfillmentOf/sourceOf`、`admin.js:144-145 fulfillmentOf/sourceOf`、`miniprogram/utils/util.js:29 fulfillmentOf`
- 问题：每份对旧字段 `type` 的映射都不一样。`admin.sourceOf` 会把 `groupId` 当作团购判断依据，`fulfillment.sourceOf` 不会；前端版本遇到未知值兜底返回 `'express'`，后端原样返回；`selectionOf` 多了 `local` 别名。同一张旧订单在统计、履约、前端可能被归到不同类别。
- 方案：在 `lib/order-shape.js`（纯函数，不 require SDK）只保留一个 `normalizeOrder(o) → {source, mode, fulfillment}`。后端各处统一 `require` 它；前端复制同一个文件到 `miniprogram/utils/order-shape.js`，加一条测试断言两份内容逐字节相同（或在 `check-frontend.cjs` 里比对）。同时做一次数据迁移，把旧订单的 `source/fulfillment/mode` 补齐（见 C25），之后就能删掉兼容分支。

**C2 · P2 · “订单是否被资金锁住”的判断有 7 个版本**
- 位置：`admin.js:149-152`（7 个字段）、`fulfillment.js:15`（5 个字段）、`label-printing.js:11`（7 个字段）、`changes.js:15` 和 `finance.js:375`（3 个字段）、`finance.js:660`（4 个字段，多了 `shippingRefundBatchId`）、`orders.js:271`（2 个字段，没有 `financialLock`）、前端 `util.js:32,53`
- 问题：`changeLock/refundLock/activeChangeId/activeRefundId` 这些字段当前代码已经不写了（只有读），属于历史残留。字段一多一少，后续加新锁很容易漏改。【交叉：并发同事负责判断语义是否正确，这里只谈抽取】
- 方案：`common.js` 导出 `LOCK_FIELDS` 和 `isFinanciallyLocked(o, {includeShippingBatch})`，后端全部改用它；前端复用同一份常量。历史字段先保留在常量里，并注明“只读兼容，确认没有存量数据后删除”。

**C3 · P2 · 事务内读文档的 helper 有 4 份，模块之间为此互相 require**
- 位置：`finance.js:7 read`（被 `orders.js` 用 `require('./finance').read` 调了 18 次、被 `changes.js` 调了多次）、`fulfillment.js:26-29 txDoc`、`label-printing.js:14 read`、`admin.js:308,333,348` / `catalog.js:126,152` 里内联的 `tx.collection().doc().get().catch(() => ({}))`
- 问题：`orders` 依赖 `finance` 只是为了拿 `read`，这是环形依赖的主要来源（见 C4）。另外每一份都把任何错误都当作“不存在”（见 C12）。
- 方案：在 `common.js` 加 `txGet(tx, coll, id)`，只在 SDK 明确返回“不存在”（`errCode -502004` 或对应 errMsg）时返回 `null`，其他错误原样抛出。删除另外 3 份和内联写法。

**C4 · P2 · 环形依赖：通过函数内 require 绕开**
- 位置：`finance ⇄ orders`（finance 内 7 处 `require('./orders')`，orders 内 18 处 `require('./finance')`）、`finance ⇄ changes`（`finance.js:197,208,491,636`；changes 顶层 require finance）、`admin ⇄ fulfillment`（`admin.js:323,381`，`fulfillment.js:20,24`）、`finance → admin`（`finance.js:19`）。函数内 require 共 61 处（orders 24、finance 14、fulfillment 10）。
- 问题：依赖关系只能靠读完全部代码才知道；`orders.js:74-77` 的 `MODULE_NOT_FOUND` 兜底、`admin.js:279-280` 的 `enrich ? … : …`、`finance.js:19-23` 的 `if (admin.requireOwner)` 都是为“模块可能不存在”写的防御代码，现在已经是死代码。
- 方案：分层，并约定只能下层被上层引用：
  `common / pricing / rules / order-shape（纯函数）` → `repo/*`（txGet、payments 和 orders 的读写）→ `auth.js`（requireAdmin/requireOwner/isAdmin）→ `orders / finance / changes / fulfillment` → `index.js`。
  `markPaymentPaid → changes.commitChange` 这种反向调用改成在 `index` 或 `service` 层编排，或者注入回调（`finance.onChangePaid = changes.commitChange`）。可以加一条 `madge --circular cloudfunctions/api` 的 CI 检查。

**C5 · P2 · 权限检查写了 4 份，并且重复读库**
- 位置：`index.js:191-195`（`admin.isAdmin`）、`finance.js:14-17 requireAdmin`、`finance.js:18-24 requireOwner`（带一段永远不会执行的回退实现）、`fulfillment.js:19-25`（`requireOwner` 先 `requireAdmin` 再 `admin.requireOwner`）、`label-printing.js:13`
- 问题：一次 ADMIN 调用会读 `users/{openid}` 2 到 3 次；`requireOwner` 每次都 `getAll(users where role=admin)`，然后 `ownerOf` 在旧数据上还会写一次。错误文案也不一致：`'只有店主可以操作'` 和 `'只有店主可以操作资金'`。
- 方案：抽出 `auth.js`。`index` 层根据动作表上的元数据（`{fn, role: 'admin'|'owner'}`）统一鉴权一次，并把 `user` 对象放进 ctx 往下传。业务函数不再自己查角色；单测保留，直接断言动作表的元数据。

**C6 · P2 · 动作表里 handler 的参数顺序不统一**
- 位置：`index.js:12-110`。`admin.serveOrder(p, u)`、`admin.completeOrder(p, u)`、`admin.saveSettings(p, u)` 是 `(params, openid)`；`finance/fulfillment/changes/label` 是 `(openid, params)`；`catalog.*` 和 `admin.stats/adminOrders/deleteOrder/restoreOrder/groupSummary/tableQrcode` 不接收 openid，所以无法记录操作人。
- 方案：统一成 `fn(ctx, params)`，其中 `ctx = {openid, user, wxContext}`，所有写操作都记录 `updatedBy`。`admin.readyOrder`（`admin.js:322-324`）和 `admin.refundOrder`（`admin.js:356-358`）是转发壳，可以删除。

**C7 · P2 · `markPaymentPaid` 里“晚到付款登记待退”的代码块复制了 4 次**
- 位置：`finance.js:155-157, 162-164, 175-177, 182-184`
- 方案：抽出 `async function flagLatePayment(tx, p, transactionId, note)`，返回 `{changed:true, payment:p, late:true}`。整个 `markPaymentPaid`（57 行，4.5K 字符）再按 `purpose` 拆成 `applyOrderPayment / applyTopupPayment / applyChangePayment` 三个函数，用 `{order, topup, change}[p.purpose]` 分发。【交叉：资金同事】

**C8 · P2 · 魔法数字和时区换算散在各处**
- `8 * 3600e3` / `8 * 3600 * 1000` 出现 11 处（`common.js:38,43,48,50`、`rules.js:15`、`pay.js:8`、`orders.js:10`、`notify.js:24`、`verification.js:20` 等）。
- 租约 `60000` / `60e3` 出现在 `finance.js:498,694`、`fulfillment.js:338,339,370,388,471`；`48 * 3600e3`（快递 100 去重窗口）出现在 `fulfillment.js:351,415`；`10 * 24 * 3600e3`（自动确认收货）在 `orders.js:309`；`3 * 24 * 3600e3` 在 `catalog.js:80`；`10 * 60e3` 和 `2 * 60e3` 在 `index.js:119-120`；分页大小 `100/20/50/30` 也到处写死。
- 方案：新建 `lib/constants.js`，定义 `CN_OFFSET_MS`、`LEASE_MS`、`KD100_DEDUP_MS`、`AUTO_RECEIVE_MS`、`PAGE` 等常量，时区相关全部走 `common.cn*`（另外补一个 `cnWeekday`）。业务开关（自动收货天数、团购展示保留天数）放进 `shop.config.js`。

**C9 · P3 · 金额格式化写了 5 份，结果不完全一样**
- 位置：`pricing.js:15 yuan`、`utils/util.js:3 money`（`replace(/0$/,'')`）、`utils/fmt.wxs:2`、`admin/product-edit.js:4 yuan`、`admin/settings.js:6 yuan`
- 方案：前端只保留 `util.money`，并和 `fmt.wxs` 写同一套测试样例（0、1、10、105、1999、-50）；“元转分”的输入解析单独做成 `parseYuan`。

**C10 · P3 · 页面里复制粘贴的小工具**
- `requestId/token` 生成器有 7 份（`checkout.js:8`、`member.js:4`、`finance.js:3`、`fulfillment.js:9`、`label-printer.js:5`、`order.js:4`、`block-editor.js:2`），`ask` 模态框 Promise 封装有 5 份（`finance/fulfillment/label-printer/order/staff`）。
- 方案：放进 `utils/ui.js`，导出 `requestId(prefix)` 和 `confirm(opts)`。

**C11 · P2 · 死代码和没人用的导出、动作**
- 没有前端调用的后端动作：`deliveryQuote`（只有测试用到）、`labelPrinterSettings`（`index.js:44`，和 `labelPrintJobs` 完全相同）、`memberAccounts`（`index.js:82`，会跑完整的 `financeLedger`，然后丢掉 ledger）、`checkIntegration`（`index.js:102`）。
- 没有被调用的函数：`orders.markPaid`（`orders.js:244-248`）、`pay.unifiedOrder`（`pay.js:22-24`）、`fulfillment.assertRefundableShipment`（`fulfillment.js:35-37`）、`admin.ADMIN_TABS`（`admin.js:249-256`，`adminOrders` 在 262 行另写了一份）、`finance.requireOwner` 的回退分支（`finance.js:21-23`）。
- 只有本模块用、却被导出的：`finance.money/userIn/saveUser/hasStarted/publicPayment/processShippingRefundBatch`、`admin.ownerOf`、`catalog.publicProduct`、`common.cleanOpeningHours/cleanMemberLevels`，以及 `orders` 导出的 `cnDayStart/getAll/shippingFeeOf`（从 common 转手导出，`orders.js:318`）。
- 前端里永远走不到的分支：`util.js:34-35` 判断 `o.shipmentStatus`，但后端从来不写这个字段（后端写的是 `logisticsStatus`），所以“已创建运单 · 待交寄 / 配送中”这两个状态**永远显示不出来**，是实际的显示 bug。另外 `util.js:59 LEDGER_LABELS` 里的 `recharge/topup_payment/order_payment/sale/consume/balance_payment`，以及 `refundLabel` 里的 `succeeded/completed/pending_query/reserved`，后端都不会产生。
- 方案：删除以上内容；`statusText` 改成按 `logisticsStatus` 判断（`waybill_created/printing/awaiting_pickup/courier_waiting/in_transit`）。CI 里加 `eslint no-unused-vars`，再用 `knip` 或自写脚本扫描未使用的导出。

### B. 错误处理一致性

**C12 · P1 · `getDoc` 和各个事务内 read 把所有异常都当成“不存在”**
- 位置：`common.js:53-60`、`finance.js:7`、`fulfillment.js:26-29`、`label-printing.js:14`，以及 C3 列出的内联写法
- 问题：网络抖动、限流、权限错误都会被当成 `null`。
  - 读路径：顾客会看到“订单不存在 / 付款记录不存在”。`lazyMaintenance`（`index.js:118`）会误以为心跳缺失，转而在管理请求里同步跑完整维护。
  - 写路径（最危险）：`finance.userIn`（`finance.js:30`）读不到用户时会构造 `{role:'customer'}`，`saveUser`（`finance.js:38`）再用 `set` **整文档覆盖**。如果事务内读取因为非“不存在”的原因失败，又没有让事务中止，就会覆盖掉 `role/owner/balance`。【交叉：资金同事】
- 方案：同 C3，只吞掉“文档不存在”的错误码，其余抛出。`saveUser` 改成 `update` 明确字段，或者在 `userIn` 判断“文档确实不存在”时才走 `set`。加一个测试：让 mock SDK 的 `doc().get()` 抛网络错误，断言 `payOrder` 返回 500，并且用户文档没有被改写。

**C13 · P2 · 静默吞错没有日志**
- 后端 12 处 `catch {}` / `.catch(() => {})`：`changes.js:161,164`、`finance.js:531`（`pay.refund` 的异常被吞）、`finance.js:700,727,730,732,734`（maintenance 循环）、`orders.js:145,307`、`label-printing.js:176`、`common.js:78`。
- 问题：定时任务失败完全看不到；CLAUDE.md 也提到日志服务目前没有开通，只能靠 counters 观察。
- 方案：统一用 `logFail(scope, id, e)`，内容是 `console.error` 加上写入 `counters/maintenance-errors`（环形保存最近 50 条：`{at, scope, id, msg}`）。管理首页按这个文档显示“最近维护错误数”。`common.js:78` 建集合的失败可以继续忽略。

**C14 · P2 · 错误类型和错误码不统一**
- 业务错误有三种写法：`BizError(msg, code)`（`common.js:12`）、`Object.assign(new Error(msg), {manual|uncertain|providerCode})`（`fulfillment.js:146,351,533`，集成层）、`throw new Error(r.reason)`（`fulfillment.js:347`）。
- `index.js:197` 把不是 BizError 的错误统一转成 500“服务开小差”，导致 `configFor` 那条“原配送账号配置版本缺失…”（`fulfillment.js:146`）如果从 `cancelShipment` 冒出来，店员只能看到“服务开小差”。
- 前端 `utils/api.js:12` 用 `e.code ? e.message : '网络不太好'` 区分，500 也会被当作有文案显示。
- 方案：`common.js` 定义 `BizError(code, msg, {kind:'manual'|'uncertain', providerCode})`，同时导出一个错误码表 `ERR = {UNAUTHORIZED:401, FORBIDDEN:403, NOT_FOUND:404, CONFLICT:409, STALE:412, PROVIDER:502}`。“请刷新 / 状态已变化”这类改用 409/412，让前端可以统一提示“刷新后重试”。集成层改为抛 `ProviderError extends BizError`。

**C15 · P2 · 订阅通知的文案取决于旧字段 `order.type`**
- 位置：`notify.js:10,43,59,61`
- 问题：新订单的 `type` 只有 `dinein/pickup/delivery/mail/group` 这几种值。跑腿单 `type='delivery'` 时 `TYPE_NAME` 没有对应项，显示为空；团购自取或堂食的 `type='group'`，提示语会变成“马上送到你桌上”，table 字段为空。
- 方案：改用 `normalizeOrder(o).fulfillment/source`（C1）生成文案，并补上 `notify.valuesOf` 的单测（当前 notify 分支覆盖率 66%）。

### C. 性能：数据库查询

**C16 · P1 · `getAll` 按 skip 分页但没有 orderBy，可能重复或漏记录；而且会覆盖调用方的 limit**
- 位置：`common.js:63-72`；没有 orderBy 的调用有 `catalog.js:26,27,116,123,259`、`orders.js:79`、`admin.js:24`、`finance.js:21,599,619-621`（`allRows(C('users'))`）
- 问题：云数据库不保证没有排序时每页顺序稳定，翻页可能重复或漏掉。`finance.allRows` 用 Map 去重，能解决重复，解决不了遗漏。另外 `changes.js:159` 写的是 `getAll(query.limit(20))`，但 `getAll` 里会再调用 `.limit(pageSize)` 覆盖成 100，最多实际读 1,000 条，和本意（20 条）不符。
- 方案：`getAll(query, {max, orderBy:'_id'})` 默认强制 `orderBy('_id','asc')`，翻页改成游标方式（`where({_id: _.gt(lastId)})`），既稳定又能避免大 skip 变慢。`changes.maintenance` 改成 `.where({status:'awaiting_payment', expireAt: _.lte(now())}).limit(20).get()`。

**C17 · P1 · 管理端全表扫描：每次打开都把大量数据拉回内存**
- `admin.dashboard`（`admin.js:160-167`）：管理首页每次 `onShow` 都执行一次，会 `getAll` 当天全部已付款订单（`Infinity`），还会 `getAll` **最多 5,000 条待处理订单**。这是 50 次串行请求，目的只是按履约方式计数。
- `admin.stats`（`admin.js:191-194`）：并发发出最多 50 条 `skip(i*100)` 查询，skip 最大到 4,900，还额外 `getAll(ledger)` 拉全量数据（229 行）。
- `admin.groupSummary`（`admin.js:366`）：`Infinity`。
- `fulfillment.fulfillmentOrders`（`fulfillment.js:254-262`）：发货页每次 `onShow` 读最多 2,000 条订单、500 条运单、100 个批次；返回时 `orders` 本身和 `groups[].orders` 各带一份完整订单（数据量翻倍）；还会再调用 `fulfillmentOptions → availability → rawSettings`（一次请求读 `settings/integrations` 3 次，`users` 2 次）。
- `finance.financeLedger`（`finance.js:591-604`）：店主资金页每次读**全部** ledger、topups、users，前端只显示前 100 条（`admin/finance.js:26`）。
- 方案：
  1. 计数类改用 `count()`，或者用 `db.collection('orders').aggregate().match(...).group({_id:'$fulfillment', n:$.sum(1)})`。
  2. `stats` 用 aggregate 按天分组（`$.dateToString` 或预先存一个 `paidDay` 字段），热门商品用 `unwind(items).group`。
  3. `fulfillmentOrders` 只查 `status:'paid', shipmentId:'', fulfillment in [courier, express]`，只返回列表需要的字段（用 `.field()` 投影），不再重复返回 `orders`。运单只查活跃状态，或者最近 7 天的。
  4. `financeLedger` 做服务端分页（`createdAt` 游标，每页 100 条），用户列表单独提供一个接口。
  5. 下单、退款时冗余维护 `counters/daily-YYYYMMDD`（当日单数和收入），dashboard 直接读这一个文档。

**C18 · P1 · `walletReconcile` 每天全量读 users 两次加全部 ledger，数据量没有上限**
- 位置：`finance.js:618-631`，由 `maintenance`（`finance.js:735-736`）在定时任务里每天触发
- 问题：ledger 是只追加的，数据量只增不减。按每次 100 条串行读取估算，数据到几万条时会占满 60 秒，并且拖住同一次 timer 里排在它后面的任务。
- 方案：
  1. 用 `aggregate().group({_id:'$openid', sum: $.sum('$walletDelta')})` 一次算出每人汇总。
  2. 或者做增量对账：`counters/wallet-reconcile` 记下 `lastLedgerAt`，每个用户文档维护 `ledgerSum`，在 `ledger()` 写入时同步累加，对账时只比较 `balance === ledgerSum`。
  3. 对账单独用一个定时触发器（每天一次），不放在每 2 分钟一次的 timer 里。

**C19 · P1 · 定时任务没有时间预算，按 60 秒超时会被截断**
- `api` 的 `timerJob`（`index.js:129-140`）每 2 分钟一次，**串行**执行：
  - `expireJob`：最多 100 张过期订单，每张调用 `pay.query` 和 `pay.close` 两次微信接口（`orders.js:296-308`）。
  - `autoRestock`。
  - `finance.maintenance`：20 笔退款，每笔可能调 refund 和 query；20 笔余额预占；20 笔晚到付款；10 个合包批次，每批 5 笔退款；以及每日对账。
  - `changes.maintenance`。
- 真实支付开启后，任何一个积压的时刻都可能超过 60 秒。函数被截断后，后面的任务这一轮根本不会执行，而且下一轮仍按同样顺序从头开始，**后面的任务可能长期饿死**。
- `fulfillmentWorker → api.__fulfillmentWorker`：单个运单最多做快递 100 `create`、`print`、`subscribe` 三次 HTTP 调用，每次超时 10 秒（`http.js:21`），一轮最多 2 个运单，最坏要 60 秒以上；而运单租约也是 60 秒（`fulfillment.js:338`），超时后租约过期可能被重复处理。
- 方案：
  1. `timerJob` 加 `deadline = start + 45s`，每个子任务和每次循环之前检查 `if (now() > deadline) break`，处理不完的留给下一轮。
  2. 子任务轮转起点（记录 `counters/timer.cursor`），或者拆到不同的触发器：取消超时单和补货每 2 分钟；退款核对每 2 分钟；对账每天。
  3. `expireJob` 内部用并发上限为 5 的池（例如 `p-limit` 或自写）。
  4. worker 每轮只处理 1 个运单，或者把 HTTP 超时改成 8 秒并让租约大于“单轮最坏耗时”，比如 90 秒。【交叉：并发同事】

**C20 · P1 · 履约 worker 的查询可能被长期在途的快递运单“饿死”**
- 位置：`fulfillment.js:595-609`
- 问题：查询条件包含 `in_transit/courier_waiting`，按 `updatedAt asc` 只取 100 条。快递 `in_transit` 的运单在循环里只是 `continue`，不计数，但它们会占满这 100 条名额。一旦积压的在途快递单达到 100 条以上（团购邮寄几天内就可能达到），新进入 `queued` 的运单永远排不进前 100 条，**取号就会停止**。
- 方案：分成两条查询：`state in [queued, processing, reconcile, waybill_created]` 按 `updatedAt asc limit 10`；`fulfillment:'courier', state in [courier_waiting, in_transit]` 按 `nextCheckAt asc limit 10`。快递在途单依赖回调，不需要轮询。补一个测试：101 条快递在途单加 1 条 queued 单，断言 queued 单会被处理。

**C21 · P2 · N+1 查询和串行等待**
- `catalog.saveGroup`：逐个 `getDoc('products', id)`（`catalog.js:253-257`）→ 改成 `C('products').where({_id: _.in(ids)}).get()`。
- `fulfillment.processShipment`：逐单 `getDoc`（`fulfillment.js:348`）；`markShipmentHandover`（526 行）和 `cancelShipment`（460 行）也一样 → 改用 `_.in`。
- 运单关联订单的更新在事务外逐条执行（`fulfillment.js:355,382`），可以改成 `where({_id:_.in(ids)}).update`（非事务路径）。
- `orders.snapshotLines` 每次下单或报价都 `getAll(categories)`（`orders.js:79`）→ 只按本单用到的 categoryId 查，或者在模块级做 60 秒缓存。
- `orders.checkoutQuote` 用了**事务**来做只读快照（`orders.js:115`）→ 改成普通读，事务只留给 `createOrder`。
- `catalog.home`：`getSettings` 在 `Promise.all` 之后串行执行（`catalog.js:43`）→ 合并进同一个 `Promise.all`。
- `orders.expireJob` 的自动确认收货逐条 update（`orders.js:310-312`）→ 改成 `where({status:'shipped', shippedAt:_.lt(...), pendingChangeId:'', pendingRefundId:''}).update`（需要保证字段有默认值）。

**C22 · P2 · `myOrders` 先分页再过滤 archived，前端会误判“没有更多了”**
- 位置：`orders.js:285-288`，前端 `pages/orders/orders.js` 用 `r.length < 20` 判断 `noMore`
- 问题：某一页里只要有归档单，返回条数就会少于 20，翻页提前停止，后面的订单再也看不到。
- 方案：把 `archived: _.neq(true)` 放进 where 条件；顺手把 skip 分页改成 `createdAt` 游标（C16）。

**C23 · P2 · 每次冷启动执行 21 次 `createCollection`**
- 位置：`common.js:75-80`，在 `index.js:164,182,191` 每个入口都会调用
- 问题：每个新实例的第一个请求都要额外做 21 次数据库管理调用（全部失败），冷启动延迟明显增加，并占用调用配额。
- 方案：改成只在 `joinAdmin` 第一次成功、店主首次进入后台，或者 `tools/deploy.sh` 部署后执行一次。也可以先读 `counters/schema` 的版本号，版本相同就跳过。

**C24 · P2 · 每次内部调用都写一次诊断文档**
- 位置：`index.js:141-155` 在 `main` 第一行执行，`fulfillmentWorker/index.js:4-17` 是复制的一份
- 问题：只要调用不带 OPENID（payNotify、logisticsNotify、printBridge 轮询、worker），每次都会写 `counters/timer-diagnostic-api`。打印电脑轮询越频繁，写入越多；而且这些写入会**覆盖**真正的定时触发诊断，诊断结果变得不可信。
- 方案：只在 `event.Type` 是 `Timer/timer` 时记录诊断，或者用一个开关（`shop.config.TIMER_DIAGNOSTIC`）控制，排查结束后关闭。两份 `recordTimerDiagnostic` 抽到一个共享文件（云函数之间不能直接 require，可以用部署脚本复制，或者 worker 只透传 event，交给 api 记录）。

**C25 · P2 · 查询里依赖 `_.neq` 和 `_.or + exists(false)`，用不上索引**
- 位置：`admin.js:161,166,189,229,259`（`mock: _.neq(true), transactionId: _.neq('MOCK')`、`archived: _.neq(true)`）、`admin.js:266-269`（`fulfillment in … OR (fulfillment 不存在 AND type in …)`）
- 方案：
  1. 一次性迁移脚本：给所有订单补齐 `source/mode/fulfillment/archived:false/env:'live'|'mock'`。
  2. 查询改成等值条件，`{env:'live', archived:false, status, fulfillment}`，可以用上组合索引。
  3. 迁移完成后删除 `type` 兼容分支（C1）。

### D. 性能：前端

**C26 · P1 · 每秒用 setData 整体刷新大数组**
- `pages/index/index.js:58-67 tick`：每秒把整个 `groups` 重新 setData，每个团都带完整的 `items` 和 `descriptionBlocks`。
- `pages/groups/groups.js:14-24 tick`：每秒 setData 最多 30 个团的完整对象。
- 方案：
  1. 列表只在 `load` 时 setData 一次，并且后端 `home/groupList` 只返回列表需要的字段（标题、封面、时间、状态、joined），不带 items 和 blocks。
  2. tick 只更新倒计时字段：`this.setData({ 'groups[0].cd': '..', 'groups[1].cd': '..' })`，或者把倒计时放进自定义组件内部自己计时。
  3. 页面不可见时 `onHide` 清掉计时器（目前已有）。`index.onShow` 在 `await app.ready` 之后才 `setInterval`，如果在 ready 之前就切走页面，计时器会泄漏，应在 set 之前先 clear。

**C27 · P2 · 订单详情页重复轮询，并附带不必要的请求**
- 位置：`pages/order/order.js:14,25-28,36,38`
- 问题：`paid/shipped` 状态下同时开着 15 秒的 `setInterval(poll)`；`unpaid` 状态下每秒的 tick 里还会再触发一次 poll。每次 `load` 都会调用 `wallet`（服务端读 ledger 50 条、topups 30 条、settings），而钱包只有未付款或补款时才用得到。每次 onShow（包括从二维码预览返回）都会全量 load。
- 方案：只保留一个计时器；`wallet` 只在 `status==='unpaid' || canSupplement` 时请求；poll 时对比一个 `revision` 字段（后端返回 `version` 加 `updatedAt`），没有变化就不 setData。

**C28 · P2 · 其他重复请求**
- `admin/order/order.js:8-9`：`onLoad` 和 `onShow` 都调用 `load()`，第一次打开会请求两次（`adminOrder` 内含 payments、refunds、changes 三次查询）→ 只在 onShow 里调用，或者加 `this.loaded` 标记。
- `admin/fulfillment.js:17` 和 `admin/finance.js:12`：每次进入页面都重新调用 `login`（服务端会 getSettings 加 getAll 管理员）→ 直接用 `app.globalData.isOwner`。
- `pages/checkout/checkout.js:37`：每次 onShow 都重新请求 `wallet` 和 `checkoutQuote`，从地图或地址选择返回时也会触发 → 只在可能发生变化时才刷新。
- `admin/orders/orders.js:19`：每 20 秒 `checkNew` 拉一整页 → 改成 `adminOrders({since: lastPaidAt})` 只拉增量（后端已经支持 `since` 参数）。
- `admin/index` 每次 onShow 都调 `dashboard`（见 C17），建议加 30 秒节流。

**C29 · P2 · setData 数据量和频率**
- `menu.js`：每次点 +/- 都 `setData({sum})`，其中包含整个 `lines`、`byProduct`、`bySku`；`sections` 带完整商品（description、全部 images）。
- `admin/orders.js:34`：每次翻页都把 `list.concat(...)` 整体重新 setData。
- `checkout.js:72 onShipInput`：每输入一个字都同步执行 `wx.setStorageSync`。
- `admin/fulfillment.js:33-37`：把 `groups[].orders` 全部经过 decorate 之后再 setData，可能接近单次 setData 1MB 的上限。
- 方案：只 setData 变化的路径（`'sum.count'`、`'sum.total'`、`` `sum.bySku.${key}` ``）；翻页时用 `` `list[${n}]` `` 追加；storage 写入改为节流 500ms，或者在 `onUnload` 时再写；菜单商品只保留渲染需要的字段（`publicProduct` 中的 description 改成打开详情时再取）。

**C30 · P2 · 图片体积（`miniprogram/images` 共 680KB，主包 1.20MB，后台分包 195KB）**

| 文件 | 现状 | 显示尺寸 | 建议 | 估算 |
|---|---|---|---|---|
| hero.png | 169.9KB，624×730 RGBA | 46×48rpx（首页小 logo，@3x 约 72px） | **另存一张派生图** `hero-logo.png`，宽 144，量化到 128 色，原图保留（CLAUDE.md 要求不覆盖原素材） | **约 4KB**（-97%） |
| story.jpg | 165.8KB，1131×2000 | 故事页全宽 | 宽 750，q78，progressive；或 webp q75 | 约 69KB / 63KB（-60%） |
| 16 个图标 PNG | 7–33KB，320×320 调色板 | 38–130rpx（@3x 最大约 195px） | 192×192，64 色 + oxipng/pngquant | 每个约 2.6–6.8KB，合计 **约 366KB → 约 75KB** |
| styles/font.wxss | 360KB（base64 woff2，807 字） | 全局 `@import` 在 app.wxss | 改成 `wx.loadFontFace` 从云存储 / CDN 异步加载（全局 `global:true`），或者只在用到 `.hand` 的页面引入；先加载出来之前用系统字体 | 主包 -360KB，减少首屏 WXSS 解析 |

  - 估算方法：用 PIL 实测（LANCZOS 缩放，FASTOCTREE 量化，optimize）。用 pngquant/oxipng 一般还能再降 10–20%。原图同尺寸重压几乎没有收益（不到 3%），收益主要来自缩小尺寸。
  - `tools/art/*.mjs` 生成插画时把输出尺寸改为 192；`build-assets.mjs` 加一步 sharp 的 `png({palette:true, quality:80})`。hero 和 story 属于店主素材，只生成派生文件，不改原图。

**C31 · P3 · 后端冷启动和函数体积**
- `api/index.js` 在顶层就 require 了 `catalog/orders/admin`，连带 `pricing/pay/rules/notify`；finance、changes、fulfillment、label 已经是懒加载，这部分做得对。主要开销在 `wx-server-sdk`（约 3MB 依赖树）和 C23 的建集合。
- `payNotify/logisticsNotify/printBridge/fulfillmentWorker` 都要经过 `callFunction('api')` 中转，每次回调都要承受两次冷启动。可以考虑把 `api` 的“内部入口”拆成一个独立的 `internal` 函数，只加载 `finance/fulfillment`；或者给 `api` 配置预置并发，避免冷启动。

**C32 · P2 · 每次查看核销码都重新生成并上传小程序码**
- 位置：`fulfillment.js:216-232`（`tableQrcode` 在 `admin.js:387-401`，同样的问题）
- 问题：每点一次“出示凭证”，就调用一次 `wxacode.getUnlimited` 并 `uploadFile` 一个新文件（文件名带随机后缀）。浪费接口配额和存储，云存储里会不断堆积无用文件。
- 方案：用确定的路径 `qrcodes/verify-${hash(code)}.png`，先查订单上的 `verificationQrFileId`，有就直接复用；桌码同理，按 `tableId` 缓存 fileID。

### E. 可读性和规范

**C33 · P2 · 一行塞多条语句，代码近似“压缩风格”**
- 后端 128 行、前端 160 多行超过 160 列；例如 `fulfillment.js:17`（393 列的 `STATUS_TEXT`）、`fulfillment.js:261,265,296`；前端 `member.js:13`（852 列）、`order.js:38`（726 列，整个 `poll` 写在一行）、`checkout.js:30`（706 列，团购初始化的分支全在一行）、`group-summary.js:32`（660 列）。
- 后端大量 `const x = ...; if (...) bad(...); await ...;` 这种同一行多条语句的写法（`finance.js:38,57-60,113,130-132`）。
- 影响：diff 和 code review 很难读；c8 的**行覆盖率因此虚高**（一行里只要执行到一部分就算覆盖），实际应以 75.7% 的分支覆盖率为准；断点调试也很难定位。
- 方案：引入 Prettier（`printWidth: 120, singleQuote: true, trailingComma: 'all'`），**单独提交一次纯格式化的 commit**，并把这个 commit 写进 `.git-blame-ignore-revs`，之后在 CI 里强制格式检查。格式化以后再考虑拆函数。

**C34 · P2 · 大文件需要拆分**
- `finance.js`（742 行）可按职责拆成：`payments.js`（ensurePayment、markPaymentPaid、verify、switch、payRecord）、`wallet.js`（userIn、consume、restore、topup、adjust、reconcile）、`refunds.js`（reserve、process、finish、returnStock、refundTopup、late）、`shipping-refund.js`（合包退邮费）、`ledger.js`。
- `fulfillment.js`（617 行）可拆成：`verification.js`（核销和延期）、`preparation.js`、`shipments.js`（批次、处理、取消、复打）、`callbacks.js`（handleCallback）、`integration-config.js`（cleanConfig、configReady、availability）。
- `admin.js` 里的 `stats/dashboard` 拆到 `reports.js`。
- 拆分时保持 `module.exports` 名称不变，由 `finance/index.js` 统一 re-export，现有测试不用改。

**C35 · P3 · 命名不一致**
- 同一个概念有多个名字：`verifiedAt` 和 `verificationAt` 混用（`finance.js:365`、`changes.js:16`、`order.js:38`）；`deliveryCostIncurred` 和 `deliveryFeeIncurred` 同时写同一个值（`fulfillment.js:382,449,511`）；`shippingRefundedAmount` 和 `shippingRefundAmount`（`fulfillment.js:63`）；`refundLabel` 里的 `success/succeeded/completed`。
- 变量名过短：`o/p/c/g/s/r/q/a/l` 在长函数里难以追踪（例如 `processShipment` 里的 `c` 既表示 config，又在别处表示 category 或 counter）。
- 方案：在 `docs/数据字典.md` 写明字段的规范名；读取旧字段统一放进 `normalizeOrder`，写入只用规范名；长函数里的参数改成完整名称（order、payment、shipment、config）。

**C36 · P3 · `labelPrintJobs` 这个“读接口”里有批量写**
- 位置：`label-printing.js:92`，每次打开列表都会执行一次 `where(...).update` 把超时任务标为 uncertain
- 方案：移到 `timerJob` 或 `claimJob` 里做；读接口保持没有副作用，也方便做缓存。

### F. 工程化

**C37 · P2 · 没有 ESLint、Prettier、EditorConfig**
- 方案（全部是开发依赖，放在根目录 `package.json`，**不进入云函数包**）：
  - `eslint@9` 平面配置：两套 env，云函数用 `node: true, ecmaVersion: 2021`，小程序用 `globals: {wx, App, Page, Component, getApp, getCurrentPages}`。
  - 规则：`no-unused-vars`、`no-undef`、`max-len`（120，警告）、`max-statements-per-line`（1）、`complexity`（15，警告）、`max-lines-per-function`（80，警告）、`no-restricted-syntax`（禁止 `structuredClone`、`Array.prototype.findLast`、`fetch`，防止用到 Node 16 不支持的 API）、`es-x/no-*` 插件按 ES2021 设上限。
  - 加 `import/no-cycle` 检查环形依赖（C4）。

**C38 · P2 · 没有 CI**
- 建议 `.github/workflows/ci.yml`：

```yaml
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    strategy: { matrix: { node: [16.13.0, 18, 22] } }   # 16 用于语法/加载冒烟，18/22 跑 node:test
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: '${{ matrix.node }}' }
      - run: npm ci                      # 根目录 devDeps：eslint/prettier/c8
      - run: npx prettier --check .
      - run: npx eslint .
      - if: matrix.node == '16.13.0'
        run: for f in $(git ls-files 'cloudfunctions/*.js'); do node --check "$f"; done
      - if: matrix.node != '16.13.0'
        run: npx c8 --check-coverage --branches 75 --functions 80 node --test tools/test/
      - run: node tools/check-frontend.cjs
      - run: git diff --exit-code         # 防止生成文件漂移
```

- 也可以把本次审计用的 Node 16 垫片（`/workspace/work/audit/node16/run.js`，约 20 行）放进 `tools/test/node16-shim.js`，让 16.13.0 也能完整跑一遍测试。

**C39 · P2 · 依赖版本没有锁定**
- 5 个云函数的 `package.json` 都写的是 `"wx-server-sdk": "~3.0.1"`，而且**都没有 lockfile**，云端安装依赖时可能装到 3.0.x 的不同补丁版本，部署结果不可复现。
- `tools/package.json` 有 lockfile，但 `scripts.test` 还是 npm 默认的“no test specified”占位，`description/author` 也是空的。
- 根目录没有 `package.json`，也没有 `engines`、`.nvmrc`。本地实际用 Node 22，线上是 16.13；测试用的 `node:test` 需要 Node 18 以上，所以**测试从来没有在线上的运行时版本上跑过**。
- 方案：云函数改成精确版本 `"wx-server-sdk": "3.0.1"`（或者经验证的版本），并提交 `package-lock.json`（选择“云端安装依赖”时也会按 lock 安装）。根目录新建 `package.json`，写上 `"engines": {"node": ">=18"}`（开发和测试用），`"scripts": {"test": "node --test tools/test/", "check": "node tools/check-frontend.cjs", "lint": "eslint .", "fmt": "prettier -w ."}`，云函数目录里写 `"engines": {"node": "16.13"}`。

**C40 · P3 · 部署脚本过时**
- 位置：`tools/deploy.sh:15`
- 问题：默认只部署 `api payNotify`，漏掉了 `fulfillmentWorker/logisticsNotify/printBridge`；CLI 路径写死成 macOS 路径（第 8 行）；不会校验 60 秒超时、Nodejs16.13 这些配置。
- 方案：默认部署 5 个函数，CLI 路径可以用 `$WX_CLI` 覆盖；部署后执行 `cloud functions info` 检查 `timeout === 60 && runtime === 'Nodejs16.13'`，不符合就让脚本失败。

**C41 · P3 · `printBridge` 的超时仍是默认 3 秒**
- 位置：`printBridge/config.json` 只配置了 permissions，CLAUDE.md 也写着“当前默认 3 秒”
- 问题：`callFunction('api')` 加上 api 冷启动很容易超过 3 秒。
- 方案：`config.json` 里写明 `"timeout": 60`（`logisticsNotify` 同理），用代码把配置固定下来，不再依赖控制台手工设置。

---

## 三、建议新建的索引

云数据库默认只有 `_id` 索引。下表根据代码里实际出现的 where 和 orderBy 整理。“方向”指 orderBy 的方向；组合索引的字段顺序是：等值条件在前，范围或排序字段在后。

| 集合 | 索引（字段:方向） | 服务的查询 |
|---|---|---|
| orders | `openid:1, createdAt:-1` | 顾客“全部订单”，`orders.js:286` |
| orders | `openid:1, status:1, createdAt:-1` | 顾客分标签页（unpaid/ongoing/done） |
| orders | `status:1, expireAt:1` | 超时取消，`orders.js:296` |
| orders | `status:1, shippedAt:1` | 自动确认收货，`orders.js:309` |
| orders | `status:1, paidAt:-1` | 发货页，`fulfillment.js:254`；dashboard / stats 的 `paidAt` 范围查询 |
| orders | `groupId:1, status:1, paidAt:1` | 团汇总 `admin.js:366`；发货页按团筛选 |
| orders | `status:1, fulfillment:1, archived:1, paidAt:1` | 后台待出餐 / 待配送 / 待发货，`admin.js:264-272`（需要先完成 C25 迁移） |
| orders | `status:1, archived:1, createdAt:-1` | 后台已发货 / 已完成 / 全部 |
| orders | `paidAt:1, status:1` | dashboard、stats（在 `env` 字段迁移完成前） |
| orders | `verificationCode:1` | 核销查单，`fulfillment.js:178`（历史数据缺少该字段，先建非唯一索引；补齐后可改成唯一索引，代替 `limit(2)` 的唯一性校验） |
| payments | `orderId:1` | 订单详情，`finance.js:633` |
| payments | `status:1` | `balance_reserved` 补偿，`finance.js:729` |
| payments | `automaticRefundRequired:1` | 晚到付款退回，`finance.js:731` |
| refunds | `orderId:1` | 订单详情 |
| refunds | `status:1` | 退款核对，`finance.js:726` |
| ledger | `openid:1, createdAt:-1` | 会员钱包 `finance.js:308`；资金页按顾客筛选 |
| ledger | `createdAt:-1` | 资金页（全部）、对账、stats（`createdAt`，再加 `mock` 条件） |
| topups | `openid:1, createdAt:-1` | 钱包、资金页 |
| topups | `createdAt:-1` | 资金页（全部） |
| users | `role:1` | 管理员和店主查询，`admin.js:24,73`；`finance.js:21` |
| products | `onSale:1, archived:1, sort:-1` | 首页 `catalog.js:40`；菜单 `catalog.js:27` |
| products | `categoryId:1` | 删除分类，`catalog.js:207` |
| groups | `closed:1, endAt:1` | 首页、团列表，`catalog.js:41,80` |
| groups | `endAt:1` | 团列表 `_.or` 的第二个分支 |
| groups | `createdAt:-1` | 后台团列表，`catalog.js:232` |
| order_changes | `status:1, expireAt:1` | 改单超时撤销（配合 C16 的修改） |
| shipments | `state:1, updatedAt:1` | worker，`fulfillment.js:596` |
| shipments | `fulfillment:1, state:1, nextCheckAt:1` | C20 拆分以后的跑腿轮询 |
| shipments | `groupId:1, createdAt:-1` | 发货页按团筛选 |
| shipments | `createdAt:-1` | 发货页（全部） |
| shipments | `taskId:1`、`waybill:1` | 快递 100 回调查找，`fulfillment.js:575` |
| shipment_batches | `createdAt:-1` | 发货页 |
| shipping_refund_batches | `status:1` | 维护任务 |
| label_print_jobs | `status:1, leaseUntil:1` | 超时标记，`label-printing.js:92` |
| label_print_jobs | `orderId:1, createdAt:-1`、`createdAt:-1` | 任务列表 |
| label_printers | `revokedAt:1, createdAt:1` | 设备列表 |
| tables | `deleted:1` | 数据量小，可选 |

建议把这份清单写进 `docs/上线指南.md` 的“数据库索引”一节，或者做成 `tools/indexes.json`，方便店主在控制台逐条创建。

---

## 四、覆盖率摘要（c8，Node 22，126/126 通过）

运行方式：在仓库根目录执行 `npx c8 --temp-directory /workspace/work/audit/c8/tmp --reports-dir /workspace/work/audit/c8/report --all --include cloudfunctions/** --include miniprogram/utils/** node --test tools/test/*.test.js`。仓库没有任何改动（`git status` 干净）。lcov 和 json-summary 都在 `/workspace/work/audit/c8/report/`。

| 模块 | 行 | 分支 | 函数 |
|---|---|---|---|
| 合计 | 88.19 | **75.72** | 79.36 |
| lib/finance.js | 96.2 | 75.0 | 98.0 |
| lib/fulfillment.js | 91.1 | **70.5** | 96.4 |
| lib/orders.js | 95.0 | 75.7 | 93.3 |
| lib/changes.js | 100 | 73.3 | 100 |
| lib/admin.js | 91.7 | 81.0 | 86.5 |
| lib/catalog.js | 93.0 | 78.1 | 82.1 |
| lib/pay.js | 86.7 | **55.6** | 90.9 |
| lib/notify.js | 100 | 66.0 | 100 |
| integrations/dada.js | 60.7 | 60.9 | 62.5 |
| integrations/kuaidi100.js | 75.4 | 64.7 | 75.0 |
| integrations/http.js | **27.6** | – | **0** |
| payNotify/index.js | **0** | 0 | 0 |
| miniprogram/utils/*（6 个文件） | **0** | 0 | 0 |

**主要测试缺口**（按风险排序）：
1. **真实微信支付分支**：`pay.query/close/queryRefund` 的失败和边界字段（`pay.js:36-38,48-57`），`cancelOrder` 和 `expireJob` 里非 mock 的查单、关单路径（`orders.js:261-265,301-305`），`switchPayment` 的改单分支（`finance.js:237-240`），晚到的充值和改单补款（`finance.js:162-165,182-185`）。
2. **集成层**：`http.js` 完全没测（超时、超过 1MB 截断、非 2xx 状态、非 JSON 响应）；达达 `quote/create/cancel`；快递 100 `cancel/subscribe`；`cancellationFeeOf`；快递回调里的 `printStatus` 失败和 `exception` 推送（`fulfillment.js:583-591`）；worker 中跑腿状态的轮询分支（`fulfillment.js:599-607`）。
3. **定时任务和规模相关**：自动确认收货（`orders.js:309-312`）；`changes.maintenance` 的超时撤销分支（`changes.js:161-164`）；C20 的饿死场景；C19 的时间预算；超过 100 条时的分页（`getAll` 翻页、C16）。
4. **payNotify 入口**（0%）：缺订单号、`api` 返回 `ok:false`、callFunction 抛异常这三种情况都应该返回 `errcode:1`。
5. **前端纯函数**（0%）：`util.money/countdown/statusText/decorateOrder/parseScene`、`cart.change/sync/summary`。它们不依赖 wx 对象（cart 需要给 `wx.getStorageSync` 一个替身），编写成本很低，而且可以顺带固定住 C11 里 `shipmentStatus` 的显示 bug。
6. **从未被调用的动作**：`myOrders`、`tableInfo/tables/deleteTable/deleteCategory/adminGroups`、`renameStaff`、`completeOrder`（express）、`tableQrcode/verificationQrcode`、`confirmTopup`。
7. **notify**：`shipped` 文案和 `type` 映射（C15）。

建议的门槛：CI 里分支覆盖率不能低于 75%（防止下降），以后逐步提高到 85%。因为代码一行写多条语句（C33），行覆盖率不能作为质量指标。

---

## 五、Node 16（Nodejs16.13）兼容性结论

**结论：云函数代码兼容 Nodejs16.13，可以放心部署。**
- **语法检查**：用真实的 Node **v16.13.0**（`npx node@16.13.0`）对 `cloudfunctions/**/*.js` 逐个执行 `node --check`，全部通过。
- **运行验证**：Node 16.13 没有 `node:test`，我写了一个约 20 行的垫片（`/workspace/work/audit/node16/run.js`，支持 test/beforeEach/afterEach），在 16.13.0 上跑完整测试，**126/126 通过**。
- **用到的较新特性**：都在 16.13 的支持范围内。
  - `||=`（`fulfillment.js:100,131`，Node 15+）
  - `?.` 和 `??`（`fulfillment.js` 6 处，Node 14+）
  - `crypto.randomInt`（14.10+）、`crypto.timingSafeEqual`、`Object.fromEntries`、全局 `URL/URLSearchParams`、`String.prototype.normalize`
- **未发现 16.13 不支持的 API**：`structuredClone`（17+）、`Array.prototype.findLast`（18+）、全局 `fetch`（18+）、`AbortSignal.timeout`（17.3+）、`toSorted/toReversed/with`（20+）、`Array.fromAsync`、`Object.groupBy`、`Promise.withResolvers` 都没有出现。也没有 `?.=`，这本来就不是合法语法。`Array.prototype.at` 和 `Object.hasOwn` 在 16.6 和 16.9 之后已经可用，代码里也没有用到。
- **风险**：测试本身依赖 `node:test`（18+），线上的运行时版本从来没有被 CI 覆盖。处理方法见 C38 的矩阵，以及 C37 用 lint 规则限制语法版本。
- **小程序端**（不在 Node 16 的范围内，顺带说明）：`admin/fulfillment.js:56` 用了 `||=`，另外有 6 处 `?.`。`project.config.json` 开启了 `es6:true, enhance:true`，增强编译通常会把它们转译掉，但**我没有在开发者工具或真机上验证**。为保险起见，可以把 `||=` 改成 `x = x || y`，或者在 CI 里用 eslint 的 `ecmaVersion: 2019` 拦截。

---

## 六、代码质量评分：**66 / 100**

| 维度 | 分数 | 理由 |
|---|---|---|
| 业务正确性的设计 | 17/20 | 幂等键（`operationId`、requestId 签名）、事务边界、租约、“未知结果先查单”的思路很扎实，CLAUDE.md 里的业务不变式在代码中都有对应实现。扣分：C12（异常被当作“不存在”）、C20、C22、C15、C11（显示 bug）。 |
| 测试 | 15/20 | 126 个业务级测试，内存 SDK 做得好，在 16.13 上也全部通过。扣分：分支覆盖率 75%，真实支付、集成 HTTP、payNotify、前端 utils 都没有测，线上运行时版本没有进 CI。 |
| 可读性和可维护性 | 10/25 | 两个核心文件分别有 742 行和 617 行，一行多条语句，最长 852 列。归一化逻辑和锁判断有多份且语义不一致，环形依赖靠懒加载绕开，参数顺序混乱，死代码和兼容残留较多。 |
| 性能和可扩展性 | 11/20 | 小店当前数据量下没有问题，但存在多处全量扫描（dashboard、stats、发货页、资金页、对账），定时任务没有时间预算，worker 可能被饿死，每秒整体 setData，图片和字体体积偏大，冷启动时要建 21 个集合。 |
| 工程化 | 4/10 | 没有 lint、格式化和 CI，依赖没有锁版本，部署脚本过时。好的地方：有前端静态检查脚本，测试容易运行，文档完整。 |

**一句话总结**：业务规则和资金状态机是认真设计过的，测试也打下了不错的基础；扣分主要来自“压缩式”的代码风格、重复和兼容残留、以及随数据量线性增长的查询，这些都不需要改业务语义就能逐步还清。建议顺序：先修 P1 → 引入 Prettier、ESLint 和 CI → 抽取 `order-shape`、`auth`、`txGet` → 拆分 finance 和 fulfillment → 补测试缺口。

---

## 附：本次产物
- 报告：`/workspace/work/audit/code.md`（本文件）
- 覆盖率：`/workspace/work/audit/c8/report/`（lcov.info、coverage-summary.json）
- Node 16 测试垫片：`/workspace/work/audit/node16/run.js`（运行方式：`<node16> /workspace/work/audit/node16/run.js tools/test/*.test.js`，在仓库根目录执行）
- 仓库未做任何修改（`git status` 干净）。
