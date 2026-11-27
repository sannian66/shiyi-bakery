# 十一的面包 · 微信小程序

品牌点单＋团购小程序：堂食、自取、同城跑腿、团购邮寄、图文介绍、后台改单退款、会员充值、核销与发货管理。用户（店主）不写代码，回复、提问、说明用**中文**。

## 架构与权限

- 微信云开发，小程序端 `miniprogram/`，云函数 `cloudfunctions/`，业务入口 `api/index.js` 按 action 分发。
- 每个 action 的角色（顾客/店员/店员*/店主/内部）以 `docs/权限矩阵.md` 为准，`permission-matrix.test.js` 与 `index.js` 路由逐条核对；新增 action 时三处同步。店员/店主判断只在 `lib/auth.js`，店主专属 action 在入口 `OWNER_ONLY` 先查、函数内再查。
- `PUBLIC` 为顾客入口；`ADMIN` 先检查 `users.role === 'admin'`。评审5 P2-1：带 `_openid` 的文档只可能是小程序端直写，服务端读店员身份（`auth.isAdminUser`/`admins`）、开店码与邀请码、`settings/secret`（报价密钥、`mockPayEnv`）、钱包 users 文档时一律当不存在（`common.trustedDoc`/`serverDoc`/`getServerDoc`），并写 `errors` 的 `scope=client-write`（同一文档每实例10分钟一次）。资金流水、充值本金退款、余额调整、会员充值规则、接口密钥、邀请码和店主转交还要 `requireOwner`。
- 店主为首位加入的店员；旧数据无标记时 `ownerOf` 补最早店员。店里还没有店员时，只能用一次性开店码 `settings/secret.bootstrapCode`（或云函数环境变量 `ADMIN_BOOTSTRAP_CODE`）成为店主，事务内核销、用后作废；普通邀请码在首位店主出现前不生效；开店码须过邀请码强度校验（太弱一律不生效），开店码与邀请码都先 sha256 再定长比较。`ADMIN_INVITE_CODE` 默认留空，只在通过模拟二次确认的测试环境生效，邀请码由店主在店员页设置并存 `settings/secret`。邀请码失败5次锁1小时；全店失败计数只在有可用店员邀请码时累计（开店码阶段、无可用码时不计），1小时20次进入一小时严格模式：每个微信只剩一次机会、输错即个人锁，输对的新店员照常加入（不再全店暂停，评审4 P3-1），店员页提示店主“有人在乱试”（`inviteInfo.probing`），店主生成新邀请码时清零（评审3 P3-2/P3-3），手机更新存 `settings/secret`，不在公共设置返回。
- 店员退款（含改单退差价、合并退邮费）在预留退款的同一事务里检查三道限额：单笔及同一订单店员累计不超过 `shop.config.js` 的 `STAFF_REFUND_LIMIT`（分，默认20000，0为不限），该店员当日（北京时间）累计不超过 `STAFF_DAILY_REFUND_LIMIT`（默认60000，0为不限；两项各自独立生效）；超过返回字符串 code `NEED_OWNER`，由店主操作；前端提示“需店主操作”并换新请求号。撤销退款扣回累计。资金类接口（充值、退款、退充值、调余额、合并退邮费、改单）入口强制 `requestId`（`index.js` 的 `REQUEST_ID_REQUIRED`，评审3 P3-2），缺失直接 400。
- 微信退款被确定性拒绝或异常（CHANGE）进入 `failed` 终态并记录原因，订单保持资金锁；店主用 `resolveRefund`（参数 `resolution`=retry/offline/cancel，线下已退和撤销须填说明）结案，结案前先查微信、期间占用退款租约；retry/offline/cancel 都须距该退款号最近一次提交（`lastSubmittedAt`，每次提交前更新；旧数据用 `submittedAt`）满10分钟（评审3 P3-6、评审5 P2-1/P3-1；结案前已复查，微信成功则直接落账不换号）；提交微信退款前续租校验，租约被接管就不提交，已撤销/已结束的退款单不在原分配上走正常落账。`lib/finance/orphan-refunds.js`（评审5 P2-2/P3-4）：换号后的旧号、线下已退与撤销结案的已提交号登记 `watchNos`，维护按 `watchNextAt` 在 1h/6h/24h/7d 复查；撤销后微信仍成功（`after_cancel`）、线下已退后又原路成功（`after_offline`）、旧号成功（`retired_no`）都在一个事务里补记 `refund-extra-<退款号>` 流水、付款 `refundedAmount`、订单 `refundAmount`（记 `afterCloseOrderAmount`，逐笔核对计入），撤销后成功的另重新占用该笔商品/运费额度（充值退款扣回余额，余额不够标 `walletRecoverPending`），标 `wechatSuccessAfterClose` 进首页告警，店主在资金页用店主专属 `resolveOrphanRefund`（必填说明）结案；微信对账单对线下已退又成功报 `wx_refund_success_local_offline`，已补记的号不重复报。改单补款只认改单当前 `paymentId` 且改单仍待补款，其余（旧付款单、已生效/已撤销后到账）按晚到付款自动原路退回（评审5 P3-2）；改单退差价、合并退邮费退款单带 `mock`（评审5 P3-3）。维护队列按 `nextCheckAt` 指数退避，连续5次失败标记需要关注。每天自动逐笔核对前一天资金（`fundsReconcile`，含订单累计实收/退款；定时器停过会从上次完成日补跑，最多7天），异常与失败退款由 `fundsAlerts` 在后台首页逐条提醒店主。`lib/funds-notify.js`（维护子任务 `alerts`，评审3 P2-2）发现资金告警有新增时用订阅消息 `NOTIFY.fundsAlert` 推给店主：按种类记已推水位，同类每天至多一次，推送状态存 `counters/funds-alert-push`；没配模板降级只记录，发送失败1小时后重试、当天3次后停到次日。
- 资金兜底（评审2）：付款期限过后10分钟仍 unpaid 的付款记录由维护统一查单（已付入账、未付关单，充值单标 `closed`）；已发起微信付款过期30分钟未核对、改单补款已付、无差价或退差价已到账30分钟未生效（`commitError`；退差价到账与改单标 `refunded` 同一事务，维护按 ready/paid/refunded 及旧 refunding 退避重试）、余额已扣10分钟未落账（`reservedAt`）、超时取消连续失败≥3次都进首页告警。`lib/wxbill.js` 正式收款时每天10点后下载前一天微信交易/退款对账单逐笔比对（`wechatBillReconcile` 店主可手动），下载不可用或失败降级记录、退避重试并告警。付款入账时写 `wxPaidAt`（查单 time_end，查单没有时用 payNotify 转发的回调 time_end），对账单按它归日，跨零点核实入账不误报。查退款成功但 `refund_fee` 与记录不符进入 failed（`AMOUNT_MISMATCH`），只能线下已退结案；卡住的付款（核验不一致未入账、超时取消≥3次失败、付款人待核实）由 `lib/payment-issues.js` 的店主专属 `paymentIssues`/`resolvePaymentIssue`（`resolution`=confirm/refund/offline，confirm 与 offline 必填说明）结案：先查单，微信已收款可确认入账或按晚到付款原路退回/线下已退，商户平台已退款（REFUND）只能线下已处理，未收款则关单取消；取消订单返库、写 `payment_resolution` 流水；资金页「需要核实的付款」操作；正式付款查单的付款人取 sub_openid / openid / payer 对象（评审3 P2-4）：明确的 sub_openid 与下单人不一致拒绝入账；付款人缺失或只有对不上的 openid 时，金额单号一致即入账并标 `reviewRequired` 进待人工核实队列与告警（不能因字段形态让正式环境全部拒单）。`pay.wxTimeMs` 兼容 V2/RFC3339/时间戳；云支付没有对账单下载接口时降级为首页提示（`notices`）。上线前按上线指南做正式商户号 0.01 元演练。
- 满减、邮费、包邮门槛、配送阶梯与免配送门槛只有店主能改（店员原值照传不受影响）。
- `tableList` 只在 `ADMIN` 下（测试选桌）；顾客只能凭扫码桌码 `table` 解析单桌，新桌码用密码学随机数。
- `lib/catalog.js`：商品、分类、桌台、开团、图文及库存补货；`lib/rules.js`：北京时间营业时段及临时暂停；`lib/pricing.js`：活动分摊与费用。
- `lib/orders.js`：订单来源/履约兼容、下单与库存、报价、取消；`lib/finance.js`：资金对外入口，只汇总导出，实现按职责拆在 `lib/finance/`（base 纯函数、staff-limits 店员限额、wallet 储值与流水写入、views 公开字段、payment-docs 付款单、refund-engine 退款执行、payments 付款入账与超时取消、topups 充值、refunds 退款入口与结案、shipping-refunds 合包邮费、ledger 流水与调账、reconcile 对账、alerts 首页告警、maintenance 资金维护）；`lib/stock.js`：库存占用/返还与未付款取消返库；`lib/changes.js`：后台改单、差价及暂占库存，改单生效在 `lib/change-commit.js`。依赖单向：stock、change-commit 在 finance 之下，finance 不 require orders/changes，`check:cycles` 基线为空、不许登记循环。
- `lib/fulfillment.js`：核销、制作、合包、运单持久任务及物流状态；`lib/integrations/`：快递100、达达及HTTP适配；`lib/admin.js`：后台订单、统计、归档及店员管理（店员/店主判断在 `lib/auth.js`）；`lib/notify.js`：订阅通知，文案按 `source`+`fulfillment`（团购堂食/自取、跑腿、快递）生成，兼容旧 `type`，自取提示出示核销码。
- `payNotify` 转发到 `api.__payNotify`，服务器查单确认金额与归属后入账。回调按平台上下文 `SOURCE` 首段 `wx_paycallback` 识别（可能带付款人 OPENID，评审4 P2-1）；无 OPENID 且非 `wx_client` 的旧形态须在事件里带与 `INTERNAL_KEY` 一致的 `internalKey`，否则拒绝（评审5 P3-2）；api 按平台调用链识别 via（不信事件里的 `callbackVia`），只有 wx_paycallback 链写 `notifiedAt` 并采用回调 `time_end`，旧形态以查单为准；`payment_callbacks` 每小时至多300条，超出覆盖 `counters/pay-callbacks-overflow`。其余带 OPENID 的调用拒绝。api 侧带 OPENID 只放行 wx_paycallback 调用链的 `__payNotify`，仍要密钥。每次回调写 `payment_callbacks`（不含 openid/签名），被拒只覆盖 `counters/pay-notify-rejected`；入账前付款记录写 `notifiedAt`/`notifyVia`，近24小时已入账却没收到回调的正式付款进资金告警 `callbackMissing`。`logisticsNotify` 接收原始HTTP body，快递回调验签，达达回调后认证查询。内部入口（`__payNotify`/`__logisticsNotify`/`__fulfillmentWorker`/`__labelPrinterBridge`）由 `lib/auth.checkInternalCall` 校验：带OPENID拒绝（wx_paycallback 调用链的 `__payNotify` 除外），并且必须带与云函数环境变量 `INTERNAL_KEY` 一致的 `internalKey`（5个云函数配置同一值；读取密钥、定时诊断、转发失败写 `errors` 的共用代码只改 `tools/cloud-shared/`，运行 `npm run sync:shared` 复制到各云函数 `shared/`，副本与源不一致时测试和 deploy.sh 失败；内部入口意外异常写 `errors` 的 scope=internal）；未配置时只有通过模拟二次确认（`pay.mockConfirmed`）的测试环境放行，其余（含未确认的模拟环境）拒绝；api 未配置、调用方没带密钥（missing）或不一致（mismatch）都按来源云函数记 `counters/internal-auth-alert`（不含密钥），后台首页 `dashboard.internalAuthAlerts` 逐条提醒最近24小时。打印配对限流的 `clientIp` 只信带密钥信封里 printBridge 填的平台IP。`api` 不得开HTTP访问或未登录访问。定时事件只认平台上下文 `SOURCE`：`api` 与 `fulfillmentWorker` 同一规则，`wx_trigger` 接受大小写 Type，大写 `Timer` 另允许 `wx_devtools`；无来源或伪造来源拒绝。
- `fulfillmentWorker` 每分钟续跑运单；`api` 每2分钟取消超时单、补货、核对退款、撤销超时改单与对账。后台首页（`dashboard`）有维护兜底（评审3 P3-17：其他店员操作不再顺带做，免得被拖慢最多20秒），但不替代触发器。后台 `timerOk` 看最近30分钟内 `counters/timer.at` 是否更新：触发器存在不等于心跳健康。维护子任务失败写 `errors`（scope=maintenance，`action`=maintenance:<任务>），`counters/maintenance-state.fails` 记连续失败轮数（成功清零、跳过不变），≥3 轮首页另提醒“维护任务异常”（`dashboard.maintenanceAlerts`）；用户请求意外 500 写 `errors`（scope=api、action，不含参数）。后台首页 `dashboard.systemErrors`（只给店主，`lib/system-errors.js`，评审6-code P2-1）按 scope 汇总近24小时 `errors` 条数与最近一条，`client-write`、`schema` 置顶标红；维护子任务 `errors` 每天（北京时间）删除30天前的记录（`counters/errors-prune`）。每轮维护有50秒预算，超时子任务留给下一轮。手动「一键补货」同样有40秒预算，没补完的商品与没顺延完的占用记在 `counters/manual-restock`（租约+游标，同一轮按 `restockRunId` 不重复补），由定时维护在自动补货后续跑。超时取消统一走 `finance.expireUnpaidOrders`（按 expireAt+_id 排序、每轮30单、查单失败按 `expireCheckAt` 退避5分钟），自动确认收货逐单事务重读并检查资金锁。共5个云函数（api、payNotify、fulfillmentWorker、logisticsNotify、printBridge），各自 `config.json` 固定 `timeout: 60`；云控制台最大超时60秒，不再按无法设置的120/180秒记载部署结果。
- `shop.config.js` 配置商户号及通知模板；无商户号、`MOCK_PAY: true` 且当前云环境在 `MOCK_ENVS` 白名单内才是模拟（`MOCK_ENVS` 默认空，部署后需填测试环境ID，否则拒单），模拟时每个页面顶部显示“测试模式”横幅（`components/mock-banner`）；另需二次确认：环境ID带 test/dev/staging/sandbox 字样，或 `settings/secret.mockPayEnv` 等于当前环境ID，否则拒绝模拟付款并告警；有商户号会真实收款，无商户号且false拒绝新下单。测试余额与正式余额隔离，模拟交易不计正式统计，模拟订单不能发往真实物流；达达sandbox可测试。
- 物流配置及历史版本存 `settings/integrations` 和版本文档，不返回公共 `getSettings`。已创建运单使用原配置版本，不更换账号盲目重试。

