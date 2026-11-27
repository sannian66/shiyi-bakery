# 评审6 · UI（前端与交互体验）

- **对象**：`origin/audit/integration` @ `45d399c`（合并评审5修复后去掉两处未使用导入）；评审分支 `review/r6-ui`。
- **独立性声明**：只读了 `CLAUDE.md`、`docs/上线指南.md`、`docs/权限矩阵.md`、`docs/功能规划.md`、小程序与云函数代码、`tools/test` 下的测试工具；**没有**读 `docs/审计/` 下任何旧评审、复现、交接或报告，也没有看其他 `review/*`、`fix/*` 分支。
- **范围**：小程序各页面交互状态（加载/空/错误/防重复提交）、路由与返回、文案与金额展示一致性、手绘风格一致、包体与图片、无障碍与适配（胶囊位、安全区）、后台页可用性。
- **复现方式**：`docs/审计/评审6-UI-复现/`，node:test 用例，**用例通过 = 问题仍存在**。页面逻辑用 `tools/test/mp-harness.js` 加载，显示用 `tools/test/wxml-render.js` 按页面数据展开后断言，不对 WXML 源码做正则；P2-1、P3-1 通过 `_setup.js` 把页面的 `wx.cloud.callFunction` 直连真实云函数 `api.main`（`tools/test/mock-sdk.js` 内存库），P3-3 在 vm 里加载真实 `app.js`。
  ```sh
  node --test docs/审计/评审6-UI-复现/*.test.js
  # 单条：node --test docs/审计/评审6-UI-复现/p2-1-checkout-request-stuck.test.js
  ```

## 分级口径

| 级别 | 含义 |
| --- | --- |
| P0 | 资金损失、数据损坏、全店不可用 |
| P1 | 主流程阻断，或可被顾客利用 |
| P2 | 可能静默卡死、需人工才能发现、明显体验缺陷 |
| P3 | 一致性、提示、可维护性问题 |

## 结论摘要

| P0 | P1 | P2 | P3 | **总分** |
| --- | --- | --- | --- | --- |
| 0 | 0 | 2 | 4 | **87 / 100** |

前几轮把加载/空/错误态、支付确认中、防连点、金额口径、手写字子集与包体预算都收进了门禁，基础很扎实。本轮剩下的是两类“边角里的卡死”：弱网下建单回包丢失后结算页原地打转（P2-1），订单列表翻页请求被作废后 `loading` 不复位、后台新单轮询静默停掉（P2-2）；以及四条一致性问题。

## 一、门禁结果

| 门禁 | 命令 | 结果 |
| --- | --- | --- |
| 业务测试 | `node --test tools/test/*.test.js` | 707 通过 / 0 失败 |
| 前端检查 | `npm run check:frontend` | 126 项通过，JS 语法与 JSON 通过 |
| ESLint | `npm run lint` | 通过（无 error，warning 未超基线） |
| 循环依赖 | `npm run check:cycles` | 0 个（基线 0） |
| 格式 | `npm run format:check` | 通过（含本报告复现目录） |
| 覆盖率 | `npm run test:coverage` | 行 98.33 / 分支 88.23 / 函数 97.16，过门槛（97/86/96） |

门禁全部通过；下列问题均不在现有门禁覆盖内。

## 二、问题清单

### P2-1 结算页：建单回包丢失后，改备注/地址/取货方式再付款会一直报“同一次下单请求内容不一致”，已建的单顾客找不到

- **位置**：`miniprogram/pages/checkout/checkout.js:411`（`onRemark`）、`:373`（`onShipInput`）、`:334`（`chooseFulfillment`）、`:343`（`chooseAddress`）、`chooseShipLocation`/`useWechatAddress` 都不换 `this.token`；只有托盘变化（:189）、自取时间/电话（:398/:403/:408）、QUOTE_CHANGED（:531）会换。服务端 `cloudfunctions/api/lib/orders.js:414` 对同一 requestId 内容不一致报 `REQUEST_CHANGED`，前端没有专门处理（`placeOrder` 只认 `QUOTE_CHANGED`）。
- **证据**：`p2-1-checkout-request-stuck.test.js`
  - 「回包丢失后改备注再付款…」：真实 `createOrder` 已在内存库建单（unpaid），客户端收到超时 → 顾客补一句备注后连点 3 次付款，3 次都是“同一次下单请求内容不一致”，始终不跳订单页；库里那张单没有备注、占着库存直到超时取消。
  - 「根因…」：改备注、跑腿门牌、切换取货方式后 `p.token` 不变。
