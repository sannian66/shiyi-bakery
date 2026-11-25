# 十一的面包 · 资金与安全审计（只读）

- 审计对象：`/workspace/projects/2c1c2c04-3d62-4dd3-959e-15b14a67edea/shiyi-bakery`（main @ 56a2c7e，工作区干净，未修改任何仓库文件）
- 范围：`cloudfunctions/api/index.js`（分发/权限）、`lib/pay.js`、`lib/finance.js`、`lib/pricing.js`、`lib/common.js`、`lib/notify.js`，`payNotify` / `logisticsNotify` / `printBridge` / `fulfillmentWorker` 入口，`shop.config.js`，以及与资金相关的 `lib/orders.js`、`lib/changes.js`、`lib/admin.js` 片段。
- 基线测试：`node --test tools/test/*.test.js` → 126/126 通过（Node v22.23.5）。
- 复现脚本：`/workspace/work/audit-money/`（`harness.js` 复用仓库 `tools/test/mock-sdk.js`；每个脚本可直接 `node xxx.js` 运行）。
- 严重度：P0 阻断上线 / P1 严重 / P2 一般 / P3 建议。

---

## M1 · P1 · 微信统一下单失败后订单/改单永久卡死（库存永久占用、改单锁永久不释放）【已复现】

**位置**
- `cloudfunctions/api/lib/finance.js:272-280`（`payRecord` 先在事务里写 `method:'wechat', initiatedAt`，再调用 `pay.unifiedPayment`）
- `cloudfunctions/api/lib/pay.js:253, 256-265`（`timeExpire: wxTime(p.expireAt)`，即订单创建后 15 分钟的固定时刻）
- `cloudfunctions/api/lib/pay.js:270-285`（`query`/`close` 遇 `result_code=FAIL` 一律 `bad()` 抛错）
- `cloudfunctions/api/lib/orders.js:261-265`（顾客取消）、`orders.js:301-307`（`expireJob`，`catch` 后"保留库存等待下次查单"）
- `cloudfunctions/api/lib/changes.js:138-142`（撤销改单）、`finance.js:219-223`（切换余额）

**问题**
1. 微信 v2 统一下单对 `time_expire` 有下限：JSAPI 距当前至少 5 分钟，不满足时返回 `return_code=FAIL, return_msg="time_expire时间过短，刷卡至少1分钟，其他5分钟"`（多个公开报错实例可查，如 https://yangjunwei.com/2187.html 、https://developers.weixin.qq.com/community/develop/doc/0002ea683ac8707a547b5034c56400 ）。本项目 `UNPAID_TIMEOUT_MIN=15`，而 `timeExpire` 固定等于订单 `expireAt`，**顾客下单 10 分钟后才点"付款"或"补款"时，统一下单必然失败**。网络超时等其他原因同样会导致失败。
2. 失败前 `initiatedAt` 已落库，但微信侧没有这个商户单号。之后 `pay.query` 拿到 `ORDERNOTEXIST`（result_code=FAIL）就抛错；关单遇 `ORDERNOTEXIST`/`ORDERCLOSED` 也会抛错。
3. 结果如下：
   - 普通订单：`expireJob` 每轮都抛错后被吞掉（`cancelled:0`），顾客自己取消也失败，**库存被永久占用**。
   - 改单补款：`changes.maintenance` 和店员手动撤销都失败，订单 `pendingChangeId/financialLock` 永久为真，**订单既不能履约，也不能退款**。
   - 已关过单的订单，如果第一次 `cancelUnpaid` 事务失败，第二轮 `close` 会因 `ORDERCLOSED` 抛错，同样卡死。
4. 可被顾客利用：一次下单最多 50 个规格 × 99 份，等 10 分钟再点付款，就能永久锁住整店库存，成本为零。

**复现**
- `node /workspace/work/audit-money/m_ordernotexist_stuck.js`：统一下单失败后，顾客取消返回"微信查单尚未成功"，`expireJob` 三轮都是 `cancelled:0`，10 份库存一直被占用。
- `node /workspace/work/audit-money/m_change_lock_stuck.js`：补款时统一下单返回 time_expire 过短后，`changes.maintenance` 结果为 `changesCancelled:0`，店员撤销失败，订单 `financialLock=true`，退款也被拒。
- 说明：mock SDK 的 query/close 不会返回 FAIL，脚本按微信 v2 文档行为注入了 `ORDERNOTEXIST`。正式上线前需要用真实商户号确认 `cloudPay.queryOrder` 的错误码字段名。