## 数据和必须保持的规则

集合：`users`、`categories`、`products`、`tables`、`groups`、`orders`、`settings`、`counters`、`payments`、`refunds`、`ledger`、`topups`、`order_changes`、`verifications`、`shipments`、`shipment_batches`、`integration_events`、`shipping_refund_batches`。另有 `label_printer_pairs`、`label_printers`、`label_print_jobs`、`errors`、`product_logs`（商品改价/改库存/下架留痕）、`payment_callbacks`（支付回调送达记录）、`verification_qrcodes`（核销小程序码 PNG，按订单号存，评审4 P3-4）。首次调用自动创建（只有“已存在”算正常，其他失败写 `errors` 的 `scope=schema`、不写版本标记、1分钟后重试）。所有集合客户端 `read/write=false`、云存储公开读且客户端不可写（店员传图走 `uploadImage`：入口校验店员、只认 products/groups/shop 目录、按文件头校验、限3MB，服务端生成文件名上传；团购图另带750px中图，服务端存 `_t_m`、原图标 `_tm` 供列表封面 `f.cover` 取用；小程序用 `wx.cloud.CDN` 传临时文件，评审3 P2-4；服务端只下载 `media.CDN_HOST_SUFFIXES`（wx.cloud.CDN 临时域名 `*.vweixinf.tc.qq.com`）与本环境云存储域名（`*.tcb.qcloud.la` 且含当前环境ID）的 https 443 地址，拒绝 IP 字面量、其他端口及解析到内网（含腾讯 9/11/30 段、NAT64）的地址，防 SSRF，评审4 P3-6、评审5 P3-8）；商品图、团购封面/图文、店铺设置图片只认当前云环境的 `cloud://` 文件与包内 `/images/`，外站 https 与别的环境文件不能新写入，记录里已存的旧地址原样提交不拦（`common.cleanImageUrl` 的 keep，评审3 P3-6），规则在 `security-rules/`，与 `common.COLLECTIONS` 由 `security-rules.test.js` 校验一一对应；新增集合时代码、规则文件、上线指南、`miniprogram/utils/db-check.js` 同步。店主可在店铺设置“检查数据库权限”从小程序端自检。金额均以分存储。

