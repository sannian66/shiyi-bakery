# 十一的面包 · 微信小程序

品牌点单＋团购小程序：堂食、自取、同城跑腿、团购邮寄、图文介绍、后台改单退款、会员充值、核销与发货管理。用户（店主）不写代码，回复、提问、说明用**中文**。

## 架构与权限

- 微信云开发，小程序端 `miniprogram/`，云函数 `cloudfunctions/`，业务入口 `api/index.js` 按 action 分发。
- `PUBLIC` 为顾客入口；`ADMIN` 先检查 `users.role === 'admin'`。资金流水、充值本金退款、余额调整、会员充值规则、接口密钥、邀请码和店主转交还要 `requireOwner`。
- 店主为首位加入的店员；旧数据无标记时 `ownerOf` 补最早店员。店里还没有店员时，只能用一次性开店码 `settings/secret.bootstrapCode`（或云函数环境变量 `ADMIN_BOOTSTRAP_CODE`）成为店主，事务内核销、用后作废；普通邀请码在首位店主出现前不生效。`ADMIN_INVITE_CODE` 默认留空，邀请码由店主在店员页设置并存 `settings/secret`。邀请码失败5次锁1小时，手机更新存 `settings/secret`，不在公共设置返回。
- 店员单笔退款（含改单退差价、合并退邮费）超过 `shop.config.js` 的 `STAFF_REFUND_LIMIT`（分，默认20000，0为不限）返回 `NEED_OWNER`，由店主操作；前端提示“需店主操作”并换新请求号。
- `tableList` 只在 `ADMIN` 下（测试选桌）；顾客只能凭扫码桌码 `table` 解析单桌，新桌码用密码学随机数。
- `lib/catalog.js`：商品、分类、桌台、开团、图文及库存补货；`lib/rules.js`：北京时间营业时段及临时暂停；`lib/pricing.js`：活动分摊与费用。
- `lib/orders.js`：订单来源/履约兼容、下单与库存、报价、取消；`lib/finance.js`：独立付款、原路退款、储值、追加流水、邮费退款任务及对账；`lib/changes.js`：后台改单、差价及暂占库存。
- `lib/fulfillment.js`：核销、制作、合包、运单持久任务及物流状态；`lib/integrations/`：快递100、达达及HTTP适配；`lib/admin.js`：后台订单、统计、归档和权限；`lib/notify.js`：订阅通知，文案按 `source`+`fulfillment`（团购堂食/自取、跑腿、快递）生成，兼容旧 `type`，自取提示出示核销码。
- `payNotify` 转发到 `api.__payNotify`，服务器查单确认金额与归属后入账。`logisticsNotify` 接收原始HTTP body，快递回调验签，达达回调后认证查询。内部入口拒绝携带OPENID的顾客调用。定时事件只认平台上下文 `SOURCE`：`api` 与 `fulfillmentWorker` 同一规则，`wx_trigger` 接受大小写 Type，大写 `Timer` 另允许 `wx_devtools`；无来源或伪造来源拒绝。
- `fulfillmentWorker` 每分钟续跑运单；`api` 每2分钟取消超时单、补货、核对退款、撤销超时改单与对账。管理入口有维护兜底但不替代触发器。每轮维护有50秒预算，超时子任务留给下一轮。超时取消统一走 `finance.expireUnpaidOrders`（按 expireAt+_id 排序、每轮30单、查单失败按 `expireCheckAt` 退避5分钟），自动确认收货逐单事务重读并检查资金锁。共5个云函数（api、payNotify、fulfillmentWorker、logisticsNotify、printBridge），各自 `config.json` 固定 `timeout: 60`；云控制台最大超时60秒，不再按无法设置的120/180秒记载部署结果。
- `shop.config.js` 配置商户号及通知模板；无商户号、`MOCK_PAY: true` 且当前云环境在 `MOCK_ENVS` 白名单内才是模拟（`MOCK_ENVS` 默认空，部署后需填测试环境ID，否则拒单），模拟时每个页面顶部显示“测试模式”横幅（`components/mock-banner`）；有商户号会真实收款，无商户号且false拒绝新下单。测试余额与正式余额隔离，模拟交易不计正式统计，模拟订单不能发往真实物流；达达sandbox可测试。
- 物流配置及历史版本存 `settings/integrations` 和版本文档，不返回公共 `getSettings`。已创建运单使用原配置版本，不更换账号盲目重试。