**修复**
- `pay.query`：`err_code/errCode === 'ORDERNOTEXIST'` 时返回 `{ paid:false, state:'NOTEXIST' }`，不要抛错。`pay.close`：`ORDERCLOSED`、`ORDERNOTEXIST` 都视为关单成功；`ORDERPAID` 则返回"已付款"，由调用方走 `verifyPayment`。
- `payRecord`：只在 `unifiedPayment` 成功后写 `initiatedAt`。也可以先写 `initiatingAt`，失败时在 catch 里清掉；实际已在途的情况由查单兜底。
- `unifiedPayment`：`timeExpire = max(p.expireAt, now()+6min)`。超出原 `expireAt` 的部分同步延长 `payments.expireAt` 和订单/改单的 `expireAt`，在写 `initiatedAt` 的同一事务里完成。另一种做法：剩余时间不足 6 分钟时直接提示"订单即将超时，请重新下单"，不发起支付。
- `expireJob`、`cancelOrder`、`cancelOrderChange`：判断条件统一为 `p.method==='wechat' && p.initiatedAt`，和 `switchPayment` 保持一致。查单结果为 `NOTEXIST` 时直接走 `cancelUnpaid`。
- 补一条测试：mock `queryOrder` 返回 ORDERNOTEXIST，`closeOrder` 返回 ORDERCLOSED，断言订单和改单都能被取消，库存和锁都能释放。

---

## M2 · P1 · 模拟支付与正式环境没有代码级隔离，当前部署即为模拟模式（上线前必须处理）

**位置**：`cloudfunctions/api/shop.config.js:296-300`（`MCH_ID:''`、`MOCK_PAY:true`）、`lib/pay.js:251`、`lib/finance.js:279`（模拟模式下点一下即 `markPaymentPaid(...,'MOCK')`）

**问题**
- 判断是否模拟只看配置文件。CLAUDE.md 记录 api 已按此配置部署到正式环境 `shiyi`。一旦发布体验版或正式版，任何顾客都能"0 元下单"，订单状态为 `paid`，在模拟模式下也能被核销/出餐。`assertNoFinancialLock` 只在正式模式下拦截模拟单。
- 反向切换会丢钱【已复现】：正式收款期间，只要店主把配置改回模拟（清空商户号或 `MOCK_PAY:true`）重新部署，就会出现：
  - `verifyPayment` 在 `finance.js:211` 直接返回 `{ok:false}`，真实付款回调被忽略；
  - `expireJob` 在 `orders.js:301` 的模拟模式下不查单直接取消订单，真实付款不会自动退款；
  - 切回正式后，回调重试会把已取消的订单改成 `paidAfterCancel`，库存早已退回（见 M3）。
- 复现：`node /workspace/work/audit-money/m_mode_switch.js`

**修复**
- 在 `shop.config.js` 增加 `MOCK_ENVS: ['<测试环境ID>']`。`pay.isMock()` 改为 `!MCH_ID && MOCK_PAY && MOCK_ENVS.includes(cloud.getWXContext().ENV)`，其他环境一律按 `unavailable` 拒单。
- `verifyPayment`：先看 `p.environment`，`environment==='live'` 时无论当前模式都必须查单，不能因为 `isMock()` 直接返回。
- `expireJob`、`cancelOrder`：按付款记录的 `environment==='live'` 决定是否查单关单，不按当前全局模式。
- 小程序端在 `login.mockPay` 为真时全局显示"测试模式"横幅（目前仅部分页面标注），并在 `dashboard` 把模拟模式作为阻断提示。

---

## M3 · P2 · `payOrder` 在到期前 10 秒内直接取消订单，不查单不关单；晚到的付款会变成已付款订单，但库存已退回【已复现】