- 订单 `source=menu|group`，一级 `mode=dinein|takeout`，`fulfillment=dinein|pickup|courier|express`。保留旧 `type=dinein|pickup|delivery|mail|group` 读兼容；普通点单不能新建邮寄，历史订单继续处理。
- 外卖菜单联合自取和跑腿可售商品，结算后端校验当前方式及各SKU可售性。跑腿默认5公里边界含5公里，费用由店主配置；普通超范围提示自取，团购可选已开放邮寄。
- `checkoutQuote` 返回各方式可用性、原因、完整金额及 `quoteToken`（报价指纹：`HMAC-SHA256`，密钥为 `settings/secret.quoteSecret`（首次自动生成，顾客读不到）或环境变量 `QUOTE_SECRET`（须与 INTERNAL_KEY 同强度，弱值忽略并写 `errors` 的 `scope=quote-secret`，评审5 P3-7），绑定明细、总额、顾客 openid 与签发时间；有效期10分钟，签发时间在 HMAC 内、改了即失效。只防报价后价格变化与换人重放，金额仍以下单时服务端重算为准）。`createOrder` 必须带 `quoteToken`，提交重算；不一致或过期返回 `QUOTE_CHANGED` 并附新报价，前端弹窗确认新金额后换新 requestId 重提，取消则不下单；过期或失败不得付款。
- 普通点单按每周北京时间时段及临时暂停开放；团购按每团窗口。团购堂食/自取有领取窗口，过期由店员延长或退款；改团时领取/发货时间同步到该团未付款与已付款订单（记 `groupTimesChangedAt`，顾客订单页提示，后台保存后提示店员另行通知顾客；不自动发订阅消息；同步前在团的事务里记 `timesSyncPendingAt`，失败由再次保存或定时维护补做），有效截止取订单截止与单独延长 `pickupExtendedUntil` 的较晚者；堂食团购到店先核销再制作。
- 商品保存SKU库存和每日数量。下单事务扣库存，取消事务返库；团购限量/sold独立于普通SKU。产品和旧SKU归档保留返库依据；改团不能抹掉sold或移除已售品。
- 订单保存行ID、分类、原单价、优惠分摊、费用规则和库存来源快照。原单价不变，新增品用当前价/团价；改单按原活动规则重算差价。只改备注/地址时沿用原行分摊优惠、运费按原商品额判断门槛；退过商品的订单改商品时保留件沿用原分摊优惠，整单优惠取规则重算与保留优惠的较大者，不向顾客追补（口径A，评审4定为正式口径）。
- 顾客付款后不能改；店铺可在制作/核销/派送/取面单前改商品、数量、地址及备注。团购仅换原团商品。改单 `createOrderChange` 必须带 `previewOrderChange` 返回的 `quoteToken`（指纹只含金额、商品数量、地址备注与订单版本，不含占用时间），缺失或不一致不改单。报价确认后锁履约并暂占新增库存；补款/退款成功才生效，15分钟未补款撤销本次修改。
- `pendingChangeId`、`pendingRefundId`、`financialLock` 同时受改单、退款和所有履约入口检查。不要在事务外先检查再单独更新。锁期间运单交寄只写 `shippedAt`/`logisticsStatus`；退款落账、合并邮费退款完成、改单生效或撤销解锁时，在同一事务用 `orders.statusAfterUnlock` 补齐 shipped/completed。
- 事务内读文档统一用 `common.txGet`、事务外用 `getDoc`：只有“不存在”返回 null，网络等异常抛出，不得吞掉。
- 商品编辑 `saveProduct` 不覆盖库存：已有规格带 `stockBase` 时按“输入值−打开时的值”合并变化量；单独改库存用 `adjustProductStock`（`delta`，或 `stock`+`expectedStock`，不一致返回 `STOCK_CHANGED`）。新建商品/开团带 `requestId` 幂等。
- `paidAmount` 为累计付款及补款，`refundAmount` 为累计成功退款；净实收使用前者减后者，不能用改单后商业total减历史退款。`shippingRefundedAmount` 为已退运费。
- `payments` 原支付单号及金额不变；多笔原路退款先事务预留额度，平台成功后记账返库。新单按行实付和数量退款，运费单独指定；旧未分摊退款需核对。
- 未制作退商品自动返原库存；已制作/交付须验收可再售后返。退款和返库均幂等。订单、商品归档不删除资金或库存历史；订单可恢复。
- 合包只限同用户、同团、同配送方式及同收件人姓名电话完整地址，先使用原openid分组再剥内部字段。已绑定运单或交寄的单不并入新包裹。原交易保留，店主/店员确认总应收邮费后由持久任务原路退多收差额。
- 快递100 ORDERFIRST直接取号及打印，取号不等于交寄。原业务号幂等，未知结果先核对，复打用printOld。达达询价后建单，回调不直接信任业务状态，必须认证查单。店里没发起、被配送平台取消的跑腿（查单/回调状态5）记 `platformCancelledAt`/`courierCancelledAt`，订单退回待配送，后台首页告警并直达跑腿页重新发单；重新发单或店里自己取消时清掉；订单有资金锁暂不能释放时也告警。快递100只有签收（3/3xx）算完成，退签/退回/拒签/疑难与达达返回中/返回完成记运单异常（订单 `logisticsExceptionAt`），不自动确认收货、首页告警；达达返回中继续按10分钟轮询。跑腿首次骑手取货发 shipped 通知。
- 核销凭证绑定唯一订单，取餐序号不是凭证。制作进度 queued/preparing/ready；核销与交寄记录操作者及时间。店员写操作留痕（评审3 P2-3）：订单归档/恢复/手工发货写 `archivedBy`/`restoredBy`/`shippedBy`+`expressNoBy`，商品保存写 `updatedBy`/`createdBy`、下架写 `archivedBy`；改价、改库存、下架另写 `product_logs`（operator、at、规格、改前改后，事务内用 doc().set）。
- 会员按净商品消费升级，退款减消费但保留已获等级。等额充值，整单余额或整单微信，补款单独选择；不用混合抵扣。充值本金退联系店主。
- `ledger` 追加记录，余额调整必填原因，每日余额对账。充值及余额消费不能重复计营业额；实际微信结算余额在商户平台。