## 数据和必须保持的规则

集合：`users`、`categories`、`products`、`tables`、`groups`、`orders`、`settings`、`counters`、`payments`、`refunds`、`ledger`、`topups`、`order_changes`、`verifications`、`shipments`、`shipment_batches`、`integration_events`、`shipping_refund_batches`。首次调用自动创建。金额均以分存储。

- 订单 `source=menu|group`，一级 `mode=dinein|takeout`，`fulfillment=dinein|pickup|courier|express`。保留旧 `type=dinein|pickup|delivery|mail|group` 读兼容；普通点单不能新建邮寄，历史订单继续处理。
- 外卖菜单联合自取和跑腿可售商品，结算后端校验当前方式及各SKU可售性。跑腿默认5公里边界含5公里，费用由店主配置；普通超范围提示自取，团购可选已开放邮寄。
- `checkoutQuote` 返回各方式可用性、原因、完整金额及 `quoteToken`（服务端签名，10分钟有效）。`createOrder` 必须带 `quoteToken`，提交重算；不一致或过期返回 `QUOTE_CHANGED` 并附新报价，前端弹窗确认新金额后换新 requestId 重提，取消则不下单；过期或失败不得付款。
- 普通点单按每周北京时间时段及临时暂停开放；团购按每团窗口。团购堂食/自取有领取窗口，过期由店员延长或退款；堂食团购到店先核销再制作。
- 商品保存SKU库存和每日数量。下单事务扣库存，取消事务返库；团购限量/sold独立于普通SKU。产品和旧SKU归档保留返库依据；改团不能抹掉sold或移除已售品。
- 订单保存行ID、分类、原单价、优惠分摊、费用规则和库存来源快照。原单价不变，新增品用当前价/团价；改单按原活动规则重算差价。
- 顾客付款后不能改；店铺可在制作/核销/派送/取面单前改商品、数量、地址及备注。团购仅换原团商品。报价确认后锁履约并暂占新增库存；补款/退款成功才生效，15分钟未补款撤销本次修改。
- `pendingChangeId`、`pendingRefundId`、`financialLock` 同时受改单、退款和所有履约入口检查。不要在事务外先检查再单独更新。锁期间运单交寄只写 `shippedAt`/`logisticsStatus`；退款落账、合并邮费退款完成、改单生效或撤销解锁时，在同一事务用 `orders.statusAfterUnlock` 补齐 shipped/completed。
- 事务内读文档统一用 `common.txGet`、事务外用 `getDoc`：只有“不存在”返回 null，网络等异常抛出，不得吞掉。
- 商品编辑 `saveProduct` 不覆盖库存：已有规格带 `stockBase` 时按“输入值−打开时的值”合并变化量；单独改库存用 `adjustProductStock`（`delta`，或 `stock`+`expectedStock`，不一致返回 `STOCK_CHANGED`）。新建商品/开团带 `requestId` 幂等。
- `paidAmount` 为累计付款及补款，`refundAmount` 为累计成功退款；净实收使用前者减后者，不能用改单后商业total减历史退款。`shippingRefundedAmount` 为已退运费。
- `payments` 原支付单号及金额不变；多笔原路退款先事务预留额度，平台成功后记账返库。新单按行实付和数量退款，运费单独指定；旧未分摊退款需核对。
- 未制作退商品自动返原库存；已制作/交付须验收可再售后返。退款和返库均幂等。订单、商品归档不删除资金或库存历史；订单可恢复。
- 合包只限同用户、同团、同配送方式及同收件人姓名电话完整地址，先使用原openid分组再剥内部字段。已绑定运单或交寄的单不并入新包裹。原交易保留，店主/店员确认总应收邮费后由持久任务原路退多收差额。
- 快递100 ORDERFIRST直接取号及打印，取号不等于交寄。原业务号幂等，未知结果先核对，复打用printOld。达达询价后建单，回调不直接信任业务状态，必须认证查单。
- 核销凭证绑定唯一订单，取餐序号不是凭证。制作进度 queued/preparing/ready；核销与交寄记录操作者及时间。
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
- `.hand` 是龙藏体固定文案子集，动态商品名不使用。新增文案后运行 `node tools/build-assets.mjs --fonts-only`，只更新字体，保留店主素材。
- `hero.png`、`story.jpg` 与 `tools/logo-src/` 是已有素材；不要通过素材生成工具覆盖。其他SVG/PNG由 `tools/art/*.mjs` 生成。

