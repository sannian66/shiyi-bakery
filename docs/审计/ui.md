# 十一的面包 · 小程序 UI/UX 设计审计

- 审计对象：`/workspace/projects/2c1c2c04-3d62-4dd3-959e-15b14a67edea/shiyi-bakery/miniprogram`（只读，未修改仓库）
- 审计日期：2026-11-25
- 范围：`app.wxss`、`styles/`、`pages/*`、`admin/*`、`components/*`、`custom-tab-bar`，以及 `images/` 下的全部图片
- 参考：`CLAUDE.md`「设计与前端」一节，`docs/参考风格图.jpg`

## 0. 方法与限制

- 逐个阅读了 35 个 WXML 和 37 个 WXSS（`font.wxss` 是字体 base64，不计入），以及关键页面的 JS（加载、错误、确认弹窗相关逻辑）。
- 用 node 脚本做了静态统计，脚本放在 `/workspace/work/audit/`：
  - `wxss-stats.cjs` → `wxss-stats.txt`：颜色、字号、行高、间距、圆角各有多少种，内联 style 数量，超长 WXML 行，switch 缺品牌色
  - `contrast.cjs`：按 WCAG 2.x 公式算对比度
  - `dead-css.cjs`：找出页面 WXSS 里有、WXML 里没用到的类
- 用 `read_file` 看了参考图，并把 `images/` 拼成一张总览图 `/workspace/work/audit/images-contact.png` 来看。
- **没有做的事**：没有微信开发者工具，也没有真机。环境里没有 playwright 或 Chromium，所以 WXML 没有做近似渲染。下文所有布局判断（遮挡、热区、安全区）都是按 WXSS 数值算出来的，没有截图验证。涉及基础库默认样式的结论（U9），需要在开发者工具里确认一下。
- 行号对应审计时的文件。很多 WXML 是整段压成一行的（见 U28），这时行号指向那一长行。

## 1. 必须保留的品牌风格（所有修改方案都遵守）

米白纸底 `--paper #f6f1e8`；深棕钢笔线 `--ink #2f2a26` 加 3rpx 不规则圆角描边（`.wobble`/`.wobble-2`）；天空蓝水彩 `--sky #bcd6ee`（底栏选中的晕染、标题下的高光）；面包皮色和牛皮纸价签（`price tag`）；盖章 `.stamp`；龙藏体手写字 `.hand`，只用于固定文案；小票锯齿边、团购票根、购物车托盘条与抽屉、结算信封；纯文字手写底栏（与参考图一致）；所有无底栏页面都放 `<home-btn />` 书签。下面的方案只调整数值、状态和结构，不换风格。

---

## 2. 问题清单

严重度：**P1** 影响关键路径、可读性或可用性，应优先修；**P2** 明显体验或一致性问题；**P3** 打磨与可维护性。

### U1 · P1 · 后台三页没有页面水平边距，内容贴住屏幕边
- 文件：`admin/verification/verification.wxml:1-5,23`、`admin/label-printer/label-printer.wxml:1-2,31`、`admin/fulfillment/fulfillment.wxml:2-3,54,66`；对应 WXSS 都没有定义 `.page`（全局也没有）。
- 问题：标题「到店核销」、「扫顾客核销码」整宽按钮、手输核销码输入框、「待到店订单 / 刷新」、「标签任务记录」、发货页的标题、快递/跑腿切换和「一键取号并打印面单」按钮，都是 0 边距贴着屏幕边。中间夹着的 `.card` 却有 32rpx 外边距，左边缘对不齐。左侧固定的 `home-btn`（宽 54rpx）还会盖住贴边的文字。这三页正是店员高频使用的页面。
- 修改：在 `admin/admin.wxss` 里统一加，三个页面就不用再各写一遍：
```css
/* admin.wxss：后台「整页流式」页面的统一外边距 */
.adm-page { padding: 24rpx 32rpx calc(48rpx + env(safe-area-inset-bottom)); }
.adm-page .card,
.adm-page .adm-section { margin-left: 0; margin-right: 0; }
.adm-page .card { margin-top: 24rpx; margin-bottom: 24rpx; }
```
```html
<!-- verification.wxml / label-printer.wxml / fulfillment.wxml 根节点 -->
<view class="page adm-page"> … </view>
```

### U2 · P1 · 加购步进器 +/− 只有 52rpx，是加购主操作
- 文件：`components/stepper/stepper.wxss:2-6`；在 `pages/menu/menu.wxml:44,78,112`、`pages/group/group.wxml:33` 使用。
- 问题：+/− 是 52×52rpx（375 宽屏上约 26pt），低于 88rpx（44pt）。菜单列表、托盘抽屉、团购接龙都靠它，误触和点不中会直接影响加购。
- 修改：手绘圆圈保持 52rpx 不变，用伪元素把可点区域扩到 88rpx，不改变布局：
```css
.b { position: relative; /* 其余保持 */ }
.b::after { content: ''; position: absolute; left: -18rpx; right: -18rpx; top: -18rpx; bottom: -18rpx; }
.n { min-width: 60rpx; } /* 让两侧扩展区不重叠：60 > 18×2 */
```

### U3 · P1 · 结算底栏不显示应付金额
- 文件：`pages/checkout/checkout.wxml:15`（`.bottom-bar` 只有「正在核对费用… / 费用已确认 / 请完善取货信息」灰字和「确认并付款」）。
- 问题：合计在页面中部的小票卡里，付款按钮旁边没有金额。用户改了取货方式或运费变了，要上下滚动才能确认要付多少，这是转化率最敏感的位置。
- 修改：
```html
<view class="bottom-bar">
  <view class="total">
    <view class="row"><text class="small">合计 </text><price value="{{quote ? quote.total : goods}}" size="lg" /></view>
    <view class="small {{quoteReady ? 'muted' : 'warn-text'}}">{{quoting ? '正在核对费用…' : quoteReady ? (quote.discountAmount ? '已优惠 ¥' + f.money(quote.discountAmount) : '费用已确认') : missingHint}}</view>
  </view>
  <button class="btn" disabled="{{submitting || !quoteReady}}" loading="{{submitting}}" bindtap="submit">确认并付款</button>
</view>
```
`missingHint` 见 U16。`.warn-text { color: var(--stamp-ink); }`（令牌见第 3 节）。

### U4 · P1 · 菜单加载失败显示成「今天的商品还没上架」，也没有重试
- 文件：`pages/menu/menu.wxml:12-13`；`pages/menu/menu.js:80-82`（catch 里只把 `loading` 设为 false）。
- 问题：断网或云函数报错时，`api.js` 弹一次 toast，然后页面停在「今天的商品还没上架」的空状态。顾客会以为今天不营业，直接流失。
- 修改：
```js
// menu.js loadMenu catch
} catch (e) { if (seq === this.menuSeq) this.setData({ loading: false, loadError: e.message || '网络不太好' }); }
// try 开头：this.setData({ loading: true, loadError: '' })
```
```html
<view wx:if="{{loading && !sections.length}}" class="loading hand">正在出炉…</view>
<empty wx:elif="{{loadError && !sections.length}}" text="菜单没拿到，{{loadError}}">
  <view class="btn small ghost" bindtap="loadMenu">再试一次</view>
</empty>
<empty wx:elif="{{!sections.length}}" text="…原文案…" />
```