## 设计与前端

参考 `docs/参考风格图.jpg`：米白纸底、深棕钢笔线、天空蓝水彩、面包皮色，保留十一的面包名称与手绘风格。

- 通用变量和 `.wobble`、`.stamp`、`.hand` 在 `app.wxss`。结算信封、订单小票、团购票根、购物车托盘风格保留。
- 首页左上店招使用由原 `hero.png` 派生的 `/images/hero-logo.png`（`node tools/build-hero-logo.mjs` 生成，高144px、原图不改；原图在 `project.config.json` 的 packOptions.ignore 中排除、不进包）作小logo，当前46rpx宽、48rpx高，与40rpx/1.2行高的店名同高，并预留微信胶囊位置。原主视觉改为“特色商品”原生swiper，保留日期，正在开团紧随其后；“进店坐坐 / 外卖跑腿”只留大字，不恢复副标题。底部“因为给家人，所以选择最好”打开品牌故事。
- 店铺设置指定最多10个在售特色商品并排序，使用有序 `heroProductIds`，兼容旧 `heroProductId`；未指定或全部下架回退今日出炉。`home.heroProducts` 为轮播列表；旧云端缺该字段时前端优先旧 `heroProduct` 并与 `featured` 去重。单项不循环、不自动轮换，无商品不放logo大图或空框。
- 团购图文用受控块（标题、段落、加粗、图片、排序），不存任意HTML；分类沿用商品分类。分享和接龙按钮紧凑并列；费用仍在结算展示。
- 联系店家统一 `contact-sheet`，含电话和企业微信二维码。
- 无底栏页（结算、订单、团购、所有后台及新增会员/故事）放 `<home-btn />`；托盘明细用drawer弹层，保留底栏。
- `.hand` 是龙藏体固定文案子集，动态商品名不使用。新增文案后运行 `node tools/build-assets.mjs --fonts-only`，只更新字体，保留店主素材；收字口径（wxml/js 去注释后的全角字符）在 `tools/frontend-gates.cjs`，`check-frontend` 发现子集缺字即失败（评审4-UI P3-9）。字体子集写入 `styles/hand-font.js`，由 `utils/font.js` 启动时 `wx.loadFontFace` 全局加载一次（可选 `config.HAND_FONT_URL` https 优先，包内 Data URL 需基础库 3.7.9+，否则楷体回退），不内联进 app.wxss。
- `hero.png`、`story.jpg` 与 `tools/logo-src/` 是已有素材；不要通过素材生成工具覆盖。其他SVG/PNG由 `tools/art/*.mjs` 生成。
- 包体（评审4-UI P3-11）：品牌故事页默认图用 `node tools/build-story-image.mjs` 从 `story.jpg` 派生的 `/images/story-1080.jpg`（评审5-UI P3-11 由 750 提到 1080px 宽；原图不改，在 packOptions.ignore 中排除；云端默认值 `/images/story.jpg` 在前端映射过去）；只给后台用的 `stats.png`、`upload.png` 在 `admin/images/`。`check-frontend` 有包体预算（主包1.2MB、分包0.5MB、包内单图100KB，`tools/frontend-gates.cjs` 的 `BUDGET`，只许收紧）；包内 PNG 图标按最大显示尺寸×3 导出（图标180px），像素上限 `ICON_MAX_PX` 同样只许收紧（评审5-UI P3-10）。