**位置**：`cloudfunctions/api/lib/finance.js:286`（`cancelUnpaid(o._id,'timeout')`）、`finance.js:122-134`（`paidOrderIn` 接受 `cancelled` 状态并置 `paidAfterCancel`）、`finance.js:146-153`（`markPaymentPaid` 不拒绝 `status:'cancelled'` 的付款记录）

**问题**
- `cancelOrder` 和 `expireJob` 都会先查单、再关单、再取消。`payOrder` 的超时分支却跳过了这两步。顾客拉起支付后，前端重复点击（或第二次进入付款）时，订单已不足 10 秒到期，订单就被取消、库存退回、团购 `joined/sold` 回滚。此时微信侧的单在 `timeExpire` 前仍然可以付款。
- 付款成功回调后，`paidOrderIn` 把已取消的订单改成 `paid`，**没有重新占用库存**，订单照常进入待出餐/待发货，造成超卖（团购限量同样受影响）。后台订单列表只有一行"⚠ 请核对库存"的小字提示（`miniprogram/admin/orders/orders.wxml:35`）。
- 复现：`node /workspace/work/audit-money/m_paid_after_cancel.js`。结果：closeOrder 调用 0 次；最终订单 `paid`、`paidAfterCancel=true`，库存仍是 30，5 份没有扣减。

**修复**
- `finance.js:286` 改成和 `cancelOrder` 一致：`p.method==='wechat' && p.initiatedAt` 时先 `pay.query`，已付款就走 `verifyPayment`，否则 `pay.close` 后再 `cancelUnpaid(o._id,'timeout', o.currentPaymentId||o.orderNo)`。
- `paidOrderIn` 对 `o.status==='cancelled'`：在同一事务里尝试 `adjustStock(tx,o,剩余行,'reserve')`，并恢复 `joined`、清除 `stockReturned`。库存不足（`bad`）时不要入账为订单付款，改为置 `automaticRefundRequired` 并写 late ledger，走 `refundLatePayment` 自动原路退。

---

## M4 · P2 · 改单把已退运费重新计入应收（重复收运费），并清零 `shippingRefundedAmount`【已复现】

**位置**：`cloudfunctions/api/lib/changes.js:38, 48-49`（`difference = nextBill.total - (paid - refundAmount)`，`nextBill.shippingFee` 按原策略全额重算）、`changes.js:111`（`shippingRefundedAmount: 0`）

**问题**：订单退过运费后（单独退跑腿费，或合包后 `refundMergedShipping` 退多收邮费），店员只要改一次单，哪怕只改备注，`difference` 就会包含已退的运费，顾客被要求再补这笔钱。补款生效后 `shippingRefundedAmount` 被清零，合包退邮费的效果被抵消。
- 复现：`node /workspace/work/audit-money/m_change_resets_shipping.js`。跑腿单实付 2900（含运费 500），退运费 500 后仅改备注，预览得到 `difference = 500`，应为 0。

**修复**：`previewIn` 中令 `waived = Math.min(o.shippingRefundedAmount||0, nextBill.shippingFee)`，把 `difference` 改为 `nextBill.total - waived - (paid - refundAmount)`。`commitChange` 写 `shippingRefundedAmount: waived`，不要写 0。合包订单（`shipmentId` 已绑定或有 `shippingRefundBatchId` 历史）建议禁止改运费。补测试：退运费后改备注，差价为 0。

---

## M5 · P2 · 结算没有实现 CLAUDE.md 要求的 `quoteToken`，顾客可能按未确认的价格付款

**位置**：`cloudfunctions/api/lib/orders.js:112-155`（`checkoutQuote` 不返回 token）、`orders.js:181-205`（`createOrder` 不校验报价）、`miniprogram/pages/checkout/checkout.js:88-89`（下单后立即 `payOrder`，不比对 `quote.total`）

**问题**：价格由服务端重算，**前端无法篡改金额**（已确认 `snapshotLines` 只读库内 `sku.price`/团价）。但规则写的是"提交重算，过期或失败不得付款"。商品价格、满减、运费阶梯在报价和提交之间变化时，订单会按新价格生成并直接拉起支付，顾客只能在微信收银台上看到不同的金额。仓库里只有改单实现了 quoteToken（`changes.js:50`，且 `changes.js:69` 未传 token 时会跳过校验）。