### U5 · P1 · 详情页根节点用 `wx:if`，加载中和失败都是白屏
- 文件：`pages/order/order.wxml:2`（`order.js:29` 的 catch 是空的）、`pages/group/group.wxml:2`、`admin/order/order.wxml:2`、`admin/settings/settings.wxml:1`、`admin/stats/stats.wxml:7`、`admin/group-summary/group-summary.wxml:2`。
- 问题：数据没回来时整页只剩左边的「首页」书签，失败后也停在这里。顾客订单详情是支付成功后的落地页，白屏会让人以为付款没成功。
- 修改：抽一个通用的页面状态片段（也可以做成 `page-state` 组件），用法统一：
```html
<view wx:if="{{!o && !loadError}}" class="state-loading">
  <view class="skel skel-title"></view><view class="skel skel-card"></view><view class="skel skel-card short"></view>
</view>
<empty wx:elif="{{!o && loadError}}" text="{{loadError}}"><view class="btn small ghost" bindtap="load">重新加载</view></empty>
<view wx:else class="page">…原内容…</view>
```
```css
/* app.wxss */
.state-loading { padding: 32rpx; }
.skel { background: var(--paper-2); border-radius: var(--r-sm); margin-bottom: 24rpx; animation: skel 1.2s ease-in-out infinite alternate; }
.skel-title { height: 56rpx; width: 50%; margin: 24rpx auto 40rpx; }
.skel-card { height: 220rpx; } .skel-card.short { height: 140rpx; }
@keyframes skel { from { opacity: .55; } to { opacity: 1; } }
```
JS 的 catch 改成 `this.setData({ loadError: e.message || '网络不太好' })`。

### U6 · P1 · 大量说明文字和链接色对比度不达标（WCAG AA 4.5:1）
- 文件：`app.wxss:12`（`--muted #9a8c7c`）、`app.wxss:15`（`--sky-deep #7fa7cc` 被当作文字链接色，用在 `.op`、`.link-op`、`.toolbar`、`.r-contact` 等）、`app.wxss:90`（placeholder `#c2b7a8`）、`custom-tab-bar/index.wxss:7`（底栏未选中 `#b3a696`）。
- 实测对比度（`contrast.cjs`）：

| 前景 / 背景 | 对比度 | 结论 |
|---|---|---|
| muted #9a8c7c / paper | 2.91 | ✗（几百处 `.muted.small` 24rpx 说明文字） |
| muted / card #fbf8f2 | 3.09 | ✗ |
| muted / paper-2（菜单分类栏、`.chip`） | 2.67 | ✗ |
| 底栏未选中 #b3a696 / paper | 2.12 | ✗ |
| placeholder #c2b7a8 / card | 1.86 | ✗ |
| sky-deep #7fa7cc 链接 / paper | 2.25 | ✗（所有「操作链接」） |
| stamp #c9573d / paper | 3.80 | ✗（倒计时、错误提示是小字） |
| 白字 / stamp 角标 | 4.27 | 勉强 |
| ink-2 #5b524a / paper | 6.79 | ✓ |

- 修改：色相不变，只把「用作文字」的色压深半档，原来的浅色留给装饰（线、水彩、描边）。详见第 3 节令牌：
  - `--muted: #776a5b`（paper 4.67 / card 4.96 / paper-2 4.28）
  - 原 `#9a8c7c` 改名 `--ink-4`，只用于 placeholder 和禁用文字
  - 新增 `--sky-ink: #3d6a94`（paper 5.06），所有文字链接改用它；`--sky-deep` 只保留给描边和指示点
  - 新增 `--stamp-ink: #a9442e`（paper 5.25，白字在它上面 5.91），用于错误、倒计时和角标底色；盖章装饰仍用 `--stamp`
  - 底栏未选中改为 `var(--muted)`（tabbar 见 U35）

### U7 · P1 · 顾客订单详情里的「取餐号」被埋在一行灰字里
- 文件：`pages/order/order.wxml:3`（`<text> · 取餐号 {{o.pickupNo}}</text>` 嵌在 `.muted` 行内）；`pages/order/order.wxss:4-8` 里大号取餐号样式 `.pickup/.pk-label/.pk-no` 已经写好却没被使用（死代码）。
- 问题：堂食和自取的顾客到柜台时最需要看的就是取餐号，现在只是 28rpx 的灰色小字。
- 修改：恢复原本设计好的大号取餐号，贴近小票、手写风格：
```html
<view class="head">
  <view class="h-t">{{o.statusText}}</view>
  <view wx:if="{{o.inStore && o.pickupNo && o.status === 'paid'}}" class="pickup">
    <text class="pk-label muted">取 餐 号</text>
    <text class="pk-no num">{{o.pickupNo}}</text>
    <text class="h-s">{{o.preparationText}}</text>
  </view>
  <view wx:elif="{{o.status === 'paid'}}" class="muted">{{o.preparationText}}</view>
  …
</view>
```
`.pk-no::after` 的天空蓝高光保留，`z-index:-1` 需要父级 `.pickup{position:relative;z-index:0}` 才不会掉到纸底下面。

### U8 · P1 · 主操作用了 `.btn.small`，高 60rpx
- 文件：`app.wxss:55`；`pages/menu/menu.wxml:64`（托盘「去结算」）、`pages/order/order.wxml:14`（「去付款 / 确认收货 / 再来一单」）、`admin/orders/orders.wxml:38-43`（「开始制作 / 已备好 / 已出餐 / 核销」）、`admin/order/order.wxml:12`。
- 问题：结算和付款入口低于 88rpx；后台出餐按钮在厨房里常是手湿、戴手套操作，60rpx 太小。
- 修改：
```css
/* app.wxss：small 只是视觉更紧凑，热区仍 ≥88rpx */
.btn.small { height: 68rpx; padding: 0 32rpx; font-size: 28rpx; position: relative; }
.btn.small::after { content: ''; position: absolute; left: 0; right: 0; top: -10rpx; bottom: -10rpx; }
button.btn.small::after { border: none; top: -10rpx; bottom: -10rpx; } /* 覆盖 button 默认伪元素 */
/* 托盘条上的去结算直接用标准高度 */
.tray .btn { height: 80rpx; }
```
后台订单列表的状态推进按钮建议用不带 small 的 `.btn`（88rpx），见 U21。