## 验证与文档

```sh
npm ci                                     # 首次：安装 ESLint、Prettier、madge（只用于本地和 CI）
npm test                                   # 内存SDK业务测试，等同 node --test tools/test/*.test.js；不产生真实支付或物流费用
node tools/check-frontend.cjs              # 页面交互、路由、事件及静态检查（npm run check:frontend）
npm run lint                               # ESLint：error 即失败；warning 按规则不得超过 tools/lint-baseline.json
npm run check:cycles                       # madge 循环依赖：只允许 tools/check-cycles.cjs 里登记的存量循环
npm run format:check                       # Prettier：新增文件默认检查；.prettierignore 的存量清单只许删
npm run verify                             # 依次运行以上四项，再加格式检查与覆盖率门槛（与 CI 一致）
npm run test:coverage                      # 云函数覆盖率门槛（Node 22.8+ 内置覆盖率；行97/分支86/函数96，只许升）
node tools/build-assets.mjs --fonts-only   # 刷新固定文案字体
node tools/build-assets.mjs                # 会重新生成其他插画，需确有素材变更再运行
```

- 测试命令只用 `npm test` 或 `node --test tools/test/*.test.js`（必须带 `*.test.js`：只写目录在 Node 22 上会报 Cannot find module）。测试和检查的数量不要写进文档，以 `npm test` / `check-frontend` 的输出为准。
- 页面显示类回归用 `tools/test/wxml-render.js`（按页面数据展开 WXML，读出实际显示的文字与属性）配合 `mp-harness.js` 断言行为，不对 WXML 源码做正则（评审5-UI）。
- 只跑部分测试：`node tools/test/run-tests.cjs fulfillment.test.js`（按完整文件名精确匹配，可省略 `.test.js`）。
- 内存SDK（`tools/test/mock-sdk.js`）的事务只暴露 `collection(n).doc(id)`，事务内 where/orderBy/get/count/add、集合级 update/remove、空 id 直接抛错；默认与云数据库一致（评审4-code P2-2）：乐观快照隔离、写先缓冲、事务内读到自己的写，写集文档在事务开始后被任何人（含事务外写接口）改过就冲突（-502001），按 `txRetries`（默认2，同 SDK 回调式事务自动重跑）重跑，失败只丢弃本事务写集；只读文档不参与冲突判断（要防写偏斜须把守卫文档写进写集）。`txConflicts` 注入冲突、`txYield`（默认开）交错执行；`txMode='serial'` 只给需要确定顺序的用例显式打开，`SHIYI_TX=serial` 全量对照；并发用例见 `tx-concurrency.test.js`、`code4-tx.test.js`。
- Node 版本：云函数线上运行时为 Nodejs16.13（CI 最低版本），云函数代码不得用 16.13 没有的语法和全局对象（ESLint 已拦截 `structuredClone`、`fetch`）；开发和部署需要 Node 18.18+（根 `package.json` 的 `engines`，lint、循环依赖检查要用；`deploy.sh` 低于 18.18 直接拒绝并提示升级，评审6-code P3-1），建议 Node 22（`.nvmrc`）。Node 16 没有 `node:test`，`npm test` 自动改用 `tools/test/run-tests.cjs` 的逐文件兼容层；`lint-rules.test.js` 在没装 ESLint 或 Node 低于 18.18 时跳过；CI 在 16.13/18/22 上跑，并核对 16.13 与 22 的用例总数一致。
- 门禁只许变严：消掉 warning 后运行 `node tools/check-lint.cjs --update` 收紧基线；消掉循环后从 `tools/check-cycles.cjs` 的 `BASELINE` 删除。不要为让 CI 通过而提高基线或登记新循环。

