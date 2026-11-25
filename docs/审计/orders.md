# 订单 / 履约范围审计报告（只读）

- 仓库：`/workspace/projects/2c1c2c04-3d62-4dd3-959e-15b14a67edea/shiyi-bakery`（HEAD `56a2c7e`，审计期间未改动任何仓库文件，`git status` 干净）
- 范围：`cloudfunctions/api/lib/{orders,changes,catalog,rules,fulfillment,admin,label-printing}.js`、`lib/integrations/*`、`cloudfunctions/fulfillmentWorker`、`api/index.js` 定时任务（超时取消、自动补货、改单撤销）。`finance.js` 只读了与本范围直接相交的函数（付款入账、退款返库），用来判断调用链。
- 基线：`node --test tools/test/*.test.js` 126/126 通过。
- 复现脚本：`/workspace/work/audit-orders/`（`harness.js` 公共部分＋`r1..r11`，一键运行 `./run_all.sh`）。脚本用的是仓库自带的 `tools/test/mock-sdk.js`。正式收款场景是把 `shop.MCH_ID` 设成非空，并替换 mock 的 `cloudPay` 返回值来模拟的，不会产生真实支付或物流请求。
- 严重度：P0 阻断上线 / P1 严重 / P2 一般 / P3 建议。“已复现”表示有脚本证实；其余是读代码得出、可信度较高的问题。

---

## P1

### O1 · P1 · 后台保存商品时用表单里的旧库存覆盖实时库存，导致超卖（已复现）
- 位置：`lib/catalog.js:171,177-181`（`saveProduct` 先 `getDoc`，再整体 `update({ skus })`，没有用事务）；前端 `miniprogram/admin/product-edit/product-edit.js:128` 每次都把全部 SKU 的 `stock` 发回去，`admin/products/products.js:48` 的快速改库存同理。
- 问题：库存和商品资料放在同一个 `skus` 数组里。店主只是改了文案或价格，也会把页面打开时读到的库存写回。打开页面到保存之间顾客买走的数量，会被原样加回去。CLAUDE.md 要求“下单事务扣库存”，这个后台入口把事务扣减抵消掉了。
- 复现：`r1_saveproduct_lost_update.js`。库存 5，店主打开编辑页后顾客买走 5 个（库存 0），店主改文案保存，库存回到 5，又能再卖 5 个，共卖出 10 个。
- 修复：
  1. 在 `saveProduct` 里改成在事务内 `tx.doc(id).get()` 读当前 `skus`，按 SKU id 合并：价格、名称、dailyStock 用表单值，`stock` 默认保留数据库当前值。
  2. 改库存做成单独动作 `setStock({ id, skuId, stock, expectedStock })`，在事务里比对 `expectedStock` 与当前值，不一致就提示“库存已变化，请刷新”。也可以改成增减量（`delta`）语义。
  3. 前端编辑页只有库存输入框被修改过时才带 `stock`。

### O2 · P1 · 正式收款下“已发起微信支付但下单失败”的订单永远不能取消，库存一直被占，还会拖住其他超时单（已复现）
- 位置：`lib/finance.js:272-280`（`payRecord` 先在事务里写 `method:'wechat', initiatedAt`，再调 `unifiedPayment`，失败也不回滚）；`lib/pay.js:25-27`（`query` 遇到 `result_code=FAIL`，包括 `ORDERNOTEXIST`，一律抛错）；`lib/orders.js:261-264`（顾客取消）、`296-307`（`expireJob`，`limit(100)` 没有排序、没有游标，异常被吞掉）。改单补款同根：`lib/changes.js:138-142`、`159-162`。
- 问题：统一下单失败时（配置错误、平台繁忙、网络中断），微信侧没有这笔单。之后查单返回 ORDERNOTEXIST，`pay.query` 抛错。结果是：
  - `cancelOrder` 永远报“微信查单尚未成功”，顾客自己取消不了。
  - `expireJob` 每轮都在 catch 里跳过这笔，订单一直是 unpaid，库存和团购 sold 一直被占。
  - 这样的单攒到 100 笔后，`where({status:'unpaid', expireAt<now}).limit(100)` 每次取回的都是同样 100 笔，后来正常超时的单也不会再被取消，全店库存会被逐步锁死。
  - 改单补款同样卡住：改单一直是 `awaiting_payment`，订单的 `financialLock` 永远不释放，所有履约入口都被拦，暂占的库存也不返还（`r11`）。