**修复**：`checkoutQuote` 返回 `quoteToken = HMAC(secret, {openid, selection, requested, addrHash, total, shippingFee, discountAmount, exp: now+5min})`，secret 存在 `settings/secret`。`createOrder` 必须带 token：校验签名和有效期后，与重算得到的 `total/shippingFee/discountAmount` 逐项比较，不一致时返回"价格已变化，请确认后再提交"。`createOrderChange` 改为必须带 `quoteToken`。

---

## M6 · P2 · 管理员邀请码写死在源码中作为兜底，且没有强制更换

**位置**：`cloudfunctions/api/shop.config.js:308`（`ADMIN_INVITE_CODE: 'YZC32FYR'`）、`lib/admin.js:41-44`（`settings/secret` 不存在时使用该值）、`admin.js:73,84`（没有店员时第一个输入正确邀请码的人成为店主）

**问题**：邀请码等于店员权限，可以退款、查看顾客电话地址。这个码已提交到 git 历史，也随云函数代码包部署，接触过仓库或部署包的人都知道。`dashboard.weakInviteCode` 只检查长度不少于 6，不检查是否仍是默认码。另外 `first` 在事务外 `count()`（`admin.js:73`），首次并发加入可能产生两个 `owner:true`（P3 级别）。远端 `github.com/sannian66/shiyi-bakery` 匿名访问返回 404，推测是私有仓库，因此定为 P2。

**修复**：删除配置兜底。首次部署由云函数生成随机码写入 `settings/secret`（`setInviteCode` 已有随机逻辑），在云控制台查看。或者保留配置值，但只在"尚无店员"时有效，店主加入后自动轮换。`dashboard` 增加"仍在使用部署默认邀请码"的阻断提示。`first` 的判断和店主标记放进事务，用 `counters/owner` 固定文档做互斥。上线前把当前码作废。

---

## M7 · P3 · 顾客接口泄露店主/店员 openid【已复现】

**位置**：`cloudfunctions/api/lib/finance.js:315`（`wallet().ledger` 只剔除 `openid`，余额调整流水的 `operator` 仍是店主 openid）、`finance.js:635`（`orderFinance().refunds` 保留 `operator`、`reason` 等字段）、`orders.js:275-278`（`stripOrder` 保留 `verificationBy` 等字段）
- 复现：`node /workspace/work/audit-money/m_operator_leak.js`，输出 `wallet.ledger[0].operator = boss`、`order.refunds[0].operator = boss`。
- 修复：面向顾客的接口改用白名单字段输出（`type, amount, walletDelta, note, createdAt` 等），剔除 `operator`、`verificationBy`、`stockReturnedBy`、`allocations`、`refundNo`。

## M8 · P3 · 内部入口只靠"没有 OPENID"做鉴权

**位置**：`cloudfunctions/api/index.js:169`（大写 `Type:'Timer'` 不要求 `wx_trigger` 来源）、`index.js:161, 175, 179`、`cloudfunctions/payNotify/index.js`（不检查调用方，小程序端可直接 `callFunction('payNotify', {outTradeNo})`）

**问题**：目前这些入口都不能直接造成资金后果：`__payNotify` 会服务端查单并校验金额和 openid，达达回调会认证查单，快递 100 回调有每运单 salt 签名，打印桥有配对码和 token。但只要日后开通 Web/匿名登录或 HTTP 访问服务，没有 OPENID 的外部调用就能触发定时维护、批量查单和退款任务。顾客现在也能借 payNotify 让 api 对任意单号发起微信查单。
**修复**：按 `ctx.SOURCE` 白名单判断：定时器仅限 `wx_trigger`，云函数互调仅限 `wx_function`（以真机实际值为准，可先用现有诊断记录观测）。payNotify 拒绝带 OPENID 的调用。互调入口加一个只存在于服务端环境变量的共享密钥。