改业务后运行对应测试并检查页面路由、事件、JS/JSON与云函数接口契约；收尾运行完整测试。没有微信开发者工具或真实设备时，不能声称真机、微信支付、地图扫码、通知或打印已验证。改云函数后提醒用户上传部署。线上日志服务未开启，资金与履约失败要写入数据库记录（如 refund 的错误字段、`logFail`），不要只 `console.log` 或吞掉错误。

## 商品标签打印

XP-246B USB、Windows、40×30mm，店员在订单详情手动打印。`lib/label-printing.js`＋`printBridge`为受限配对／任务桥接（配对失败按IP散列到64个固定计数桶，1小时内5次锁15分钟，店主新生成配对码后旧失败作废；取不到可信IP时不进IP桶、按当前一代配对码计数 `counters/label-pair-noip`，不锁人、输对照常通过，满20次写 `errors` 的 `scope=label-pair`（评审5 P3-3）；printBridge 依次取 CLIENTIP、requestContext.sourceIp、x-forwarded-for 最后一跳、x-real-ip；打印中租约超时由维护任务 `labels` 落库为待核对，读接口只推算显示不写库）；`admin/label-printer/`管理配对及任务；`tools/label-printer/`为PowerShell/WinForms及.NET4.8 Windows客户端。每件剩余商品一张、模拟单加测试标记，不改资金库存履约；不确定出纸不自动重试。云数据库事务仅使用doc接口、队列存counters固定文档，勿使用事务内where查询或回写只读_id。printBridge 的 `config.json` 已固定60秒；服务端出错返回503（客户端按暂时不可用重试），业务拒绝保持400/403。

## 文档

- `docs/部署记录.md`：按日期记录的部署、云端验证与开发者工具验收结果（当时快照）。新的部署和验收结果写到那里，不写进本文件。
- `docs/功能规划.md`：本轮已确认范围、业务规则和单列扩展项。新功能先提案经店主确认；扩展项不自动开发。
- `docs/上线指南.md`：面向店主的测试、账号配置、五个云函数、触发器、HTTPS回调、隐私、发布说明及第8节数据库索引。索引清单以 `tools/indexes.json` 为准，与指南表格由 `tools/test/indexes.test.js` 校验一致；新增查询时同步加索引。业务或部署流程变更时同步。
- `docs/审计/`：2026-11-25 审计报告（money/orders/frontend/ui/code）及 `交接.md`（分支、下一步与状态，随进度更新）。部署前需店主确认 `MOCK_ENVS`、开店码与 `STAFF_REFUND_LIMIT`。