### U9 · P2 · 禁用的 `<button class="btn">` 会被基础库默认样式改成灰底灰字
- 文件：`app.wxss:57-60`；受影响的地方：`pages/checkout/checkout.wxml:15`、`pages/order/order.wxml:4,14`、`pages/group/group.wxml:46`、`pages/member/member.wxml:5`、`admin/label-printer/label-printer.wxml:13,27` 等。
- 问题：微信基础库对 `button[disabled]:not([type])` 有默认的浅灰背景和浅灰字色，选择器优先级高于 `.btn`。再叠加 `.btn[disabled]{opacity:.35}`，结算按钮未就绪时会几乎看不见，也不再是墨色手绘按钮。**这一点需要在开发者工具里确认。**
- 修改：
```css
button.btn[disabled], button.btn[disabled]:not([type]) { background: var(--ink); color: var(--paper); opacity: .4; }
button.btn.ghost[disabled], button.btn.ghost[disabled]:not([type]) { background: transparent; color: var(--ink); opacity: .4; }
button.btn:not([size=mini]) { width: auto; } /* style v2 默认 184px 宽，显式重置 */
button.btn.block { width: 100%; }
```

### U10 · P2 · 文字链接和次要操作热区普遍不足
- 文件与估算高度：`admin/admin.wxss:13` `.op`（26rpx 字号、6rpx 上下 padding，约 51rpx）；`pages/checkout/checkout.wxss:5` `.link-op`（没有 padding，约 36rpx：「尽快」「查看余额 / 先充值 →」）；`pages/index/index.wxml:34`「全部团 ›」（约 36rpx）；`components/sheet/sheet.wxss:23` 关闭「×」（约 78×48rpx）；`components/block-editor/block-editor.wxml:6`「上移 / 下移 / 删除」（24rpx 字，挨在一起）；`admin/settings/settings.wxss:13` `.hero-action`（约 54rpx）；`pages/menu/menu.wxss:5` 堂食/外卖切换（约 64rpx）；`components/home-btn/home-btn.wxss:6` 宽 54rpx。
- 修改：把 `.op` 提升为全局 `.link`（U38 同理），统一保证可点高度：
```css
/* app.wxss */
.link { display: inline-flex; align-items: center; min-height: 72rpx; padding: 0 0 0 24rpx; color: var(--sky-ink); font-size: 26rpx; position: relative; }
.link::after { content: ''; position: absolute; left: 0; right: 0; top: -8rpx; bottom: -8rpx; }
.link.danger { color: var(--stamp-ink); }
/* sheet.wxss */
.x { width: 88rpx; height: 88rpx; margin-right: -24rpx; display: flex; align-items: center; justify-content: center; font-size: 48rpx; color: var(--muted); padding: 0; }
/* block-editor.wxss */
.bar-action { display: inline-flex; align-items: center; min-height: 64rpx; padding: 0 16rpx; margin: 0; }
.bar-action.danger { color: var(--stamp-ink); margin-left: 16rpx; }
/* menu.wxss */
.mode { min-height: 72rpx; padding: 12rpx 22rpx; }
```

### U11 · P2 · 危险操作和普通操作并排、样式一样
- 文件：`admin/staff/staff.wxml:19-20`（「设为店主」和「移除」两个 26rpx 文字链紧挨着，转让店主不可逆）；`admin/groups/groups.wxml:10-13`（「截团」排在 3 个普通链接后面）；`components/block-editor/block-editor.wxml:6`（「删除」与上移/下移同色）；`admin/order/order.wxml:11`（「退商品 / 单独退运费」与「打印标签」等是同一种 ghost 大按钮）；`admin/products/products.wxml:22`（「下架」）。
- 说明：JS 里大多已有 `ask()` 或 `showModal` 二次确认，这一点做得好。问题在视觉上分不出轻重，容易误点。
- 修改：危险项用 `--stamp-ink`，并和普通项隔开：
```html
<!-- staff.wxml -->
<view class="staff-ops">
  <text class="link" data-i="{{index}}" bindtap="transfer">设为店主</text>
  <text class="link danger sep" data-i="{{index}}" bindtap="remove">移除</text>
</view>
```
```css
.sep { margin-left: 32rpx; padding-left: 32rpx; border-left: 2rpx dashed var(--line); }
```

### U12 · P2 · 底部占位没算安全区，最后一段内容被底部操作条盖住
- 文件：`pages/checkout/checkout.wxml:15`（`height:180rpx`）、`pages/order/order.wxml:13`（180rpx）、`pages/group/group.wxml:39`（200rpx）、`admin/product-edit/product-edit.wxml:64`、`admin/settings/settings.wxml:97`、`admin/order/order.wxml:12`、`admin/group-edit/group-edit.wxml:47`。
- 问题：`.bottom-bar` 高度 = 20+88+20 + `env(safe-area-inset-bottom)`。在 iPhone X 及以后的机型上，安全区约 34pt（375 宽约等于 68rpx），总高约 196rpx，大于 180rpx。结算页最后一行「付款后不能自行修改订单…」会被遮住一部分。
- 修改：
```css
/* app.wxss */
.bottom-bar-space { height: calc(var(--bottom-bar-h) + 24rpx + env(safe-area-inset-bottom)); }
```
```html
<view class="bottom-bar-space"></view>  <!-- 替换各页的 style="height: 180rpx" -->
```

### U13 · P2 · 菜单左侧分类末尾被托盘条盖住；右侧占位不含安全区
- 文件：`pages/menu/menu.wxml:21`（分类栏底部用 `.tabbar-space` = 140rpx+安全区）、`pages/menu/menu.wxml:50`（商品栏 `height:300rpx`）；托盘条 `pages/menu/menu.wxss:39-40`，顶边在 130+104 = 234rpx + 安全区。
- 问题：分类较多时，最后 1～2 个分类滚到底也会被托盘条（`left:24rpx`）盖住，点不到。
- 修改：
```css
/* menu.wxss */
.menu-end-space { height: calc(var(--tabbar-h) + var(--tray-h) + 60rpx + env(safe-area-inset-bottom)); flex-shrink: 0; }
```
```html
<view class="menu-end-space"></view> <!-- 分类栏和商品栏底部都换成它 -->
```

### U14 · P2 · 字号过小（rpx 在 320pt 宽屏上会继续缩小）
- 文件：`pages/index/index.wxss:7` `.en` **17rpx**（375 屏约 8.5px，320 屏约 7.3px），`app.wxss:121`、`custom-tab-bar/index.wxss:18`、`pages/menu/menu.wxss:34` 角标 20rpx，`admin/product-edit/product-edit.wxss:5` 封面标 20rpx，`admin/stats/stats.wxss:18,31` 坐标轴 20rpx，`components/home-btn/home-btn.wxss:14` 20rpx；全站最常用的说明字号 `.small` 是 24rpx。
- 修改：定一个下限，正文和说明不低于 24rpx，角标和坐标轴不低于 22rpx：
```css
.en { font-size: 22rpx; letter-spacing: 2rpx; }   /* 店招英文 */
.badge, .tray-n, .dot { font-size: 22rpx; min-width: 34rpx; height: 34rpx; line-height: 34rpx; }
.tick, .xlabel { font-size: 22rpx; }
```