- 复现：`r3_expire_zombie.js`：100 笔发起失败的单在 3 轮 expireJob 后全部仍是 unpaid，顾客取消报错，第 101 笔正常超时单也没被取消。`r11_change_zombie_lock.js`：改单永远 awaiting_payment，financialLock=true。
- 修复：
  1. `pay.query` 遇到 `err_code=ORDERNOTEXIST` 返回 `{ paid:false, state:'NOTEXIST' }`，不要抛错。`close` 遇到 ORDERNOTEXIST 视为已关闭；遇到 `ORDERPAID` 改为查单入账。
  2. `unifiedPayment` 明确失败时，在事务里把 `initiatedAt` 清掉，或记下 `initiateFailedAt`。
  3. `expireJob` 加 `orderBy('expireAt','asc')`，每笔失败后写 `expireCheckAt=now+5min` 并在查询条件里排除，避免同一批单阻塞队列。超过一定次数的转成“待核对”告警。
  4. `changes.maintenance` 同样处理，并给“补款单已过期 + 平台无单”提供撤销路径。

### O3 · P1 · 临近到期时 payOrder 不查单就取消订单，晚到的付款把已取消、已返库的单变成 paid，并且可以正常制作/履约（已复现）
- 位置：`lib/finance.js:286`（`o.expireAt <= now()+10000` 时直接 `cancelUnpaid`，不查单也不关单）；`lib/finance.js:146-153`（`markPaymentPaid` 不检查 `p.status==='cancelled'`）；`lib/finance.js:124,128`（`paidOrderIn` 接受 `cancelled` 订单并标 `paidAfterCancel`）；`lib/fulfillment.js:30-34`（`assertPaid` 不拦 `paidAfterCancel`）；`lib/admin.js:149-152` 同样不拦。
- 问题：微信付款单的 `timeExpire` 就是订单的 `expireAt`，所以到期前 10 秒内顾客仍然可能已经付了款。此时顾客再点一次“去支付”（或另一台设备上点），订单会被取消并返库。随后支付回调到达，订单变回 `paid`，库存却没有重新占用。被释放的那份可能已经卖给别人，而这张单仍能开始制作、核销、发货，同一个面包会卖给两个人。CLAUDE.md 要求“不要在事务外先检查再单独更新”，并要求退款和返库幂等；这条路径同时违反了库存一致性。
- 复现：`r4_payorder_cancel_then_paid.js`：库存 1，A 已付款但回调未到，到期前 5 秒再次 payOrder，订单被取消、库存变回 1；B 买走；A 的回调到达后 status=paid、paidAfterCancel=true、库存 0；`startPreparation` 成功。
- 修复：
  1. `payOrder` 的临期分支改成和 `cancelOrder` 一样：先 `pay.query`，已付款就入账；未付款先 `pay.close` 再 `cancelUnpaid`。最简单的做法是临期直接报“订单已超时”，把取消交给 expireJob。
  2. 收到已取消付款单的成功回调时（`p.status==='cancelled'`，或订单 `stockReturned`），在事务里尝试重新占库存。占不到就走 `refundLatePayment` 自动原路退款，并把订单标成待退款，不要直接置为可履约的 `paid`。
  3. `assertPaid`、`assertNoFinancialLock`、`verificationCheck` 都拒绝 `paidAfterCancel` 订单，提示“晚到付款，请退款或人工补库存后处理”。

