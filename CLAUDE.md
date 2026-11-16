# 十一的面包 · 微信小程序

面包店小程序：手机上传商品、堂食扫桌码点单、到店自取、邮寄（常驻商城 + 限时开团接龙）、微信支付收款。
用户（店主）不写代码，所有回复、提问、说明用**中文**，避免术语。

## 架构
- **微信云开发**（不是自建服务器）。小程序端 `miniprogram/`，云函数 `cloudfunctions/`。
- 业务全部在一个云函数 `api` 里，按 `action` 分发（`cloudfunctions/api/index.js`）：
  - `PUBLIC` 表：顾客可调；`ADMIN` 表：需 `users.role === 'admin'`。
  - `lib/catalog.js` 商品/分类/桌台/开团，`lib/orders.js` 下单/库存/支付状态/定时任务，
    `lib/admin.js` 订单处理/统计/退款/桌码/设置，`lib/pay.js` 云支付 `cloud.cloudPay`，
    `lib/notify.js` 微信订阅消息（出餐 / 自取备好 / 发货时通知顾客，失败只记日志、不影响操作）。
- `payNotify` 云函数只做转发：收到回调 → 调 `api` 的 `__payNotify` → **查单确认后**才入账（不信任回调内容）。
- 店铺上线配置集中在 `cloudfunctions/api/shop.config.js`（商户号、模拟支付开关、店员邀请码、通知模板 `NOTIFY`）。
  没商户号时 `MOCK_PAY: true` 走模拟支付；`false` 且没商户号则拒绝下单。`NOTIFY` 的模板 ID 留空则不发通知、小程序端也不弹授权。
- 邀请码防猜：`joinAdmin` 在事务里记失败次数，同一 openid 连错 5 次锁 1 小时；邀请码少于 6 位时店铺管理首页会提醒。
- 店主（`users.owner`）：第一个成为店员的人；老数据没有标记时最早加入的算店主（`ownerOf` 会补标记）。
  只有店主能移除别的店员、看/换邀请码、`transferOwner`；这几个动作在 `ADMIN` 表里，函数内部再用 `requireOwner` 检查。
  店主在手机上换的邀请码存在 `settings/secret`（不在 `getSettings()` 返回里），优先于 `shop.config.js` 里的。
- 定时触发器（每 2 分钟，`index.js` 的 `timerJob`）：取消超时未付款订单 + 每天自动补货（`settings.autoRestockTime`，当天是否补过记在
  `counters/auto-restock`）+ 写心跳 `counters/timer`（超过 30 分钟没心跳，店铺管理首页提醒触发器没上传）。
- 触发器没上传时的兜底：任何 `ADMIN` 动作执行前会调 `lazyMaintenance()`（同样做取消超时订单 + 自动补货）；
  10 分钟内有触发器心跳就跳过，否则 2 分钟最多做一次（`counters/maintenance`）。顾客的动作不会触发。
- 云函数默认超时只有 3 秒：需要读写多条数据的动作（`stats`、`restock`）要并行取数，不要一条条排队。

## 数据（云数据库集合，首次调用自动创建）
`users`(_id=openid) · `categories` · `products`(含 `skus[]`：id/name/price 分/stock null=不限/dailyStock 每日数量 null=不补货) ·
`tables`(_id 为短 ID，用作桌码 scene `t=<id>`) · `groups`(开团，`items[]` 含团购价/限量/sold) ·
`orders`(_id=orderNo；status: unpaid→paid→shipped→completed / cancelled / refunded) · `settings`(doc `shop`) · `counters`(每日取餐号)
- 订单 `type`：`dinein` 堂食 / `pickup` 到店自取 / `mail` 邮寄 / `group` 团购。堂食和自取都在店里交付：共用当日取餐号、没有邮费，
  都在「待出餐」里处理；自取多一步 `readyAt`（备好了、通知来取），取走后才 `completed`。
- 商品的售卖方式：`dinein` / `pickup` / `mail` 三个开关；老商品没有 `pickup` 字段时跟着 `dinein` 走（`catalog.canPickup`）。
- 一键补货 `restock`：把填了 `dailyStock` 的规格的 `stock` 恢复成 `dailyStock`。
- 整单退款可带 `restock: true` 把库存/团量还回去（复用 `orders.releaseStock`，记 `stockReturned`）；部分退款、`paidAfterCancel` 的单不还。
- 营业数据 `stats`：按付款时间（北京时间）分天，收入扣除退款；页面 `admin/stats` 的图表是 WXML + WXSS 画的，没有用图表库。
- 金额一律用「分」存储；前端展示用 `utils/fmt.wxs` / `utils/util.js` 的 `money()`。
- 库存/团量在下单事务里扣减，取消/超时在事务里返还。业务错误用 `bad()` 抛 `BizError`，经 `txn()` 原样回传给顾客。

## 设计风格
参考图 `docs/参考风格图.jpg`，**只参考风格，不照抄布局**：米白纸底、深棕钢笔线、天空蓝水彩、面包皮色，简约 + 手绘。
- 设计变量和通用类在 `miniprogram/app.wxss`（`.wobble` 不规则手绘边框、`.stamp` 盖章、`.hand` 手写字）。
- 首页概念是「面包店橱窗」，结算地址是「信封」，订单是「小票」，团购是「票根」，购物车叫「托盘」。
  托盘明细用 `sheet` 的 `drawer` 样式：从托盘条上方展开，底栏和托盘条都露在外面；其它贴屏幕底部的弹层用默认样式（打开时会藏起底栏）。
- 不带底栏的页面（结算、订单详情、开团、所有店铺管理页）末尾都放一个 `<home-btn />`（左侧小书签，点了回首页）；新增这类页面时记得加。
- 手写字体 `.hand` 是 **龙藏体子集**（只含代码里出现过的字），**动态文字（商品名等）不要用 `.hand`**。
  新增固定文案后要重跑 `node tools/build-assets.mjs` 重新生成子集（需先 `sh tools/fetch-fonts.sh` 下载原字体）。
- 插画全部是代码生成的 SVG（`tools/art/*.mjs`，roughjs 抖动线 + SVG 滤镜水彩），由 `tools/build-assets.mjs` 导出到 `miniprogram/images/`。

## 常用命令
```sh
node --test tools/test/          # 云函数业务逻辑测试（内存版 wx-server-sdk 替身，见 tools/test/mock-sdk.js）
node tools/build-assets.mjs      # 重新生成插画 PNG 和手写字体子集
```
- 改了云函数逻辑要补/跑测试；改了 `cloudfunctions/api` 后提醒用户在开发者工具里「上传并部署」。
- 没有微信开发者工具时无法真机预览，只能做静态检查 + 业务测试。

## 文档
- `docs/上线指南.md`：测试步骤、开通支付、发布、费用、日常运营。面向店主，改流程时同步更新。
- 测试时在「我的」页连点底部小字 5 下进入店员入口；开发版/体验版点单页可直接选桌号测试堂食。