### U15 · P2 · 选中态写法不统一，支付方式的选中态太弱
- 文件：`pages/checkout/checkout.wxss:40-46`（`.mode-chip.on` 是天空蓝底；`.selected` 只是 2rpx sky-deep 边加 paper-2 底，sky-deep 边在卡片上对比度只有 2.39，几乎看不出选中）；`pages/order/order.wxss:20-21` `.method.on`；`pages/member/member.wxss:6-7` `.amount.on`；`pages/group/group.wxss:22`；`pages/checkout/checkout.wxml:14`（余额不足时「余额支付整单」仍可选，提交时才 toast 报错）。
- 修改：全局统一一个手绘风的选择项：
```css
/* app.wxss */
.choice { position: relative; padding: 22rpx 24rpx; min-height: 88rpx; box-sizing: border-box; border: 3rpx solid var(--line); border-radius: var(--r-chip-hand); background: var(--card); }
.choice.on { border-color: var(--ink); background: var(--sky-a45); }
.choice.on::after { content: '✓'; position: absolute; right: 22rpx; top: 50%; transform: translateY(-50%) rotate(-6deg); font-family: "ShiyiHand", "Kaiti SC", serif; font-size: 34rpx; color: var(--ink); }
.choice.off { opacity: .45; }
```
```html
<view class="choice {{method === 'balance' ? 'on' : ''}} {{insufficient ? 'off' : ''}}" data-method="balance" bindtap="{{insufficient ? 'goRecharge' : 'chooseMethod'}}">
  余额支付整单<text wx:if="{{insufficient}}" class="small muted"> · 余额不足，去充值 ›</text>
</view>
```
`mode-chip`、`fulfill`、`pay-method`、`method`、`amount` 都换成 `.choice`。

### U16 · P2 · 结算表单：必填不明确、缺什么不说、没有微信地址快捷填写
- 文件：`pages/checkout/checkout.wxml:8`（跑腿的收件人、手机号没有 placeholder 和必填标识）、`:7`（自取电话标「选填」，这一点做得好）、`:15`（底栏只说「请完善取货信息」）。
- 修改：
```html
<view class="field"><text class="field-label">收件人<text class="req">*</text></text><input class="field-input" value="{{ship.name}}" data-k="name" bindinput="onShipInput" placeholder="怎么称呼你" placeholder-class="placeholder" /></view>
<view class="field"><text class="field-label">手机号<text class="req">*</text></text><input class="field-input" type="number" maxlength="11" value="{{ship.phone}}" data-k="phone" bindinput="onShipInput" placeholder="骑手联系用" placeholder-class="placeholder" /><text wx:if="{{ship.phone && ship.phone.length !== 11}}" class="field-err">11位</text></view>
<view class="link" bindtap="useWechatAddress">用微信收货地址填入 ›</view>
```
```css
.req { color: var(--stamp-ink); margin-left: 4rpx; }
.field-err { font-size: 22rpx; color: var(--stamp-ink); margin-left: 12rpx; }
```
JS 里算出 `missingHint`，例如「还差：收货位置、手机号」，传给 U3 的底栏；点击这段提示时用 `wx.pageScrollTo({ selector: '#first-missing' })` 滚到第一个缺的项。`useWechatAddress` 复用已在 `requiredPrivateInfos` 里声明的 `wx.chooseAddress`，只填入 name、phone、detail。

### U17 · P2 · 品牌回退：结算「信封」样式写好了却没用上
- 文件：`pages/checkout/checkout.wxss:8-25`（`.envelope/.env-stamp/.env-to/.env-phone/.env-addr/.env-change` 都是死代码）；`pages/checkout/checkout.wxml:9` 快递邮寄用的是普通 `.card`。`CLAUDE.md` 明确要求「结算信封…风格保留」。
- 修改（快递邮寄卡片恢复信封）：
```html
<view wx:elif="{{fulfillment === 'express'}}" class="envelope" bindtap="chooseAddress">
  <view class="env-stamp"><image src="/images/mail.png" mode="aspectFit" /></view>
  <block wx:if="{{address}}">
    <view class="env-to">{{address.name}}</view>
    <view class="env-phone">{{address.phone}}</view>
    <view class="env-addr">{{address.province}}{{address.city}}{{address.district}} {{address.detail}}</view>
  </block>
  <view wx:else class="env-to muted">寄 到 哪 里？</view>
  <view class="env-change small link">按团发货时间交寄 · 更换地址 ›</view>
</view>
```
「寄到哪里？」如果用 `.hand`，要先把这几个字加入固定文案并运行 `node tools/build-assets.mjs --fonts-only`。

### U18 · P3 · 天空蓝水彩晕染几乎没有用上，首页主视觉与参考图差得最远
- 文件：`app.wxss:43-44`（`.wash-sky/.wash-crust` 全站没有使用）；`pages/index/index.wxss:13-16`（特色商品是 2rpx 描边的白卡）。
- 问题：参考图的核心记忆点是主视觉后面那一大团天空蓝水彩。现在水彩只剩底栏和标题下的小高光。
- 修改（不改结构，只在轮播后面垫一层晕染，卡片改成无边框纸片）：
```css
.hero-wrap { position: relative; }
.hero-wrap::before { content: ''; position: absolute; left: -40rpx; right: -40rpx; top: 80rpx; height: 520rpx; z-index: -1;
  background: radial-gradient(ellipse 60% 55% at 40% 50%, var(--sky-a95), var(--sky-a35) 60%, transparent 75%);
  transform: rotate(-4deg); }
.page { position: relative; z-index: 0; } /* 让 -1 层留在纸面之上 */
.feature-card { border: none; box-shadow: var(--shadow-hand); }
```

### U19 · P2 · 手写子集字体 `.hand` 被用在动态文字上，缺字时会混入楷体
- 文件：`admin/tables/tables.wxml:4`（`{{item.name}}` 桌名）、`:17`（`{{qrName}} · 扫码点单`）、`:13` 加上 `components/sheet/sheet.wxss:22`（sheet 标题固定用 ShiyiHand，而 `title="{{qrName}}"` 是动态的）；`admin/staff/staff.wxml:15`（`{{item.nickname}}`）；`pages/index/index.wxml:16`（`{{dateText}}`）；`pages/orders/orders.wxml:13`（`{{item.statusText}}`）。这违反了 CLAUDE.md「动态商品名不使用」的约定。
- 修改：动态内容去掉 `.hand`，用无衬线字体加 `font-weight:600`；sheet 加一个属性：
```js
// sheet.js properties
handTitle: { type: Boolean, value: true },
```
```html
<text class="title {{handTitle ? 'hand-font' : 'plain'}}">{{title}}</text>
```
```css
.title.plain { font-family: inherit; font-weight: 600; font-size: 34rpx; }
```
`tables.wxml:13` 传 `hand-title="{{false}}"`。`dateText` 和 `statusText` 只有在 build-assets 的固定文案里覆盖了全部取值时才保留 `.hand`。