### O4 · P1 · 履约 worker 会被 100 个快递在途包裹永久堵住，新运单不取号（已复现）
- 位置：`lib/fulfillment.js:595-608`。查询状态包含 `in_transit` 和 `courier_waiting`，`orderBy('updatedAt','asc')`，上限 100；快递件处于 `in_transit` 时循环里什么都不做，也不刷新 `updatedAt`。另外 `processed>=2` 就退出。
- 问题：快递件交寄后要等快递100的轨迹回调才会变成 completed。当前 HTTP 回调入口还没开通（见 CLAUDE.md），`trackingEnabled` 关闭时也不会订阅，所以已交寄的快递件会一直停在 `in_transit`。这样的件超过 100 个后，worker 每分钟取到的永远是这 100 个最旧的件，`processed=0`，新排队的运单（queued/reconcile/waybill_created）再也不会自动取号或续跑。没有堵住时也只有每分钟 2 单的吞吐，一个 100 包裹的团至少要 50 分钟。店员在发货页手动“处理批次”（`runShipmentBatch` 直接遍历批次）还能推进，所以算 P1 不算 P0，但定时续跑形同虚设。
- 复现：`r5_worker_starvation.js`：100 个旧的快递 in_transit 件加 1 个新 queued 件，5 轮 maintenance 都是 processed=0，取号 0 次。
- 修复：
  1. 拆成两个查询：一个只取需要推进的状态（`queued/processing/reconcile/waybill_created`），按 `nextCheckAt/updatedAt` 排序；另一个单独轮询跑腿的 `courier_waiting/in_transit`（`fulfillment:'courier'`）。快递 `in_transit` 不进 worker 查询。
  2. 按耗时预算（例如 45 秒）处理，不要固定 2 单。
  3. 快递在途件另做“超过 N 天未签收提醒”或主动查询，并加 `fulfillment`、`state`、`updatedAt` 组合索引。

---

## P2

### O5 · P2 · 每日补货把库存直接设成“每日数量”，补货前被占用的库存之后再返还会叠加，超过当天实际出炉数（已复现）
- 位置：`lib/catalog.js:128`（`stock = dailyStock` 直接覆盖）、`146-158`；返库路径 `lib/orders.js:225-231`（超时或取消）、`lib/finance.js:470-472`（未制作退款自动返库）、`lib/changes.js:105`。
- 问题：补货不区分“昨天的库存”和“今天的库存”。补货前已被未付款单占用的数量，以及补货后才退款的昨日订单，返库时都会加到今天的新库存上。另外，补货前下的预订单（例如今天自取的单）不会从今天的出炉数里扣掉。
- 复现：`r2_restock_inflation.js`：每日 10 个，06:55 未付款单占 3 个，07:01 补货后库存 10，07:11 超时取消后库存 13，可以多卖 3 个。
- 修复：补货改成“今日可售 = dailyStock − 补货时仍占用的数量（未付款单和今日待履约单）”。或者给 SKU 增加 `stockDate`，返库时只返当天批次（`order.stockDate === sku.stockDate`），跨日的返库只记录，不加回库存。至少要在事务里把补货改成 `stock = dailyStock - 当前未付款占用`。

### O6 · P2 · 后台“完成订单”可以绕过运单状态机，把已取号、未交寄的配送单直接标成 completed（已复现）
- 位置：`lib/admin.js:344-353`（非到店单只检查 `paid/shipped` 和资金锁）。
- 问题：不检查 `shipmentId`、`fulfillmentLocked`、`shippedAt` 和 `paidAfterCancel`。订单被完成后：worker 处理运单时 `assertPaid` 失败，运单进入 failed/reconcile；面单可能已经取号并打印，物流和资金状态从此对不上。
- 复现：`r6_complete_with_shipment.js`：订单 status=completed，运单仍是 queued。
- 修复：配送单只允许在 `status==='shipped'`（已交寄）或无运单且已手工发货后完成。有 `shipmentId` 且运单不在 `in_transit/completed` 时拒绝。完成动作应由运单状态驱动（`updateTransport`），后台入口只作兜底，并要求填写原因。

