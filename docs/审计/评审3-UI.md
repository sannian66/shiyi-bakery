# 评审3 · UI 与前端体验（独立评审）

- 对象：微信小程序「十一的面包」`miniprogram/`（顾客页 10 个、后台页 16 个、组件 10 个、custom-tab-bar）
- 代码版本：`wt/review` detached `51fc209`（合并 fix/ui4），只读，未修改、未提交
- 依据：`CLAUDE.md` 设计与前端规范、`docs/参考风格图.jpg`；未读 `docs/审计/` 下任何旧报告或交接文档
- 方法：逐文件静态审读 WXML/WXSS/JS；运行 `node tools/check-frontend.cjs`（**94 项全部通过，JS 语法与 JSON 全部通过**）；用 Node 桩环境模拟了订单详情页倒计时到期的行为（见 P1-1）；用脚本核算了关键配色对比度和包内图片尺寸。
- **局限：没有微信开发者工具和真机。** 渲染、安全区、字体回退、支付弹窗、扫码、订阅消息、读屏朗读都没有实际验证。下面关于视觉和交互的结论来自代码推断，需要在开发者工具和至少一台 iOS、一台 Android 真机上复核。

---

## 总分：**84 / 100**（商业级交付标准，90 分可上线）

现在离可上线还有一段距离，主要差在一个 P1 和几处 P2：

- **P1**：订单详情页在付款或补款倒计时归零后，会进入一个停不下来的请求循环。
- **P2**：支付结果确认、结算入口防连点、余额调整确认、首页布局跳动、团购详情图片体积。

除此之外，三态处理、金额格式统一、读屏语义、设计令牌、定时器管理都做得很扎实，看得出已经过多轮打磨。

| 分项 | 权重 | 得分 | 说明 |
|---|---|---|---|
| 加载 / 空 / 错误三态互斥，无 ¥0 假数据 | 15% | 91 | 几乎所有页面都把骨架、失败重试、空态分开处理，已有数据时刷新失败只给轻提示。余额读取失败时不显示 ¥0。 |
| 支付流程（取消 / 失败 / 超时 / 改价） | 15% | 76 | 取消、失败、报价变更都处理得不错。但到期后会无限请求（P1），确认中的订单不轮询（P2）。 |
| 防连点与二次确认 | 10% | 85 | 后台推进按钮有 busyIds 和 busy 守卫，危险操作有确认。结算入口跳转没有防连点，余额调整缺金额确认。 |
| 无障碍（aria、对比度、热区） | 12% | 85 | aria-role、label 覆盖面很广，热区用伪元素补到 88rpx，文字颜色令牌按 AA 校过。还有几处低于 4.5:1，另有自动轮播、细柱图热区等问题。 |
| 文案一致性 | 8% | 84 | 同一个支付选项在两页叫法不同；“店家”和“店铺”混用；负数金额写法不统一。 |
| 布局、溢出与安全区 | 10% | 87 | 长串可断行，底栏、托盘、抽屉都由令牌推算位置，安全区处理到位。首页数据到达后主按钮会被推下去；回首页书签会压住内容边。 |
| 图片尺寸与包体 | 10% | 80 | 列表已经用小图、中图。团购详情商品图仍取原图；图标 320px 偏大；后台提示音在主包；352KB 字体 JS 在主包。 |
| 性能（setData 粒度、定时器） | 10% | 78 | 倒计时只提交变化的字段，页面隐藏时停定时器，请求有序号守卫，这些都很好。P1 的请求循环让这一项被严重扣分。 |
| 与设计风格一致 | 10% | 88 | 米白纸、钢笔线、水彩、牛皮纸价签、小票锯齿、票根这些风格元素都在。后台混用 ⚠ ☎ 等 emoji 和原生 button 样式，略显出戏。 |
| **加权合计** | | **≈84** | |

---

## P0（阻断上线）

无。

---

## P1（上线前必须修）

### P1-1 订单详情：付款或补款倒计时归零后，前端进入无限请求循环

- **位置**：`miniprogram/pages/order/order.js:39`、`:57`、`:58`
- **原因**：
  1. `load()` 每次结束都会同步调用 `this.tick()`（第 39 行）。
  2. `tick()` 只要发现 `o.status === 'unpaid'` 且 `expireAt` 已过，就执行 `stopTimer()` 再调 `this.load()`（第 57 行）。
  3. 服务端读订单接口 `orderDetail`（`cloudfunctions/api/lib/orders.js:421`）不会顺手把过期单取消，取消要等每 2 分钟一次的维护任务；查单失败时还会退避 5 分钟。
  4. 在这段时间里，服务端一直返回 `unpaid`，于是 `load → tick → load …` 按网络往返速度一直跑下去。每轮还会额外读一次 `wallet`。
  5. 改单补款 `pendingChange.expireAt` 到期（第 58 行）是同样的路径。