### U20 · P2 · 列表页没有加载态，首屏先空白再弹出内容
- 文件：`pages/orders/orders.wxml:6-31`、`pages/groups/groups.wxml:6-24`、`pages/member/member.wxml:3-7`、`admin/products/products.wxml`、`admin/orders/orders.wxml:8`、`admin/groups/groups.wxml`。
- 说明：只有菜单有「正在出炉…」。`member` 页有错误卡加「重新加载」，这个写法值得推广。
- 修改：复用 U5 的 `.skel`；列表页首屏 `loading && !list.length` 时显示 3 个骨架卡：
```html
<block wx:if="{{loading && !list.length}}"><view wx:for="{{[1,2,3]}}" wx:key="*this" class="skel skel-card" style="margin: 20rpx 32rpx"></view></block>
```
切换订单 tab 时先保留旧列表并加 `.dim`（stats 页已有 `.dim{opacity:.55}` 的做法），不要清空。

### U21 · P2 · 后台订单详情：最多 7 个同权重的整宽 ghost 按钮堆在一起
- 文件：`admin/order/order.wxml:11`（打印标签、资金入口、改单、退款、核销、发货、手工单号、归档）；`admin/order/order.wxml:12` 底栏主操作是 `.btn.small`。
- 修改：主流程推进只放在底栏（标准高度）；其余操作改成分组的「操作清单」行，危险项单独成组放在最后：
```html
<view class="card action-list">
  <view class="al-group muted small">履约</view>
  <view class="al-row" bindtap="verify">核销取货 / 预约到店<text class="muted">›</text></view>
  <view class="al-row" bindtap="printLabels">打印商品标签<text class="muted">›</text></view>
  <view class="al-group muted small">售后</view>
  <view class="al-row" bindtap="openChange">修改商品、数量或收件信息<text class="muted">›</text></view>
  <view class="al-row danger" bindtap="refund">退商品 / 单独退运费<text>›</text></view>
</view>
```
```css
.al-row { display: flex; justify-content: space-between; align-items: center; min-height: 96rpx; border-bottom: 2rpx dashed var(--line); }
.al-row.danger { color: var(--stamp-ink); }
.al-group { padding: 20rpx 0 4rpx; }
```
后台订单列表（`admin/orders/orders.wxml:39-42`）的状态推进按钮用标准 `.btn`，宽 100% 放在卡片底部，方便厨房里一眼看到、一下点中。

### U22 · P2 · 店铺设置是一整页长表单，只有底部一个保存，也没有离开提醒
- 文件：`admin/settings/settings.wxml:1-98`（11 个分区，`:98` 才有保存；`settings.js` 没有 `enableAlertBeforeUnload`）。product-edit 和 group-edit 也一样。
- 修改：
```js
// 任一 onInput/onSwitch 后
if (!this.dirty) { this.dirty = true; wx.enableAlertBeforeUnload({ message: '设置还没保存，确定离开？' }); this.setData({ dirty: true }); }
// 保存成功后
this.dirty = false; wx.disableAlertBeforeUnload(); this.setData({ dirty: false });
```
```html
<view class="bottom-bar"><text class="small {{dirty ? 'warn-text' : 'muted'}} flex1">{{dirty ? '有改动未保存' : '已是最新'}}</text><view class="btn" bindtap="save">保存</view></view>
```
另外建议在顶部加一行可横滑的分区锚点（店铺 / 首页 / 营业 / 邮寄 / 满减 / 配送 / 联系 / 补货 / 会员 / 打印），点击后用 `wx.pageScrollTo({ selector })` 跳转。

### U23 · P2 · 后台很多 picker 和 input 没有样式，看不出能点
- 文件：`admin/settings/settings.wxml:30`（营业时段的起止时间、恢复日期和时间是裸文本）；`admin/group-edit/group-edit.wxml:20-21`（到店日期和时间、预计交寄没有 `.dt`，`:7-13` 有，前后不一致）；`admin/finance/finance.wxml:2`（日期区间）；`admin/order/order.wxml:17`（手工单号 sheet 里的 `<picker>`/`<input>` 没有 class，在 flex 行里宽度不可靠）。
- 修改：全局统一一个「可点输入框」：
```css
/* app.wxss */
.picker-box { display: inline-flex; align-items: center; min-height: 72rpx; padding: 0 20rpx; background: var(--paper); border: 2rpx solid var(--line); border-radius: var(--r-xs); }
.picker-box::after { content: '›'; margin-left: 10rpx; color: var(--muted); }
```
```html
<picker mode="time" …><view class="picker-box">{{slot.start}}</view></picker>
<input class="field-input" value="{{expressNo}}" bindinput="onNo" placeholder="快递单号" placeholder-class="placeholder" />
```

### U24 · P3 · 首页书签 home-btn 与贴边内容重叠，注释里的前提不成立
- 文件：`components/home-btn/home-btn.wxss:1-12`。注释写「各页内容左边距最窄 58rpx」，但 `.adm-section`（`admin/admin.wxss:2`）、`tables/staff .tip`、`.card` 背景都是 32rpx 起，U1 的三页是 0。
- 修改：保留书签的形态和位置；向下滚动时收起成 16rpx 宽的细条，停下后再展开，减少遮挡：
```js
// home-btn.js
pageLifetimes: {}, lifetimes: { attached() { /* 由页面 onPageScroll 调 this.selectComponent('#home').peek() 或用 IntersectionObserver */ } },
methods: { peek(collapsed) { this.setData({ collapsed }); } }
```
```css
.home { transition: transform .2s ease-out; }
.home.collapsed { transform: translateX(-38rpx); }
```
如果不想动 JS，最低限度：后台 `.adm-section` 的左边距改为 64rpx，不再和书签重叠。

### U25 · P3 · 后台首页九宫格字体混用，图标重复
- 文件：`admin/index/index.wxml:38-48`。「发货管理 / 核销管理 / 资金流水」是系统字体，其余 8 个是 `.hand`；`order.png` 同时代表「资金流水」和「全部订单」，`pickup.png` 代表「核销」。
- 修改：新增的三个入口文案加进字体子集后统一用 `.hand`；资金流水用 `tools/art` 生成一个新图标（比如钱袋或账本），不要覆盖 `hero.png`/`story.jpg`。高频的「订单处理 / 核销 / 发货」排在第一行。

### U26 · P3 · 长文本没有截断规则
- 文件：`pages/menu/menu.wxml:35`（`.name` 不限行数，长商品名会把价格和步进器挤到很下面）、`pages/group/group.wxml:23`、`pages/checkout/checkout.wxml:12`（`.line-info`）、`pages/menu/menu.wxml:73`（托盘抽屉商品名）。
- 修改：
```css
/* app.wxss */
.clamp-2 { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; word-break: break-all; }
```
```html
<text class="name clamp-2">{{p.name}}</text>
```

### U27 · P2 · 设计值发散：颜色 44 种、字号 24 种、行高 18 种、间距 35 种、圆角 34 种
- 来源：`/workspace/work/audit/wxss-stats.txt`。app.wxss 之外有 58 处硬编码颜色：同一个天空蓝出现了 0.35/0.4/0.45/0.6/0.8/0.85/0.95 七种透明度，也有 `#567d56`、`#a56c38`、`#cfc3b0`、`#fdf9ee` 这类孤立色值；间距里 6/10/14/18/22/26/30/34 等非 8 倍数和 4/8/12/16/20/24/32 混用；普通圆角里 8/10/12/14/16/20 六种并存。
- 修改：按第 3 节的令牌收敛，并按「映射表」批量替换，不改观感。