## 验证与文档

```sh
npm test                                   # 内存SDK业务测试（= node --test tools/test/*.test.js），不产生真实支付或物流费用
node tools/check-frontend.cjs              # 页面交互、路由、事件及静态检查（npm run check:frontend）
npm run lint                               # ESLint（需先在根目录 npm ci）
npm run verify                             # 依次运行以上三项
node tools/build-assets.mjs --fonts-only   # 刷新固定文案字体
node tools/build-assets.mjs                # 会重新生成其他插画，需确有素材变更再运行
```

改业务后运行对应测试并检查页面路由、事件、JS/JSON与云函数接口契约；收尾运行完整测试。没有微信开发者工具或真实设备时，不能声称真机、微信支付、地图扫码、通知或打印已验证。改云函数后提醒用户上传部署。

2026-11-17部署与验证状态（保留11月16日页面验收结果）：

- 用户批准后，api、payNotify、fulfillmentWorker、logisticsNotify已部署到shiyi，云控制台逐个确认本轮更新时间与60秒超时。api触发器在控制台已存在；api及worker触发器11月16日约23:19/23:20点击上传后进度结束，无可见报错。HTTP回调入口未开通。`timerOk` 检查最近30分钟的 `counters/timer.at`，触发器存在不等于心跳健康。
- 11月17日修复前检查：api手工云端测试 `{"Type":"Timer"}` 在993ms内成功，返回 `cancelled:0`、`autoCompleted:0`、`restocked:null`、`refundsChecked:0`、`changesCancelled:0`；worker同事件在501ms内成功，返回 `processed:0`。没有订单变动、支付、退款或真实物流。手工写入的 `counters/timer.at=1794884057726` 对应11月17日10:54:17.726（北京时间），当时到11:09后仍未自动更新。
- worker近1小时平台监控有持续资源耗用、单次运行很短，不能证明履约成功或自动心跳。日志服务未开启，开通页面要求接受服务条款及付费模式，本轮未同意。
- 轻量入口诊断已补充并通过shiyi云控制台确认部署：api更新时间2026-11-17 11:58:44，fulfillmentWorker更新时间2026-11-17 12:01:26。数据库诊断api记录at=1794888961229、worker记录at=1794889021691，均为 `source=wx_trigger`、`eventType=timer`（小写）、`hasOpenid=false`，事件键为Type/TriggerName/Time/Message。
- 实际根因：平台自动定时事件为小写timer，原代码只识别大写Timer，自动事件被入口拒绝。已修复api与worker对可信wx_trigger来源小写timer的兼容，继续拒绝携带OPENID的顾客调用。修复版已用微信官方CLI `cloud functions deploy` 部署到同一shiyi环境，两函数均success=true；info查询均为Active、timeout60、Nodejs16.13。
- 成功心跳已增加，根用官方CLI再次部署api和worker到shiyi，均success=true。最终GUI确认api已部署更新时间2026-11-17 12:29:50，worker已部署更新时间12:30:02。api `counters/timer` 增加source/eventType；worker仅在api结果 `ok===true` 后更新 `counters/fulfillment-worker` 的at/source/eventType/processed，失败不刷新，避免把只进入入口误判为处理成功。入口诊断仍保留。
- 在微信开发者工具shiyi控制台完成自动持续观测：api `counters/timer.at` 从1794893409006（11月17日13:30:09.006，北京时间）更新到1794894003383（13:40:03.383）；worker `counters/fulfillment-worker.at` 从1794893461795（13:31:01.795）更新到1794894005157（13:40:05.157）。全部 `source=wx_trigger,eventType=timer`，worker两次 `processed=0`，本轮未手工触发或新建交易。自动调度与worker续跑基本验收通过；间隔观测不证明每个周期零漏跑、所有维护子任务无错误或真实物流成功（本次无待处理运单）。
- 最新根已运行完整 `node --test tools/test/`，110/110通过（206.6ms），`git diff --check`通过。前端检查22/22通过，含WXML表达式与WXSS分包引用校验。设置页实体运算符编译错误已修复，实际重编译整个后台分包无error。字体800字、261.1KB已刷新。
- 开发者工具验证：首页小logo/轮播、堂食及外卖入口与普通菜单（堂食旧托盘4件保留）；会员wallet成功、测试余额0且充值未开放；资金页空记录与模拟流水开关；核销页无效码TEST_INVALID_CODE被拒；发货页旧模拟订单读取及正式取号打印限制；旧订单详情；设置页临时添加两项/上移/移除，选择恢复0且未保存；团购分类和按钮、故事、营业分析正常，1测试单排除正式营收。
- 未新建订单或充值，未提交改单、退款、余额调整或真实支付/物流/打印。交易流程仍仅本地测试，原生地图扫码、分享发送和真机功能未验收。不要把页面读取及局部交互通过写成所有交易或物流已联调通过。