### O7 · P2 · 自动确认收货在事务外“先查后改”，会把已退款或资金锁中的单覆盖成 completed（已复现）
- 位置：`lib/orders.js:309-312`。
- 问题：先读出 shipped 列表，再逐个无条件 `update({status:'completed'})`，只用读取时的快照检查 `pendingChangeId/pendingRefundId`，没有检查 `financialLock`（合并邮费退款批次）。违反 CLAUDE.md“不要在事务外先检查再单独更新”。
- 复现：`r7_autocomplete_overwrite.js`：读取后同一单完成整单退款（refunded），随后被改成 completed；另一张 `financialLock=true` 的单也被自动完成。
- 修复：每笔单在 `txn` 里重新读取，只在 `status==='shipped'` 且没有任何锁时更新。

### O8 · P2 · 发货页订单列表按付款时间倒序最多取 2000 条且包含已完成单，旧的待发货单会从列表和合包分组里消失（已复现）
- 位置：`lib/fulfillment.js:254`（还有 256、258），合包在 261 行只基于这个列表计算。
- 问题：已完成订单会持续累积。团购通常付款早、发货晚（有 `shipAt`），累计 2000 笔后，较早付款的 paid 单不再出现在发货页和合包分组里，可能漏发货。而且每次打开发货页要顺序翻 20 页订单加 5 页运单，较慢，接近云函数时限。
- 复现：`r8_fulfillment_orders_truncation.js`：2000 笔较新的 completed 单，加 1 笔 30 天前的 paid 待发货单，后者不在 orders 列表里，也不在 groups 里。
- 修复：把“待处理”（`status:'paid'`、`shipmentId` 为空）和“历史”拆成两个查询；待处理按 `paidAt asc` 分页，或按团、按批次过滤；历史只按需分页。合包分组只基于待处理查询。

### O9 · P2 · 结算没有 quoteToken，报价和实扣金额可能不一致，余额支付会静默按新金额扣款（已复现）
- 位置：`lib/orders.js:112-155`（`checkoutQuote` 不返回 token）、`181-224`（`createOrder` 不校验）；前端 `pages/checkout/checkout.js:88-90` 下单后立即 `payOrder`。
- 问题：CLAUDE.md 写明“`checkoutQuote` 返回……`quoteToken`。提交重算，过期或失败不得付款”，代码没有实现。报价之后如果改价、改满减或配送阶梯、修改团价，`createOrder` 会按新规则得出不同的总额，前端随即付款。微信支付时顾客能在支付弹窗看到金额，余额支付则直接扣款，前端的余额是否足够也是按旧报价判断的。
- 复现：`r9_quote_token_missing.js`：报价 2400，随后改价，createOrder 加 payOrder 实付 3600，`quoteToken` 为 undefined。
- 修复：`checkoutQuote` 对 `{selection, requested, address, items 单价, 费用, total, settings 版本}` 签名，返回 `quoteToken` 和 `quoteExpireAt`。`createOrder` 必须携带 token 并重算比对，不一致返回“价格已变化，请确认”，不建单、不付款。`createOrderChange` 也应强制要求 token（见 O14）。