### U28 · P3 · 可维护性：超长单行 WXML 和内联样式
- 有 40 行 WXML 超过 400 字符，最长的是 `admin/order/order.wxml:14`，2167 字符；`pages/member/member.wxml:4-7`、`admin/settings/settings.wxml:30,94`、`pages/checkout/checkout.wxml:7-14`、`pages/order/order.wxml:3-14` 都是整段压成一行。另有 59 处 `style=""`。
- 问题：行号定位和 diff review 都很困难，样式改动容易漏。
- 修改：WXML 按元素换行（可在 `tools/check-frontend.cjs` 里加「单行 >200 字符告警」）；`style="height: Xrpx"` 的占位全部换成 U12/U13 的类；`style="margin-top: 16rpx"` 换成 `.mt-16` 这类间距工具类或语义类。

### U29 · P3 · 死样式
- `pages/checkout/checkout.wxss`：notify-tip、envelope、env-*、free、gap、total-k（信封部分按 U17 复用）
- `pages/index/index.wxss:26,29-34`：door-s、takeaway*
- `pages/order/order.wxss:3-8,10`：h-s、pickup、pk-label、pk-no、done、addr-name（按 U7 复用）
- `pages/group/group.wxss:17-18` .share，`admin/group-edit/group-edit.wxss:11` .desc
- `app.wxss`：wobble-soft、wash-sky、wash-crust（按 U18 复用）、safe-bottom
- 修改：复用的按上述条目接回去，其余删除。

### U30 · P3 · 动效与反馈
- `pages/menu/menu.wxss:5` 和 `custom-tab-bar/index.wxss:12` 用了 `transition: all`，建议只写具体属性（`background-color, color, box-shadow` / `opacity, transform`）。
- 加购没有飞入或托盘反馈，只有角标数字变化。建议点 + 后给托盘图标做一次 0.3s 的弹跳：
```css
.tray-ico.bump image { animation: bump .32s ease-out; }
@keyframes bump { 30% { transform: translateY(-10rpx) rotate(-6deg); } 100% { transform: none; } }
```
JS 在 `quickChange` 的 delta>0 时 `setData({bump:true})`，320ms 后复位。
- `components/stepper/stepper.wxml:2-3`：数量从 0 变 1 时，「−」和数字才出现，宽度从 52 跳到 160rpx，价格会被挤着左移。建议给 `.stepper` 一个 `min-width: 160rpx; justify-content: flex-end;`。
- 特色商品轮播 5s 自动切换可以保留（CLAUDE.md 要求单项不轮播，这一点已满足）。

### U31 · P3 · 用整体透明度表示「已结束 / 已下架」，文字对比度掉到 2 以下
- 文件：`pages/groups/groups.wxss:4`（`.g.ended{opacity:.6}`，muted 字实测 1.88）、`admin/admin.wxss:4`（`.item.off{opacity:.5}`，1.67）。
- 修改：只淡化图片，文字保持可读，状态交给盖章：
```css
.g.ended .cover, .adm-list .item.off .thumb { opacity: .45; filter: grayscale(.6); }
.g.ended, .adm-list .item.off { opacity: 1; }
```

### U32 · P2 · 发货管理：批量主按钮在长列表最后，switch 颜色不统一
- 文件：`admin/fulfillment/fulfillment.wxml:66`（「一键取号并打印面单（N组）」在所有待发组之后，要滚到底才能点）；`:10,19,36`（3 个 `<switch>` 没有 `color="#2f2a26"`，显示成微信默认绿）；`:54`「全选」是一个小文字链。
- 修改：主按钮改到固定底栏，选中数实时显示；switch 补上品牌色：
```html
<view class="bottom-bar"><text class="flex1 small">已选 {{selectedCount}} 组</text><view class="btn {{selectedCount ? '' : 'disabled'}}" bindtap="startBatch">{{kind === 'express' ? '取号并打印' : '发起跑腿'}}</view></view>
<view class="bottom-bar-space"></view>
<switch color="#2f2a26" …/>
```

### U33 · P3 · 首页联系入口文案和行为不一致
- 文件：`pages/index/index.wxml:101`（电话行写「拨打 ›」，实际是打开联系弹层，见 `index.js:96`）、`:105`（「联系店家 · 电话 / 企业微信」又是一个入口）。
- 修改：电话行改成直接 `wx.makePhoneCall`，`r-contact` 保留打开弹层；或者把电话行文案改为「联系 ›」。

### U34 · P3 · 「我的订单」里多件商品的订单不显示商品名
- 文件：`pages/orders/orders.wxml:17-19`（只有 1 件时才显示名称）。
- 修改：`<text class="ellipsis">{{item.items[0].name}}{{item.items.length > 1 ? ' 等 ' + item.items.length + ' 款' : ''}}</text>`，缩略图减到 3 张，给名称留出空间。

### U35 · P3 · 自定义底栏硬编码颜色
- 文件：`custom-tab-bar/index.wxss:4,7,8,18`（`#f6f1e8`、`#e9e0d0`、`#b3a696`、`#2f2a26`、`#c9573d`）。底栏不在页面节点树内，未必能继承 `page{--…}`，所以要在组件根上重新声明：
```css
.bar { --paper: #f6f1e8; --line: #e3d9c8; --ink: #2f2a26; --muted: #776a5b; --stamp-ink: #a9442e;
  background: var(--paper); border-top: 2rpx solid var(--line); }
.t { color: var(--muted); } .on .t { color: var(--ink); }
.badge { background: var(--stamp-ink); }
```
其余组件（price、stepper、sheet、home-btn、empty）都能继承页面变量，直接把硬编码换成 `var(--…)`。

### U36 · P3 · 宽屏（iPad / PC 微信）没有上限
- 问题：全站用 rpx，宽屏下字号和间距会等比放大（28rpx 在 768pt 宽约 28.7px），菜单双栏、底栏也都会被拉宽。
- 修改（低成本）：在 app.wxss 里加宽屏媒体查询，把内容列居中并限宽；`app.json` 视需要加 `"resizable": true`：
```css
@media (min-width: 600px) { page { font-size: 16px; } .page, .tabs, .list { max-width: 560px; margin: 0 auto; } }
```

### U37 · P3 · 店招小 logo 是 624×730 / 170KB 的整幅插画，显示尺寸只有 23×24pt
- 文件：`pages/index/index.wxml:7`、`index.wxss:4`。CLAUDE.md 规定继续使用 `hero.png`，且不能覆盖它。
- 问题：插画里「11 bakery」的字和人物细节在这个尺寸下糊成一团。
- 建议（需店主确认）：另外导出一个裁切过的派生小图（例如 `hero-mark.png`，96×100，只保留人物和面包飞机，原文件不动），首页店招引用派生图；或者保留现状，把显示尺寸提到 56×60rpx，同时把店名字号相应调到 44rpx，保持 CLAUDE.md 里「logo 与店名同高」的约定。