- **模拟结果**：用 Node 桩环境（接口固定返回已过期的 unpaid 单，每次延迟 50ms），**3 秒内调用了 `order` 30 次、`wallet` 30 次**。真机网络往返约 200ms 时，大约每秒 5 次、每分钟 300 次以上。顾客停在这个页面几分钟，就会产生上千次云函数调用，同时持续耗电，并且一直重复 setData。页面上一直显示“00:00 后自动取消”，“去付款”按钮仍然可点。
- **修复建议**：
  - 到期后只刷新一次，然后改为低频轮询（例如每 10–15 秒一次，最多 N 次）。同时在界面上把状态改成“已超时，正在关闭订单”，并禁用“去付款”。
  - 具体可以加一个标记，例如 `this.expiredReloaded`：到期后第一次 `load()`，之后 tick 不再立即重载，交给 `poll()`。
  - 也可以在后端 `orderDetail` 发现过期 unpaid 单时按需关单，或至少返回 `expired: true`，前端据此停止重载。
  - 补一条 check-frontend 用例：已过期、服务端仍返回 unpaid 时，N 秒内的请求次数不超过 2。

---

## P2（强烈建议上线前修）

### P2-1 支付后“确认中”的订单不会自动刷新，顾客看到的仍是“待付款 / 去付款”

- **位置**：`utils/pay.js:9`、`pages/order/order.js:59`、`pages/checkout/checkout.js:207-218`
- **原因**：微信支付成功后，如果 `confirmPay` 没确认到（网络慢、回调还没到），会提示“正在确认支付，请稍后刷新”，然后跳到订单详情，而且不带 `fresh=1`。可是详情页的 tick 只在 `o.status !== 'unpaid'` 时才轮询（第 59 行），所以待付款单永远不会自动刷新。已经付了钱的顾客会看到“待付款 + 倒计时 + 去付款”，容易重复点支付，或者以为扣了钱却没下单。
- **修复建议**：
  - 跳转时带上 `paying=1`（或者把“刚发起支付”的标记存到本地）。
  - 详情页据此显示“支付确认中…”，“去付款”暂时置灰。
  - 每 3 秒查一次 `order`（或调 `confirmPay`），最多约 60 秒。超时后再恢复“去付款”，并说明“如已扣款请勿重复支付，可联系店家”。

### P2-2 进入结算页没有防连点，可能打开两个结算页并重复下单

- **位置**：`pages/menu/menu.js:295`（`checkout()`）、`pages/group/group.js:75`（`join()`），以及 `utils/util.js` 的 `navigate()`
- **原因**：快速双击“去结算”或“我要接龙”，会连续 `navigateTo` 两次。两个结算页各自在 onLoad 时读了一份托盘，各有各的 requestId。第一页下单后会清空托盘，但返回后第二页的 `lines` 还留在内存里，仍然可以报价、下单、付款，形成重复订单。
- **修复建议**：
  - 在 `navigate()` 里加 500–800ms 的全局节流（同一个 url 在短时间内忽略重复调用）。
  - 或者在 checkout 的 onShow 里检查托盘是否已被清空、和 `lines` 不一致；如果是，就给空态或回到菜单。
  - 订单列表的 `open` 等跳转也建议走同一个节流。

### P2-3 店主“调整余额”没有最终的金额确认

- **位置**：`admin/finance/finance.js:67` 起（`adjust()`）
- **原因**：现在的流程是：输入金额 → 输入原因 → 直接提交 `adjustBalance`。中途没有一步把“对谁、加或减多少”完整展示出来再确认。正负号一旦输反（比如把 −50 输成 50），就直接动了顾客余额。这个函数也没有 `busy` 守卫，连点会弹出多层输入框（requestId 能防止重复入账，但交互上仍然混乱）。
- **修复建议**：
  - 提交前加一步确认：“给【顾客昵称】增加 / 扣减 ¥X，原因：…？”，确认按钮用警示色。
  - 函数开头加 `if (this.data.busy) return`，执行期间 `busy=true`。