- `docs/功能规划.md`：本轮已确认范围、业务规则和单列扩展项。新功能先提案经店主确认；扩展项不自动开发。
- 11月17日用户确认新增商品标签：XP-246B USB、Windows、40×30mm，店员在订单详情手动打印。`lib/label-printing.js`＋`printBridge`为受限配对／任务桥接；`admin/label-printer/`管理配对及任务；`tools/label-printer/`为PowerShell/WinForms及.NET4.8 Windows客户端。每件剩余商品一张、模拟单加测试标记，不改资金库存履约；不确定出纸不自动重试。云数据库事务仅使用doc接口、队列存counters固定文档，勿使用事务内where查询或回写只读_id。标签版api及新增printBridge已通过官方CLI部署到shiyi，均success=true；printBridge先创建时Creating错误，等Active后重传成功。printBridge 的 `config.json` 已固定60秒；服务端出错返回503（客户端按暂时不可用重试），业务拒绝保持400/403。HTTP服务尚未开通，客户端未真实配对，Windows驱动／出纸未验收。当前完整测试126/126、前端24/24、客户端核心21项及PowerShell语法/.NET4.8编译通过。Windows包在outputs/十一的面包_标签打印_Windows_40x30.zip。字体807字、263.7KB。
- `docs/上线指南.md`：面向店主的测试、账号配置、五个云函数、触发器、HTTPS回调、隐私、发布说明及第8节数据库索引。索引清单以 `tools/indexes.json` 为准，与指南表格由 `tools/test/indexes.test.js` 校验一致；新增查询时同步加索引。业务或部署流程变更时同步。
- `docs/审计/`：2026-11-25 审计报告（money/orders/frontend/ui/code）及 `交接.md`（分支、下一步与状态，随进度更新）。审计修复已合并到 `audit/integration`，尚未部署；部署前需店主确认 `MOCK_ENVS`、开店码与 `STAFF_REFUND_LIMIT`。