### U38 · P2 · 顾客订单页用了 `.op`，但这个类只定义在后台样式里
- 文件：`pages/order/order.wxml:6`（「显示核销二维码」）、`:12`（「查看余额 / 充值」）用 `class="op"`，`pages/order/order.wxss` 和 `app.wxss` 都没有 `.op`，只在 `admin/admin.wxss:13` 定义了。结果这两个操作显示成普通正文，看不出能点。「显示核销二维码」在到店取货时正好用得上。
- 修改：按 U10 把 `.link` 放进 app.wxss，并把这两处改成 `class="link"`。核销二维码这一项建议做成按钮：`<view class="btn ghost small" bindtap="showQr">显示核销二维码</view>`。

### U39 · P3 · 商品详情弹层没有可见的关闭按钮
- 文件：`pages/menu/menu.wxml:83`（`<sheet>` 没传 title，所以不渲染「×」，只能点遮罩关闭；顶部是 560rpx 的大图）。
- 修改：`sheet` 增加一个拖拽把手，详情图右上角放一个圆形关闭按钮：
```html
<!-- sheet.wxml 顶部 -->
<view class="grip"></view>
```
```css
.grip { width: 72rpx; height: 8rpx; border-radius: 8rpx; background: var(--line); margin: 14rpx auto 0; }
.d-close { position: absolute; right: 24rpx; top: 24rpx; width: 64rpx; height: 64rpx; border-radius: 50%; background: rgba(246,241,232,.9); display: flex; align-items: center; justify-content: center; z-index: 2; }
.d-close::after { content: ''; position: absolute; inset: -12rpx; }
```

---

## 3. 设计令牌建议（以现有 app.wxss 为基础收敛，不改风格）

> 原则：色相、手绘圆角、龙藏体全部保留；只做三件事：① 把「用作文字的颜色」压到 AA；② 把散落的数值归到有限的档位；③ 给布局常量命名，让底栏、托盘、安全区的计算不再各写一套。
> 注意：rpx 写在 CSS 变量里，WXSS 编译后的效果请在开发者工具里验证一遍；如果某个基础库不转换，就在用到的地方直接写 rpx，变量只用于颜色。

```css
page {
  /* ── 纸与墨（原值保留） ── */
  --paper: #f6f1e8;      /* 页面底 */
  --paper-2: #efe7d9;    /* 次级底：分类栏、输入框、占位图 */
  --card: #fbf8f2;       /* 卡片 */
  --board: #fdf9ee;      /* 店主小黑板（原 index.wxss 硬编码） */
  --ink: #2f2a26;        /* 主文字、钢笔线、主按钮  12.6:1 */
  --ink-2: #5b524a;      /* 次文字  6.8:1 */
  --muted: #776a5b;      /* ★ 说明文字（原 #9a8c7c → 4.67:1 / card 4.96） */
  --ink-4: #9a8c7c;      /* 原 muted 降级：placeholder、禁用、坐标轴，不承载必读信息 */
  --line: #e3d9c8;       /* 分割线、虚线 */
  --line-strong: #cfc3b0;/* 图表基线（原 stats 硬编码） */

  /* ── 水彩与点缀（原值保留，作装饰用） ── */
  --sky: #bcd6ee;
  --sky-deep: #7fa7cc;   /* 仅描边 / 指示点，不再用于文字 */
  --sky-ink: #3d6a94;    /* ★ 文字链接、可点操作  5.06:1 */
  --crust: #c98a4f;      /* 面包皮色：柱状图、分类指示条 */
  --crust-deep: #a56c38; /* 选中柱（原 stats 硬编码） */
  --kraft: #dcc29a;      /* 牛皮纸价签 */
  --stamp: #c9573d;      /* 盖章装饰、图钉 */
  --stamp-ink: #a9442e;  /* ★ 错误 / 倒计时 / 角标底  5.25:1，白字 5.91:1 */
  --leaf: #4a6e4a;       /* ★ 成功 / 在线（原 #8aa66a 2.56、#567d56 合并） */

  /* 水彩透明度只留四档（替代 0.35/0.4/0.45/0.6/0.8/0.85/0.95 七种） */
  --sky-a35: rgba(188, 214, 238, 0.35);  /* hover、候选高亮 */
  --sky-a45: rgba(188, 214, 238, 0.45);  /* 选中底、KPI 卡、店铺管理入口 */
  --sky-a80: rgba(188, 214, 238, 0.8);   /* 标题高光、取餐号高光 */
  --sky-a95: rgba(188, 214, 238, 0.95);  /* 晕染中心、底栏 wash */
  --stamp-a10: rgba(201, 87, 61, 0.1);   /* 警示底（替代 0.08/0.1） */
  --paper-a70: rgba(246, 241, 232, 0.7); /* 售罄 / 休息中蒙层（替代 0.65/0.7） */
  --mask: rgba(47, 42, 38, 0.35);

  /* ── 字号：24 种 → 10 档 ── */
  --fs-2xs: 22rpx;   /* 角标、坐标轴、图上标签（下限） */
  --fs-xs: 24rpx;    /* .small 说明 */
  --fs-sm: 26rpx;    /* 次要正文、列表元信息 */
  --fs-base: 28rpx;  /* 正文 */
  --fs-md: 32rpx;    /* 卡片标题、按钮、商品名（替代 30/32） */
  --fs-lg: 36rpx;    /* 区块小标题、手写标题（替代 34/36/38） */
  --fs-xl: 40rpx;    /* 页面级手写标题（替代 40/44） */
  --fs-2xl: 48rpx;   /* 订单状态标题（替代 46/48） */
  --fs-num: 56rpx;   /* KPI、倒计时、后台取餐号（替代 52/56/64） */
  --fs-hero: 120rpx; /* 顾客取餐号（替代 90/150） */

  /* ── 行高：18 种 → 3 档 ── */
  --lh-tight: 1.2;   /* 大字、数字 */
  --lh-base: 1.5;    /* 默认 */
  --lh-relaxed: 1.8; /* 长说明、公告、图文（替代 1.6/1.7/1.8/1.9） */

  /* ── 间距：4 的倍数，9 档 ── */
  --sp-1: 4rpx;  --sp-2: 8rpx;  --sp-3: 12rpx; --sp-4: 16rpx;
  --sp-5: 24rpx; --sp-6: 32rpx; --sp-7: 40rpx; --sp-8: 48rpx; --sp-9: 64rpx;
  --page-x: 32rpx;               /* 页面左右边距（全站唯一） */
  --card-pad: 28rpx 32rpx;       /* 卡片内边距 */
  --gap-list: 20rpx;             /* 列表卡片间距 */

  /* ── 圆角：几何圆角 4 档 + 手绘圆角具名 ── */
  --r-xs: 8rpx;   /* 输入框、小标签（替代 6/8/10） */
  --r-sm: 12rpx;  /* 卡片、缩略图（替代 12/14） */
  --r-md: 20rpx;  /* 大卡、轮播卡（替代 16/20） */
  --r-sheet: 36rpx 36rpx 0 0;
  --r-pill: 999rpx;
  --r-wobble: 255rpx 18rpx 225rpx 18rpx / 18rpx 225rpx 18rpx 255rpx;
  --r-wobble-2: 18rpx 225rpx 18rpx 255rpx / 255rpx 18rpx 225rpx 18rpx;
  --r-btn: 200rpx 24rpx 180rpx 24rpx / 24rpx 180rpx 24rpx 200rpx;
  --r-chip-hand: 40rpx 10rpx 40rpx 10rpx;  /* 规格、选规格、选择项 */
  --r-blob: 46% 54% 52% 48% / 52% 46% 54% 48%; /* stepper、fab、check */

  /* ── 描边与阴影 ── */
  --pen: 3rpx solid var(--ink);
  --pen-soft: 2rpx solid var(--line);
  --dash: 2rpx dashed var(--line);
  --shadow-paper: 0 2rpx 0 var(--line);
  --shadow-hand: 6rpx 8rpx 0 rgba(47, 42, 38, 0.12);

  /* ── 布局常量 ── */
  --hit: 88rpx;
  --tabbar-h: 110rpx;
  --tray-h: 104rpx;
  --tray-gap: 20rpx;           /* 托盘条与底栏间距：130 = 110 + 20 */
  --bottom-bar-h: 128rpx;      /* 20 + 88 + 20 */
  --safe-b: env(safe-area-inset-bottom);

  /* ── 层级 ── */
  --z-sticky: 10; --z-bar: 20; --z-float: 30; --z-tray: 40; --z-tabbar: 50; --z-mask: 900; --z-sheet: 901; --z-tray-lift: 910;

  /* ── 动效 ── */
  --ease-out: cubic-bezier(.2, .8, .2, 1);
  --dur-fast: .15s; --dur: .25s;
}
```