### P2-4 首页特色商品晚到时把两扇主入口门推下去，可能点错

- **位置**：`pages/index/index.wxml:18-45`（hero-wrap）、`:77`（doors）；`pages/index/index.js` 的 `load()`
- **原因**：首屏只有日期，`home` 接口返回后才插入大约 560rpx 高的“特色商品”轮播和“正在开团”票根。“进店坐坐 / 外卖跑腿”会被整体推到下面。弱网下顾客正要点门时内容跳动，可能误点进商品详情。首页在数据到达前也没有任何骨架。
- **修复建议**：
  - 首次加载时给 hero 区一个固定高度的骨架（`.skel`，高度和 `.feature-swiper` 一致），数据到达后如果没有商品再收起。
  - 或者把两扇门放到 hero 之上，或固定在首屏位置。

### P2-5 团购详情页商品图用原图，流量大、滚动卡

- **位置**：`pages/group/group.wxml:41`（`it-img`，190rpx 方图却用 `f.img(item.image)` 加载原图）、`:11`（封面直接用 `g.cover` 原图）
- **原因**：上传时原图压到 1280px 宽，同时已经另存了 360px 小图和 750px 中图（`utils/upload.js`）。可是团购详情的商品列表每一项仍然加载 1280px 原图，一个团有 10–20 款时首屏要拉几 MB，而且没有 `lazy-load`。
- **修复建议**：商品图改成 `f.thumb(item.image)` 并加 `lazy-load`，封面改成 `f.cover(g.cover)`。点按预览时仍然传原图 url（现在的 `data-src` 已经是原图，不用改）。

---

## P3（建议优化）