- **影响**：弱网下云函数已执行、回包丢失是常见情况（提示文案就是“网络不太好，请重试”）。顾客按提示重试前顺手改了备注或地址，就会卡死在结算页，提示语也不说怎么办；只能自己退出去“订单”里找那张未付款单。多数顾客会以为没下成、重新挑一遍，留下一张占库存的孤儿未付款单（店里看到两张）。
- **修复建议**：
  1. 所有进入 `payload()` 的字段（备注、地址/门牌/定位、取货方式、桌码、团购模式）变化时都 `this.token = requestId()`，与托盘、自取时间同口径（可在 `payload()` 里算一个签名，与上次提交的签名不同就换号）。
  2. 前端识别 `REQUEST_CHANGED`：弹窗说明“刚才那次下单其实已经成功，可去订单里付款”，提供“查看原单 / 按当前内容重新下单（换新号）”。最好服务端在 `REQUEST_CHANGED` 的 `data` 里带回原单号，前端可直接 `redirectTo` 订单页。

### P2-2 订单列表：翻页请求被作废后 `loading` 永远为 true，后台新单轮询与“加载更多”静默停止

- **位置**：`miniprogram/admin/orders/orders.js:47-51`（`onHide` 递增 `fetchSeq` 作废进行中的请求）、`:77-90`（`fetch` 遇到序号不符直接 `return`，不复位 `loading`）、`:116`（`refreshLoaded` 也递增 `fetchSeq`，且从不设置 `loading`）、`:164`（`checkNew` 开头 `if (this.data.loading || this.polling) return`）。顾客端 `miniprogram/pages/orders/orders.js:23-24`、`:64` 同一写法。
- **证据**：`p2-2-admin-orders-loading-stuck.test.js`
  - 「后台：翻页请求被 onHide 作废后返回…」：列表翻到第 2 页、第 3 页请求在路上时店员点进订单，返回后 `loading === true`；随后 65 秒内来了新堂食单，20 秒轮询一次也没发出，新单没震动/提示音；触底也不再加载。
  - 「顾客端“我的订单”…」：第 3 页请求未回时进详情再返回，`refreshLoaded` 作废该请求，`loading` 卡住，列表停在 40 条、既不加载也不显示“没有更多了”。
- **影响**：后台“待出餐/待配送”的自动刷新与新单提醒是忙时的主要提醒手段，卡住后页面看起来一切正常（没有加载提示、没有错误条），只有店员手动下拉刷新才会恢复，属于静默失效。顾客端表现为翻不到更早的订单。
- **修复建议**：凡是作废请求的地方（`onHide`、`refreshLoaded`、切 tab）同时复位 `loading: false`；或在 `fetch` 的作废分支里 `if (seq !== this.fetchSeq) { if (!this.inflight()) this.setData({ loading: false }); return; }`。`checkNew` 不要只靠 `data.loading` 判断，改用独立的 in-flight 计数。补一条“作废后 loading 复位、轮询继续”的回归用例。

### P3-1 结算小票：商品行用托盘里的旧单价，“商品/合计”用服务端报价，改价后加起来对不上

- **位置**：`miniprogram/pages/checkout/checkout.wxml:127`（`¥{{f.money(item.price * item.qty)}}`，`lines` 来自本地托盘）；`checkoutQuote` 已在 `items[]` 里返回各行新单价（`cloudfunctions/api/lib/orders.js` `bill()`），`applyQuote` 没用它。
- **证据**：`p3-1-checkout-line-price.test.js`「店员改价后回到结算页…」：顾客停在结算页时店员把海盐卷从 12 改到 15，回到前台重新报价后小票行仍是“¥12”，下面“商品 ¥15”、合计 ¥15。QUOTE_CHANGED 返回新报价的路径同理。
- **影响**：付款页上金额自相矛盾，顾客会怀疑多收钱；与评审5定下的“小票逐行相加 = 订单金额”口径不一致（订单详情已按此口径修好）。
- **修复建议**：有报价时小票行改用 `quote.items` 的 `goodsAmount`（或 `price×qty`），并用新单价回写托盘（`cart.sync` 的价格同步），没报价时再用托盘价。

### P3-2 订单详情到店卡片：没设定位也写“· 导航 ›”并当按钮；首页地址行同样无定位也当按钮

- **位置**：`miniprogram/pages/order/order.wxml:50`（整卡 `aria-role="button"`、`hover-class="tap-hover"`）、`:56`（`{{o.pickupTimeText || shop.hours}} · 导航 ›` 写死）；`miniprogram/pages/index/index.wxml:123`（地址行无论有无定位都是按钮、有按下效果）。评审5-UI P3-5 只改了结算页与“我的”。
- **证据**：`p3-2-order-map-row.test.js`
  - 「订单详情：店铺没设定位…」：设置只有地址时，卡片仍是按钮、文案以“尽快来取 · 导航 ›”结尾，点了无反应；堂食单没有自取时间和营业时间时一行只剩“· 导航 ›”。
  - 「首页店铺小票…」：无定位时地址行仍 `aria-role=button`、`hover-class=tap-hover`。
- **影响**：读屏用户听到“按钮”点了没反应；视觉上出现孤立的“· ”和假链接，四处同类卡片口径不一。
- **修复建议**：照结算页写法——`settings.latitude` 有值才写“导航 ›”、才给 `aria-role="button"`/按下效果；时间与营业时间都没有时不输出前导“ · ”。首页地址行同样按 `latitude` 切换 role 与 hover-class。