### O10 · P2 · 达达明确拒单后永久停在 reconcile，“重试”不会重新询价发单，订单被锁（已复现）
- 位置：`lib/fulfillment.js:379-388`（create 前已写 `submittedAt`，catch 里只要有 `submittedAt` 就进 reconcile）、`367-371`（查单返回 2005 时永远 reconcile）、`401-402`。
- 问题：`dada.call` 已经区分了 `uncertain`（只有 code 500 或网络错误）。但 `processShipment` 不区分，明确的业务失败（询价单失效、余额不足、地址不支持等）也进入 reconcile。之后查单“不存在”就一直 reconcile，订单 `fulfillmentLocked` 一直为 true，只能店主人工确认取消后重新建批次。
- 复现：`r10_dada_definitive_fail.js`：create 抛出非 uncertain 错误后，5 轮 maintenance 加一次 retryShipmentBatch，运单仍是 reconcile，只发单 1 次，订单保持锁定。
- 修复：catch 里在 `!e.uncertain && phase==='courier_submit'` 时进入 `failed`，同时清除 `submittedAt` 和 `quoteId`，允许重新询价，`origin_id` 继续用原 businessId。对 `uncertain` 的情况：查单持续 2005 超过一定时间（例如 10 分钟）后，转为允许“重新询价发单”的人工确认状态。

### O11 · P2 · 定时任务全部串行塞在一个 60 秒预算里，超时取消的网络调用会挤掉补货、退款核对和改单撤销（未复现，读代码判断）
- 位置：`api/index.js:129-139`；`lib/orders.js:296-307`（最多 100 笔，每笔依次 getDoc、`pay.query`、`pay.close`、事务）。
- 问题：正式收款后，100 笔超时单大约是 300 次以上的微信和数据库调用，很容易用完 60 秒。函数被中止后，`autoRestock`、`finance.maintenance`、`changes.maintenance` 这一轮都不会执行；改单撤销会延后，退款核对也会延后。另外 `lazyMaintenance`（`index.js:117-126`）在触发器不健康时，会在店员的管理请求里同步跑完整维护，拖慢甚至拖垮管理操作，而且“检查后写入”不是原子的，并发管理请求会重复执行。
- 修复：每个子任务都按时间预算（`deadline = start + 50s`）提前退出；expireJob 每轮限 20 到 30 笔，并按 `expireAt` 排序。把 changes 撤销放在 expireJob 前面，或拆成独立触发器。lazyMaintenance 改成异步 `callFunction`，或只做轻量任务，并用事务抢占 `counters/maintenance`。

---

## P3（建议）

- **O12 · `confirmReceive` 没检查 `financialLock`**：`lib/orders.js:271` 只查 `pendingChangeId/pendingRefundId`，合并邮费退款批次期间顾客可以确认收货。建议统一使用 `hasFinancialLock`。
- **O13 · 资金锁期间交寄，订单状态停在 paid**：`lib/fulfillment.js:514`。此时只写了 `shippedAt`，锁释放后没有任何流程把状态补成 shipped，顾客无法确认收货，也不会自动完成。建议在 `finishRefund`、`commitChange` 解锁时，按 `shippedAt` 和运单状态补齐订单状态。
- **O14 · 改单 quoteToken 可省略**：`lib/changes.js:69` 是 `if (params.quoteToken && ...)`。不带 token 时，不做预览一致性校验就能直接改单，前端虽然会带，但接口契约不严。建议改为必填。
- **O15 · 手工出餐/取走可以绕过核销码**：`lib/admin.js:305-317`。`serveOrder` 不需要顾客的核销码，也不校验领取窗口；写入的 `verifications` 文档以 code 为 id，而 `verifyOrder` 以订单 id 为 id（`fulfillment.js:211`），同一单可能留下两条核销记录。建议手工入口记录原因，并使用统一的文档 id。
- **O16 · 自取时间校验粗糙**：`lib/orders.js:192-195` 只和“当前时刻减 10 分钟”比较。没考虑跨午夜（23:55 选 00:10 会被拒），没校验营业时段，也没限定日期。建议存完整时间戳，并按北京时间营业时段校验。
- **O17 · 报价每次都开事务**：`lib/orders.js:115`。`checkoutQuote` 只读数据，却用 `txn` 读取，结算页频繁刷新报价会和下单事务争用热点商品文档。建议直接 `getDoc` 读取。
- **O18 · 无排序分页**：`lib/common.js:63-72` 的 `getAll` 用 skip 翻页，调用方多数没有 `orderBy`（`catalog.js:26-27,116,123`，`admin.js:24`）。数据超过 100 条后，云数据库不保证顺序稳定，可能出现重复或漏项。建议统一加 `orderBy('_id')`。`adminGroups` 固定 `limit(50)`（`catalog.js:232`），团多了以后旧团不可见，建议分页。
- **O19 · 改团被已归档的商品或规格卡住**：`lib/catalog.js:255,263`。团内商品或规格归档后，整个团无法再保存（已售品又不允许移除），连改截团时间、改说明都不行。建议对已在团内的旧条目跳过“未归档”校验，只校验新增条目。
- **O20 · 跑腿合包只比对地址文本**：`lib/fulfillment.js:56`。同一文本地址但地图坐标不同也会合包，运单使用第一单的坐标。建议跑腿合包同时比对 `lat/lng`（取整到约 10 米）。