## M9 · P3 · 其他稳健性建议
- `orders.js:309-312`：超过 10 天自动确认收货是在事务外读出列表后直接 `update`，绕过了 `pendingRefundId/pendingChangeId` 的事务内检查，违反"不要在事务外先检查再单独更新"。建议逐单 `txn` 读后再判断。
- 退款权限：`refundOrder`、`refundMergedShipping` 只要求店员（这是 CLAUDE.md 允许的设计），但没有金额上限，也不通知店主。建议超过阈值或整单退款时要求店主确认，或者至少推送给店主。
- `pay.queryRefund` 依赖 `refund_status_0 / refundStatus0 / refundList` 字段名，mock 只覆盖了 `refund_status_0`。如果云支付实际返回的字段名不同，状态会一直是 `UNKNOWN`，退款永远停在"处理中"，订单锁不会释放。需要用真实商户号做一次部分退款来确认字段，并补对应测试。

---

## 已核对、未发现问题的部分（供参考）
- 支付回调：`payNotify` → `verifyPayment` 不信任回调内容，服务端 `queryOrder` 后核对 `amount`、`out_trade_no`、`sub_openid`。`markPaymentPaid` 在事务内按 `status==='paid'` 幂等。late payment 会自动原路退款。
- 前端传价：下单、改单、充值的金额都由服务端从库内价格和设置计算，充值档位按白名单校验，`money()` 校验安全整数分。没有发现浮点金额。满减分摊、行退款都用整数分（`floor` 差分）。
- 退款：`reserveRefund` 在事务内预留 `reservedRefundAmount`，上限为各付款可退余额。退款号由退款 ID 和付款单哈希确定，换号只发生在微信明确 `REFUNDCLOSE` 时。ledger 文档 ID 固定，重复写会被跳过。`pendingRefundId/financialLock` 与改单互斥。
- 余额：扣款和占用在同一事务内完成，`balance_reserved` 由 maintenance 补完。模拟余额和正式余额按 lot 隔离。充值本金退款、余额调整、资金流水、对账都要求 `requireOwner`。
- 越权：顾客侧的订单、补款、充值、核销码接口都校验 `openid` 归属。ADMIN 分发统一走 `isAdmin`，店主专属接口二次 `requireOwner`。`saveSettings` 修改充值和会员规则时要求店主。
- 敏感信息：公共 `getSettings` 只返回 `DEFAULT_SETTINGS` 白名单键，不含邀请码和物流密钥。`integrationSettings` 对 key、secret 置空并只返回 Configured 标志。日志没有输出金额以外的个人信息或密钥。
- 物流和打印回调：快递 100 用每运单随机 salt 做 MD5 校验，并比较 `timingSafeEqual`。达达回调签名无密钥，代码已注明"必须认证查单"并照此执行。printBridge 只允许 POST，配对码 5 分钟有效、按 IP 限次。

---

## 本范围商业可交付评分：68 / 100

**理由**
- 加分：资金核心设计扎实，明显高于同类小程序。付款记录独立，服务端查单入账；退款先预留额度、退款号幂等、ledger 只追加；余额 lot 化并隔离模拟/正式；店主与店员权限分层清楚，测试覆盖较多。没有发现前端改价、伪造 openid、顾客调用管理接口、重复入账或重复退款等直接造成资金损失的漏洞。
- 扣分：
  - M1：顾客等 10 分钟再付款即可永久锁库存，补款场景会把订单锁死，是一个可以稳定触发的生产故障。
  - M2：模拟支付缺少环境隔离，现部署配置即是模拟模式；切换模式会吞掉真实付款。
  - M3、M4：超卖和重复收运费两个业务资金错误。
  - M5：规则要求的 quoteToken 没有实现。
  - 真实微信支付、退款、查退款的字段解析从未经过真机联调，CLAUDE.md 已说明，评分已计入这项不确定性。
- 修完 M1、M2 并用真实商户号完成一次支付、部分退款、查退款联调后，预计可到 85 分以上。

## 产出文件
- 报告：`/workspace/work/audit/money.md`
- 复现脚本：`/workspace/work/audit-money/harness.js`、`m_ordernotexist_stuck.js`（M1）、`m_change_lock_stuck.js`（M1）、`m_mode_switch.js`（M2）、`m_paid_after_cancel.js`（M3）、`m_change_resets_shipping.js`（M4）、`m_operator_leak.js`（M7）