### P3-3 冷启动登录失败的重试窗口里，`ensureLogin()` 立即返回已失败的那次：页面拿 `settings=null` 渲染，重试成功后也不更新，测试模式横幅不出现

- **位置**：`miniprogram/app.js:87-88`（`loginTimer` 存在时返回旧的 `this.ready`，它已经以 `null` 结束）；`miniprogram/components/mock-banner/mock-banner.js:24`（挂在旧的 `app.ready` 上，重试成功不会再刷新）；首页 `pages/index/index.js` 的 `onShow` 与每秒 `tick` 只用页面里的 `settings`。
- **证据**：`p3-3-login-retry-window.test.js`
  - 「重试窗口内 ensureLogin 立即以“未登录”结束…」：vm 里加载真实 `app.js`，首次登录超时后调用 `ensureLogin()`，立刻以 `null` 结束，此时 `settings=null`、`mockPay=false`；1 秒后重试成功才有设置与 `mockPay=true`。
  - 「后果：首页…」：首页以 `settings=null` 渲染后，重试成功拿到“临时暂停”，5 秒内两扇门仍显示营业。
- **影响**：弱网冷启动时，首页门状态、店铺电话/地址、“我的”里的店员入口、测试环境的“测试模式”横幅都可能错到顾客切走再回来为止；结算与下单以服务端为准，不会错单，所以记 P3。
- **修复建议**：`ensureLogin` 在重试排队时返回一个“等到下一次登录有结果”的 Promise（或直接清掉定时器立即重试）；登录成功后广播（如 `app.onLogin(cb)` / 事件），首页、“我的”、`mock-banner` 订阅后刷新。

### P3-4 后台商品列表“快速改库存”：自由文本输入用 `parseInt`，“12个”“3.5”“1O”被悄悄截成 12/3/1 保存

- **位置**：`miniprogram/admin/products/products.js:93`（`parseInt(v, 10)`，弹窗 `editable` 是普通文本键盘）。
- **证据**：`p3-4-quick-stock-parse.test.js` 三条：输入“12个”“3.5”“1O”时都没拦下，直接以 12、3、1 调 `adjustProductStock`，没有任何格式提示。
- **影响**：每天出炉后高频使用的入口，库存被静默改错，少卖或超卖要等顾客/店员发现。金额输入已统一走 `parseYuan` 严格校验，库存还没有。
- **修复建议**：只接受 `^\d+$`（去首尾空格），否则提示“请输入整数”；商品编辑页、团购编辑页的数量输入（`parseInt(...) || 0`）一并用同一个严格解析函数。

## 三、做得好的地方

- 页面状态完整：骨架/空态/错误态与“刷新失败保留旧数据 + 可点重试条”在顾客端与后台几乎全覆盖，序号防乱序、`hidden` 防泄漏定时器的写法统一。
- 支付链路稳：支付确认中低频查单、超时等关单禁付、充值确认中跨页面保留、QUOTE_CHANGED 弹窗确认新金额，`api.call` 的 loading/toast 互斥问题已根治。
- 后台高风险操作都有二次确认、`askOnce` 防双弹框、busy 守卫与请求号（退款、改单、调余额、退本金、批量取号）。
- 门禁实用：手写字子集收字、包体与图标像素预算、emoji/读屏名称检查、`wxml-render` + `mp-harness` 让显示类回归可以按数据断言。
- 适配：底栏/底部操作条/弹层统一 `env(safe-area-inset-bottom)`，首页按胶囊位计算右侧留白，自定义底栏在弹层打开时自动隐藏。

## 四、分项评分

| 分项 | 权重 | 得分 | 说明 |
| --- | --- | --- | --- |
| 交互状态与防重复提交 | 25% | 80 | P2-1、P2-2 |
| 路由与返回 | 10% | 95 | 防连点、页栈兜底、无上一页回退都已到位 |
| 文案与金额展示一致 | 20% | 86 | P3-1、P3-2 |
| 手绘风格一致 | 10% | 95 | 门禁覆盖 emoji、手写字子集；未见新偏离 |
| 包体与图片 | 10% | 97 | 预算与像素门禁通过，列表用缩略图懒加载 |
| 无障碍与适配 | 10% | 90 | P3-2（假按钮）、P3-3（横幅缺失） |
| 后台页可用性 | 15% | 82 | P2-2、P3-4 |

加权：0.25×80 + 0.10×95 + 0.20×86 + 0.10×95 + 0.10×97 + 0.10×90 + 0.15×82 = 20 + 9.5 + 17.2 + 9.5 + 9.7 + 9 + 12.3 = **87.2 → 87 / 100**。

> 说明：没有微信开发者工具与真机，以上结论来自逻辑层模拟与 WXML 数据展开；真机布局、胶囊遮挡与读屏朗读效果未实测。