| # | 位置 | 问题 | 建议 |
|---|---|---|---|
| P3-1 | `pages/checkout/checkout.wxml:157` vs `pages/order/order.wxml:109` | 同一个支付选项，结算页叫“余额支付整单”，订单页叫“足额余额支付” | 统一成“余额支付（整单）” |
| P3-2 | `pages/member/member.wxml:46`、`pages/checkout/checkout.wxml:161`、`pages/order/order.wxml:49` 等 | “联系店铺 / 联系店家 / 请联系店铺”混用 | 统一为“联系店家”，与 contact-sheet 标题一致 |
| P3-3 | `utils/fmt.wxs` 的 `money()`；`admin/finance/finance.wxml:41-43`；`pages/member/member.js:13`；`admin/finance/finance.js:50` | 负数金额显示成“¥-12.5”；余额明细“+12.5”不带 ¥，和别处写法不一致 | 负数统一写成“-¥12.5”，增减写成“+¥12.5 / -¥12.5” |
| P3-4 | `app.wxss:232` `.btn.pending{opacity:.55}` | “确认并付款”在报价未就绪时整体降到 55% 透明度，文字对比度约 3.4:1（低于 AA），看起来像禁用，其实可以点 | 改用虚线描边或浅底，文字保持 ≥4.5:1；或在旁边写“还差…” |
| P3-5 | `--muted`(#776a5b) 用在 `--paper-2`(#efe7d9) 上 | 对比度 4.28:1，低于 4.5（例如纸底 2 色区块里的说明文字） | 浅底上用 `--ink-2`，或把 paper-2 区域的说明色压深一档 |
| P3-6 | `pages/index/index.wxml:26` | 特色商品多于一项时自动轮播，没有暂停入口，读屏用户和动作敏感用户不友好 | 读屏开启或用户触摸后停止 autoplay；或者干脆不自动轮播（CLAUDE 只要求单项不轮换） |
| P3-7 | `admin/stats/stats.wxss:25` `.col` | 近 30 天时每根柱子只有约 20rpx 宽，可点区域太小 | 30 天模式下用整块图表的触摸坐标换算日期，或者把明细表默认展开 |
| P3-8 | `components/home-btn/home-btn.wxss:12` | 回首页书签宽 54rpx，可点区域向右扩到 88rpx，而页面边距只有 32rpx（卡片内容起点约 64rpx），会盖住卡片左边并抢走点击（注释说“不压内容”，与实际不符） | 可点区域只向上下扩；或在无底栏页面给内容加 `padding-left` |
| P3-9 | `pages/menu/menu.wxml:54`、`admin/settings/settings.wxml:67` | `wx:key="si"` 会取 `item.si`（不存在），开发者工具报重复 key 警告，diff 也会退化 | 菜单分区改成 `wx:key="index"`（或给 section 加 `key: cat._id` 再用 `wx:key="key"`）；营业时段改成 `wx:key="index"` |
| P3-10 | `pages/menu/menu.js` `tapCat` | 再次点同一个分类时 `scrollInto` 值不变，不会滚回去 | 先置空再 nextTick 设值；`lockScroll` 的 setTimeout 在 onUnload 时清掉 |
| P3-11 | `pages/menu/menu.wxml:133-134` | 商品没有图时用占位图，但仍然可点“查看大图”，预览的是空列表 | 没有图片时去掉 `bindtap` 和 aria-label |
| P3-12 | `pages/group/group.wxml:41` | 每张商品图的 aria-label 都是“查看大图”，读屏分不清是哪一款 | 改成 “{{item.name}}，查看大图” |
| P3-13 | `pages/checkout/checkout.js:207-218` | 托盘在付款前就清空了：取消付款后再取消订单，托盘回不来；服务端金额与报价不一致时弹窗文案“继续下单 / 再看看”，但订单其实已经建好 | 付款成功后再清托盘，或在取消订单时提示可“再来一单”；弹窗改成“订单金额已更新为 ¥X，继续付款吗？” |
| P3-14 | `pages/checkout/checkout.wxml:130,165` | 报价失败时“合计”回落成商品价，配送费显示“待核对”，合计看上去像最终价 | 报价不可用时合计显示“—”或“待核对” |
| P3-15 | `pages/checkout/checkout.wxml:71` | 自取联系电话“选填”，但填了不足 11 位也不提示 | 和跑腿手机号一样：有值但不是 11 位时显示“需11位” |
| P3-16 | `admin/orders/orders.js` `onShow` | 后台订单列表每次从详情返回都 `reload()`，分页回到第 1 页（顾客端已经修过） | 复用顾客端 `refreshLoaded` 的做法 |
| P3-17 | `admin/orders/orders.wxml:8` | 只在“待出餐”页提示“每 20 秒自动刷新”，“待配送”页其实也在轮询 | 两个 tab 都显示 |
| P3-18 | `admin/order/order.js:52`（ship）、`:142`（remove） | 单号为空时点“确认已经交寄”没有任何反馈；归档后 `navigateBack`，如果是从分享或扫码直接进入的，返回会失败 | 给 toast；返回失败时 `redirectTo` 订单列表 |
| P3-19 | `admin/order/order.js` `openChange` | 候选商品加载失败后显示“没有可选商品”，属于假空态 | 失败时显示错误和重试 |
| P3-20 | `admin/finance/finance.js` `load()` | 每次 onShow 都带全屏 loading 遮罩“读取流水”，并重新调一次 `login` | 首次之后改成静默刷新；login 结果缓存 |
| P3-21 | `admin/settings/settings.wxml:90,189-191` | 暂停恢复的时间 picker 不是 picker-box 样式；会员等级两个输入框只有 placeholder，没有标签 | 统一用 picker-box；加 field-label 或 aria-label |
| P3-22 | `admin/settings/settings.js:205-206` | 满减档“减 ≥ 满”、配送档 <100 米这类无效输入保存时被静默丢掉 | 保存前提示具体是哪一档无效 |
| P3-23 | `admin/group-edit/` | 编辑团购没有“未保存离开”提醒（商品编辑和店铺设置都有） | 同样接入 `enableAlertBeforeUnload` |
| P3-24 | 后台各页（`admin/index/index.wxml:4-15`、`admin/order/order.wxml:23,29`） | 用 ⚠ ☎ 等 emoji 和原生 button 样式（settings 的 hero-action），和手绘风格不统一 | 换成手绘图标或 `.stamp` 和文字 |
| P3-25 | `images/*.png` | 18 个图标都是 320×320（每个 11–30KB），实际显示最大 92rpx（约 138px@3x）；`home.png` 24KB 只显示 38rpx | 导出 192px 并做 pngquant，预计主包能省 150KB 以上 |
| P3-26 | `sounds/new-order.wav`（14KB） | 只有后台用，却放在主包 | 移到 `admin/` 分包 |
| P3-27 | `styles/hand-font.js`（352KB） | Data URL 字体以 JS 形式放在主包，启动时 require，有解析开销；基础库低于 3.7.9 时 Android 没有楷体回退（`"Kaiti SC","STKaiti"` 只在 iOS 有） | 尽快填 `config.HAND_FONT_URL`（CDN woff）；回退字体栈补一个 Android 上常见的衬线字体 |
| P3-28 | `pages/order/order.wxml:47` | 核销二维码用缓存的 fileID，云端文件被清理后图片裂开且没有 binderror | 加 `binderror` 清缓存并重新生成 |
| P3-29 | `components/contact-sheet/contact-sheet.js` | `makePhoneCall` 没有 fail 处理 | 加空 fail，或复制号码的兜底 |
| P3-30 | `pages/checkout/checkout.wxml:167` | 第一份报价返回前，底栏提示是空白的 warn 色行 | 初始显示“正在核对费用…” |

---

## 做得好的地方（保留）

- **三态**：menu、orders、order、member、checkout、admin 下各页都区分了首次加载骨架、无数据时的失败重试、有数据时刷新失败的轻提示条，并且和空态互斥。资金页、余额、后台首页都不会出现 ¥0 或“0 单”的假数据。
- **支付**：结算页的报价指纹和 `QUOTE_CHANGED` 弹窗都有处理；取消、失败、出错都离开结算页进入详情，避免重复下单；余额不足时禁用余额支付并引导充值；requestId 防重。
- **防连点**：后台列表的 busyIds、详情页的 busy、`busyRun`，还有“已出餐”、退款、截团、暂停接单的二次确认，都很完整。
- **性能**：首页和团列表的倒计时只提交变化的路径；页面隐藏时停所有定时器；请求有代次号或序号，丢弃过期响应；订单列表返回时保留分页。
- **无障碍**：stepper、托盘、tab、radio、sheet 对话框都有语义；装饰图片 aria-hidden；热区用伪元素补到 88rpx；文字颜色令牌注明了对比度。
- **设计**：令牌化做得彻底（字号、间距、颜色、布局常量）；托盘抽屉、小票锯齿、票根、盖章、牛皮纸价签都保持了参考图的手绘纸感；动态文字不用手写字体子集。

---

## 达到 90 还差什么（按收益排序）

1. **修 P1-1**（倒计时到期循环）：这一项是性能和支付分项的主要扣分来源，约 +3 分。
2. **修 P2-1**（支付确认中轮询和状态文案）和 **P2-2**（结算入口防连点 / 过期结算页自检）：约 +2 分。
3. **修 P2-3**（余额调整最终确认）、**P2-4**（首页 hero 骨架或占位）、**P2-5**（团购详情用小图）：约 +2 分。
4. 顺手修掉 P3-1 到 P3-5（文案统一、负数金额、待付款按钮对比度）：约 +1 分。
5. **真机验收**：在开发者工具和 iOS、Android 各一台真机上跑一遍核心路径，结果写进 `docs/部署记录.md`。核心路径包括：扫桌码点单、外卖跑腿、团购邮寄、取消支付、支付成功但回调延迟、付款倒计时到期、余额支付、改单补款、读屏朗读。没有真机记录，“可上线”结论无法成立。

完成 1–4 后，静态评审预计在 91–92 分；第 5 项是上线前的必要条件，不计分。

---

## 附：P1-1 复现脚本（Node 桩环境，不需要微信）

```js
// 保存为 /tmp/sim/run.js，node 运行；path 指向 miniprogram/
const path = '<repo>/miniprogram/';
let calls = {};
global.wx = { cloud: { callFunction: async ({ data }) => { calls[data.action] = (calls[data.action] || 0) + 1; await new Promise((r) => setTimeout(r, 50));
  if (data.action === 'order') return { result: { ok: true, data: { _id: 'o1', status: 'unpaid', expireAt: Date.now() - 1000, items: [], total: 100 } } };
  if (data.action === 'wallet') return { result: { ok: true, data: { availableBalance: 0 } } };
  return { result: { ok: true, data: {} } }; } },
  showToast() {}, showLoading() {}, hideLoading() {}, getStorageSync() { return ''; }, setStorageSync() {} };
global.getApp = () => ({ ensureLogin: async () => {}, globalData: { settings: {} } });
let page; global.Page = (o) => { page = o; };
require(path + 'pages/order/order.js');
page.data = JSON.parse(JSON.stringify(page.data)); page.setData = function (p) { Object.assign(this.data, p); };
page.onLoad({ id: 'o1' }); page.onShow();
setTimeout(() => { console.log('calls in 3s:', calls); page.onUnload(); process.exit(0); }, 3000);
// 实测输出：calls in 3s: { order: 30, wallet: 30 }
```