---

## 核对后确认没有问题的点（避免重复排查）
- 下单、取消、改单、退款返库的库存操作都在事务里，用 `doc` 读写；团购 sold 在 `adjustStock` 中按团文档重新读取后校验扣减。改团时 sold 在事务内取最新值，库存不低于 sold，已售品不可移除。没有发现事务内 `where` 或事务内 `add`。
- 改单差价 = 新账单 total −（`paidAmount` − `refundAmount`）。原单价沿用旧值，新增品用当前价或团价，满减按 `o.pricingPolicy` 重算。与“净实收 = paidAmount − refundAmount”的规则一致。`assertEditable` 覆盖了已制作、核销、取号和三类锁。
- 运单、补款、退款的幂等 id 都由请求号或业务号派生。快递100 原 businessId 重试，48 小时后转人工，复打用 printOld；达达查单 2005 才视为不存在，回调必须认证查单；合包键先按 openid 分组，且排除已绑定运单或已交寄的单。
- 营业时段在北京时间下的跨午夜时段判断正确；`cnDate/cnDayStart` 正确；自动补货用事务内计数器保证每天只补一次。
- 标签打印：队列放在 counters 固定文档、全部用 doc 事务、出纸结果不确定时不自动重派、快照指纹变化时取消任务，均符合 CLAUDE.md。

## 本范围商业可交付评分：62 / 100
理由：
- 架构和规则意识都在线：独立付款单、退款预留、改单暂占库存、运单租约和未知结果核对、标签打印的不确定态，大部分满足 CLAUDE.md，测试覆盖了主路径。没有发现会直接造成资金多付或少付的 P0。
- 但有 4 个已复现的 P1 落在核心交易链路上：
  - 后台编辑商品会覆盖库存（日常操作就会超卖）。
  - 发起支付失败的单永不取消，并会阻塞超时队列。
  - 临期 payOrder 绕过查单，晚到付款的单可以继续履约。
  - 履约 worker 会被在途快递件堵死，而回调入口未开通时这几乎必然发生。
- P2 中的每日补货叠加、quoteToken 缺失、后台完成订单绕过运单、自动收货覆盖退款状态、2000 条截断，也都会在正式营业的头几周内暴露。
- 结论：在当前模拟收款、小单量下可以试营业；切到真实商户号或开放团购快递之前，必须修完 O1–O4，并建议同时修 O5、O6、O7、O9。修完后预计可以到 80 分以上。

## 产出文件
- 报告：`/workspace/work/audit/orders.md`
- 复现脚本：`/workspace/work/audit-orders/harness.js`、`r1_saveproduct_lost_update.js`、`r2_restock_inflation.js`、`r3_expire_zombie.js`、`r4_payorder_cancel_then_paid.js`、`r5_worker_starvation.js`、`r6_complete_with_shipment.js`、`r7_autocomplete_overwrite.js`、`r8_fulfillment_orders_truncation.js`、`r9_quote_token_missing.js`、`r10_dada_definitive_fail.js`、`r11_change_zombie_lock.js`、`run_all.sh`