**旧值 → 令牌映射（批量替换用）**

| 现值 | 令牌 |
|---|---|
| color 用 `var(--muted)` | 不用改，变量值已变深 |
| `.placeholder{color:#c2b7a8}` | `var(--ink-4)` |
| 文字用的 `var(--sky-deep)`（.op、.link-op、.copy、.toolbar、.add、.r-contact、.recommended、.order-ref…） | `var(--sky-ink)` |
| 文字用的 `var(--stamp)`（.error、.warn、.cd、.st-unpaid、.hot、.remark、.quote-error、.field-err） | `var(--stamp-ink)` |
| `#567d56` / `var(--leaf)` 文字 | `var(--leaf)`（新值） |
| font-size 17/20/21 → `--fs-2xs`；30 → `--fs-md`；34/38 → `--fs-lg`；44 → `--fs-xl`；46 → `--fs-2xl`；52/64 → `--fs-num`；90/150 → `--fs-hero` | |
| 间距 6→8，10→8 或 12，14→12 或 16，18→16，20→16 或 24，22/26/28→24，30/34/36→32，44/50→48，60→64 | |
| radius 6/10→`--r-xs`，14→`--r-sm`，16→`--r-md`；`40rpx 10rpx 40rpx 10rpx` 和 `40rpx 8rpx 40rpx 8rpx` → `--r-chip-hand` | |

**建议同步沉淀到 app.wxss 的通用类**（上文问题里已给出）：`.link` / `.link.danger`、`.choice`、`.picker-box`、`.bottom-bar-space`、`.clamp-2`、`.skel*`、`.state-loading`、`.req` / `.field-err`、`.warn-text`，以及 `button.btn[disabled]` 修正和 `.btn.small` 热区。

---

## 4. 量化附录

- WXSS 37 个、WXML 35 个；app.wxss 之外硬编码颜色 58 处；内联 style 59 处；超过 400 字符的 WXML 行 40 行。
- 去重后的种类数：颜色 44 / 字号 24 / 行高 18 / 间距 35 / 圆角 34。完整分布见 `/workspace/work/audit/wxss-stats.txt`。
- 对比度计算脚本：`/workspace/work/audit/contrast.cjs`；死样式脚本：`/workspace/work/audit/dead-css.cjs`；图片总览：`/workspace/work/audit/images-contact.png`。
- 图片：15 个图标是 320×320 PNG（logo.png 是 400×400），单个 7–33KB，手绘风格统一，质量好；`hero.png` 624×730 / 170KB，`story.jpg` 1131×2000 / 166KB。体积都在可接受范围，见 U37。

## 5. 总分：**65 / 100**

| 维度 | 得分 | 理由 |
|---|---|---|
| 品牌风格与视觉一致 | 17/20 | 手绘描边、牛皮纸价签、票根、小票锯齿、托盘抽屉、纯文字手写底栏都很有辨识度，和参考图气质一致；扣分在水彩晕染几乎没用上（U18）、结算信封丢失（U17）、`.hand` 用在动态文字上（U19）、后台字体混用（U25）。 |
| 排版层级与一致性 | 9/15 | 层级清楚（手写大标题加无衬线正文）；但颜色、字号、间距、圆角种类过多（U27），后台三页缺页面边距（U1），选中态有多套写法（U15）。 |
| 可读性与对比度 | 6/15 | 主文字 12.6:1 很好，但 `--muted`、链接色、placeholder、底栏未选中全部低于 AA，且用量极大（U6）；存在 17–20rpx 的小字（U14）。 |
| 触控与安全区 | 9/15 | 底栏、底部操作条、sheet、FAB、托盘都处理了 `safe-area-inset-bottom`，首页胶囊按钮避让也做了，这些做得好；但步进器、小按钮、文字链接热区普遍不足（U2/U8/U10），占位没算安全区（U12/U13）。 |
| 状态设计（加载/空/错误） | 4/10 | 空状态有统一插画和文案，很温暖；但加载态几乎没有，错误态大多是 toast 后白屏或给出误导文案（U4/U5/U20）。 |
| 结算与订单关键路径 | 7/10 | 报价、推荐方式、余额和测试提示都比较周全；但底栏没有金额（U3）、缺什么不说（U16）、支付选中态弱（U15）、取餐号被埋（U7）、核销入口看不出能点（U38）。 |
| 后台效率与信息密度 | 9/10 | 待办计数直达、出餐列表大号取餐号、20 秒自动刷新、危险操作大多有二次确认，这些都很实用；扣分在订单详情的按钮墙（U21）、设置长页没有离开保护（U22）、批量按钮位置（U32）。 |
| 动效 | 4/5 | 底栏水彩、抽屉、按压反馈都克制得当；缺少加购反馈，步进器从 0 到 1 有布局跳动（U30）。 |

（17+9+6+9+4+7+9+4 = 65）

**一句话结论**：风格做得很好，可用性底子偏弱。先修 P1 那 8 条（边距、热区、底栏金额、加载和失败态、对比度、取餐号），不用改任何风格就能到 80 分以上。
