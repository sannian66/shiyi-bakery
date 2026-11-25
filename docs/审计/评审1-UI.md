# 十一的面包 · 小程序 UI/UX 独立评审

- 评审对象：`wt-review/miniprogram`（只读，未改动任何文件；未读 `docs/审计/`）
- 依据：`CLAUDE.md`「设计与前端」、`docs/参考风格图.jpg`（米白纸底、深棕钢笔线、天空蓝水彩、面包皮色、手写大字、留白充足）
- 方法：逐页读 WXML/WXSS/关键 JS；用脚本统计硬编码值、字号、间距；用 WCAG 2.x 公式计算对比度（脚本见文末）
- 行号以评审时文件为准。单行超长的 WXML（结算、订单、后台订单等）只能定位到行，片段里写明元素。
- 严重度：**P1** 会误导用户或店员、影响下单/履约判断；**P2** 明显体验、无障碍或一致性问题；**P3** 打磨项

## 总体印象

手绘品牌落得扎实：纸底、`.wobble` 不规则描边、牛皮纸价签、团购票根、托盘抽屉、天空蓝水彩轮播底、手写子集字体都在，和参考图的气质一致。设计令牌（颜色压到 AA、圆角、阴影）、骨架屏、底部安全区、≥88rpx 的扩展热区（stepper、`.btn.small`、`.link`）都已经有了。从代码看得出之前做过一轮系统性修整。

还差的主要是“最后一公里”：

1. 几个页面没有加载态或错误态，失败时显示的是**假的空/零状态**（顾客订单列表、后台首页、首页、会员页、商品管理、营业数据）。
2. 屏幕阅读器语义为 **0**：全项目没有一处 `aria-*`。
3. 几处关键文字对比度不达标：桌号蓝章、“余额不足去充值”、红色盖章。未选中的选项边框只有 1.32:1。
4. 令牌只用了一半：布局常量没人用，22 处 `color="#2f2a26"` 硬编码；字号有 20 档，间距有 28 档。
5. 点按反馈只覆盖了 10/209 个可点元素。
6. 后台订单详情操作扁平，好几处输入框没有标签。

---

## 问题清单

### RU1 · P1 · 顾客「我的订单」加载失败时显示“还没有订单”
- `pages/orders/orders.wxml:30`、`pages/orders/orders.js:46-47`
- **问题**：`catch` 只把 `loading` 设为 false，列表为空，就落进 `<empty text="还没有订单">` 并出现“去挑面包”。已付款的顾客在弱网下会以为订单丢了，这是最伤信任的一类误报。
- **改法**：加 `loadError` 分支，失败态和空态分开。
```js
// orders.js catch 中
if (seq === this.fetchSeq) this.setData({ loading: false, stale: false, loadError: this.data.list.length ? '' : (e.message || '网络不太好') });
// 成功时 loadError: ''
```
```xml
<empty wx:if="{{loadError && !list.length}}" plain="{{true}}" text="订单没拿到，{{loadError}}"><view class="btn small ghost" bindtap="onPullDownRefresh">再试一次</view></empty>
<empty wx:elif="{{!loading && !list.length}}" text="还没有订单"><view class="btn small ghost" bindtap="goMenu">去挑面包</view></empty>
```

### RU2 · P1 · 后台首页加载中/失败时显示 ¥0.00、0 单，四个接单开关全部“关”
- `admin/index/index.wxml:9-35`、`admin/index/index.js:7-13`（非 403 错误被静默吞掉）
- **问题**：`d`、`settings` 为 null 时，“今天 ¥0.00 / 0 单 / 待出餐 0”和全部关闭的开关都像真实状态。店主可能据此误判“店关着”，再去拨开关。这里是营业控制面板，不能出现假状态。
- **改法**：用骨架屏和错误态包住，开关在数据到达前禁用。
```xml
<view wx:if="{{!d && !loadError}}" class="state-loading"><view class="skel skel-card short"></view><view class="skel skel-card"></view></view>
<empty wx:elif="{{!d}}" plain="{{true}}" text="{{loadError}}"><view class="btn small ghost" bindtap="load">重新加载</view></empty>
<block wx:else> …原内容… </block>
<!-- 开关 -->
<switch color="#2f2a26" disabled="{{!settings}}" checked="{{settings.dineinOpen}}" … />
```
```js
} catch (e) { if (e.code === 403) return wx.navigateBack(); this.setData({ loadError: e.message || '网络不太好' }); }
```
- 另外，“暂停接单”是对顾客立即生效的操作。建议关闭时弹一次 `showModal` 确认，打开时不需要。

### RU3 · P2 · 首页、会员页、商品管理、营业数据没有加载/错误态
- `pages/index/index.js:81`（`catch (e) {}`）、`pages/member/member.wxml:4-5`（有 `error` 但无 loading，`wallet` 为空时整页空白）、`admin/products/products.wxml:8-26`（只有 `loaded && !total`）、`admin/stats/stats.wxml:8`（`wx:if="{{s}}"` 之前一片空白）
- **改法**：沿用已有的 `.state-loading` / `.skel` 模式（订单详情、团详情已经这样做了）。首页失败时，在门下方给一行可点的轻提示，不要整页报错：
```xml
<view wx:if="{{homeError}}" class="center small muted" bindtap="load" style="padding:24rpx">今天的面包没加载出来 · 点这里重试</view>
```
- 会员页：
```xml
<view wx:if="{{!wallet && !error}}" class="state-loading"><view class="skel skel-card"></view><view class="skel skel-card short"></view></view>
```

### RU4 · P2 · 全项目无障碍语义为 0
- `grep aria- / role=` 结果为 0。纯符号控件读屏只会念出符号：`components/stepper/stepper.wxml:2,4`（“−”“+”）、`components/sheet/sheet.wxml:5,7`（“×”）、自绘复选 `admin/fulfillment/fulfillment.wxml:58`、`admin/group-edit/group-edit.wxml:54`、`admin/group-summary/group-summary.wxml:22`（`.check` 内的 ✓）、选择项 `.choice / .mode-chip / .fulfill / .amount / .sku / .tab` 没有选中态语义，自定义底栏 `custom-tab-bar/index.wxml:2` 也没有。
- **改法**（微信读屏支持 `aria-role`/`aria-label`/`aria-selected`/`aria-checked`/`aria-hidden`）：
```xml
<!-- stepper -->
<view wx:if="{{value > min}}" class="b minus" aria-role="button" aria-label="减少一份" catchtap="minus" hover-class="hv">−</view>
<text wx:if="{{value > 0}}" class="n" aria-label="已选{{value}}份">{{value}}</text>
<view class="b plus {{disabled ? 'off' : ''}}" aria-role="button" aria-label="加一份" aria-disabled="{{disabled}}" catchtap="plus" hover-class="hv">+</view>
<!-- sheet -->
<view class="x" aria-role="button" aria-label="关闭" bindtap="close">×</view>
<!-- 选择项（checkout 支付方式为例） -->
<view class="choice … {{method === 'wechat' ? 'on' : ''}}" aria-role="radio" aria-checked="{{method === 'wechat'}}" …>微信全额支付</view>
<!-- 底栏 -->
<view class="item …" aria-role="tab" aria-selected="{{selected === index}}" aria-label="{{item.text}}{{index === 1 && badge ? '，托盘' + badge + '件' : ''}}">
<!-- 纯装饰图 -->
<image class="door-ico" aria-hidden="true" … />
```
- 读屏对 `.pk-label` 的“取 餐 号”（`pages/order/order.wxml:12`）会逐字停顿。去掉文字里的空格，改用已有的 `letter-spacing`。

### RU5 · P2 · 关键文字对比度不达标（脚本计算，WCAG AA 正文 4.5:1，非文字 3:1）

| 位置 | 组合 | 比值 | 结论 |
|---|---|---|---|
| `app.wxss:119` `.stamp.blue`（桌号：`menu.wxml:9`、顾客 `order.wxml:20`、后台 `orders.wxml:16,21`、后台 `order.wxml:5`） | `--sky-ink` 透过 `.stamp` 的 `opacity:.85` 落在纸底 | **3.79** | 不达标，且后厨要靠它认桌 |
| `app.wxss:113-116` `.stamp` 红色默认（后台 `groups.wxml:6` 状态、`label-printer.wxml:7` “测试订单”） | `--stamp` ×0.85 / card | **3.24** | 不达标 |
| `app.wxss:164` `.choice.off`（`checkout.wxml:32` 的“余额不足，去充值 ›”） | muted ×0.55 / card | **2.17** | 严重不达标，而且它是可点的入口 |
| `pages/menu/menu.wxss:5` 未选中的 `.mode`（“堂食/外卖”，32rpx≈16px） | muted / `--paper-2` | **4.28** | 略低 |
| `app.wxss:161` 等未选中的选项边框 `--line` | line / card | **1.32** | 非文字 3:1 不达标，未选项看不出边界 |
| `app.wxss:133` placeholder `--ink-4` | / card | 3.09 | 可接受（占位符），但“选填”“不限”这类承载语义的占位建议用 muted |
| `index.wxml:21` 轮播指示点 `#dcc29a` | / paper | 1.53 | 装饰性，P3 |
| `app.wxss:94/100` 禁用按钮 | paper / (ink×0.4) | 2.27 | 禁用态豁免，但见 RU7 |

- **改法**：盖章保留手绘旋转和边框色，只把文字和透明度拉回来。
```css
.stamp { opacity: 1; color: var(--stamp-ink); border-color: var(--stamp); }   /* 5.58 */
.stamp.blue { color: var(--sky-ink); border-color: var(--sky-deep); }          /* 5.06 */
.choice.off { opacity: 1; color: var(--ink-4); border-style: dashed; }          /* 用虚线表达“不可选”，保留其中链接色 */
.choice.off .muted { color: var(--sky-ink); }                                    /* “去充值 ›”回到链接色 */
.mode { color: var(--ink-2); }                                                   /* 6.22 on paper-2 */
.choice, .mode-chip, .fulfill, .amount, .sku { border-color: var(--line-strong); } /* 再配合 RU13 的 --line-ui */
```
- 建议新增一个非文字边框令牌 `--line-ui: #a8987f`（约 3:1，色相在纸色系内），只给“可点选项的未选边框”用。装饰虚线继续用 `--line`。

### RU6 · P2 · 结算页·堂食缺桌码时，唯一入口是一行很小的灰字
- `pages/checkout/checkout.wxml:7`：`<view class="muted small" bindtap="scanTable">{{tableName || '请先扫桌码'}} ›</view>`，实际热区约 36rpx 高、宽度随文字。
- 底栏 `checkout.wxml:40` 的“还差：桌码”是 24rpx、单行省略；`:42` 的按钮已经 disabled，点了没有任何反馈。
- **改法**：缺桌码时改成一个明确的按钮。
```xml
<view wx:else class="where-sub">
  <view wx:if="{{tableName}}" class="stamp blue" bindtap="scanTable">{{tableName}}</view>
  <view wx:else class="btn small ghost" bindtap="scanTable">扫桌上的二维码</view>
</view>
```
- 菜单页 `menu.wxml:9` 的“扫桌码 ›”同理，补上热区：
```css
.table { flex-shrink: 0; min-height: 72rpx; display: flex; align-items: center; padding: 0 8rpx; }
```

### RU7 · P2 · 结算主按钮在 disabled 时“哑火”，缺项提示被截断
- `pages/checkout/checkout.wxml:40,42`
- **问题**：`button[disabled]` 吞掉点击，用户只能去看底栏那行 24rpx、`ellipsis` 的小字（“还差：收货位置、收件人、手机号”在窄屏会被截掉）。
- **改法**：只在提交中禁用按钮；报价没就绪时点按钮，就提示缺什么，并滚到第一个缺的字段。提示允许两行。
```xml
<view class="small hint {{quoting || quoteReady ? 'muted' : 'warn-text'}}">…</view>
<button class="btn pay-btn {{quoteReady ? '' : 'pending'}}" disabled="{{submitting}}" loading="{{submitting}}" bindtap="submit">确认并付款</button>
```
```css
.bottom-bar .hint { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.btn.pending { opacity: .55; }
```
```js
submit() { if (!this.data.quoteReady) { wx.showToast({ title: this.data.missingHint, icon: 'none' }); wx.pageScrollTo({ selector: '#need-' + this.firstMissing, offsetTop: -80 }); return; } … }
```

### RU8 · P2 · 不可用的取货方式在视觉上和可选项一样
- `pages/checkout/checkout.wxml:5`（`.fulfill` 只有 `selected`，没有不可用态）、`checkout.wxss:41-42`
- **问题**：报价返回 `available:false`（如超出 5 公里）后仍然可以选，选中后才在下方冒出 `quoteError`。
- **改法**：
```xml
<view class="fulfill {{fulfillment === item.fulfillment ? 'selected' : ''}} {{item.available === false ? 'off' : ''}}" aria-disabled="{{item.available === false}}" …>
```
```css
.fulfill.off { border-style: dashed; color: var(--ink-4); }
.fulfill.off .muted { color: var(--stamp-ink); }   /* 原因用可读的提示色 */
```

### RU9 · P2 · 跑腿地址：地图位置和“详细门牌”共用同一个字段
- `pages/checkout/checkout.wxml:9,12`、`checkout.js:101`
- **问题**：选点后 `ship.detail = 地址 + POI`，下面的“详细门牌”输入框编辑的也是 `ship.detail`。用户补“3 栋 502”时，卡片标题跟着变；清空后标题回到“点击地图选择收货位置”，但坐标还在。状态互相矛盾。
- **改法**（只改前端展示，提交时拼接）：
```xml
<view class="small">{{ship.lat ? (ship.poiName || ship.address) : '点击地图选择收货位置'}}</view>
…
<input class="field-input" value="{{ship.room}}" data-k="room" placeholder="楼栋、单元、房间号" />
```
- 提交时 `detail = address + ' ' + poiName + ' ' + room`。需要和云函数契约核对后再改。

### RU10 · P2 · 设计令牌没有用完，布局常量重复硬编码
- `app.wxss:49-53` 定义了 `--hit / --tabbar-h / --tray-h / --bottom-bar-h`，全项目引用为 0。
- 同一组数各处手写：`menu.wxss:39`（130rpx）、`menu.wxss:54`（110+104+60）、`sheet.wxss:11`（250rpx）、`home-btn.wxss:4`（236rpx）、`app.wxss:144`（140rpx）。底栏一改高度，托盘、抽屉、书签就会一起错位。
- 22 处 WXML 写死 `color="#2f2a26"`（switch/checkbox），`index.wxml:21`、`menu.wxml:87` 的 swiper 指示色也写死。半径 10/14rpx 硬编码 17 次，没用 `--r-sm/--r-md`。
- **改法**：
```css
/* app.wxss */
--tray-gap: 20rpx;
--tray-bottom: calc(var(--tabbar-h) + var(--tray-gap) + env(safe-area-inset-bottom));
/* menu.wxss */
.tray { bottom: var(--tray-bottom); height: var(--tray-h); }
.menu-end-space { height: calc(var(--tabbar-h) + var(--tray-h) + 60rpx + env(safe-area-inset-bottom)); }
/* sheet.wxss */
.sheet.drawer { bottom: calc(var(--tray-bottom) + var(--tray-h) + 16rpx); }
```
- 开关颜色收进一个全局常量：在 `app.js` 的 `globalData.ui = { ink: '#2f2a26', kraft: '#dcc29a', skyInk: '#3d6a94' }`，页面 `data` 里引用 `color="{{ui.ink}}"`。也可以在 `tools/check-frontend.cjs` 加一条规则，禁止 WXML 里出现新的 `#hex`。

### RU11 · P2 · 字号 20 档、间距 28 档，层级靠“感觉”
- 统计结果：字号 20/22/24/26/28/30/32/34/36/38/40/44/46/48/52/56/60/64/90/120rpx；间距 2~200rpx 共 28 个值，奇数步长（6/10/14/18/22/26/30/34）占了一半。
- 同类元素尺寸不一致：页面标题 `order.wxss:2` 48、后台 `order.wxss:3` 46、`group.wxss:3` 40、`checkout.wxss:3` 38；页面左右边距在首页是 40（`index.wxss:33,41,66`），其他地方是 32。
- 20rpx（≈10px）用在 `stats.wxss:18,31` 的坐标轴、`product-edit.wxss:5` 的“封面”，低于移动端 11px 的下限。
- **改法**：加一套字号/间距令牌，新代码只用令牌，旧代码分批收敛。不改视觉风格。
```css
page {
  --fs-cap: 22rpx; --fs-sm: 24rpx; --fs-body: 28rpx; --fs-lead: 32rpx;
  --fs-h3: 36rpx; --fs-h2: 40rpx; --fs-h1: 48rpx; --fs-display: 64rpx;
  --sp-1: 8rpx; --sp-2: 16rpx; --sp-3: 24rpx; --sp-4: 32rpx; --sp-5: 48rpx; --sp-6: 64rpx;
  --gutter: 32rpx;
}
.tick, .xlabel, .cover-tag { font-size: var(--fs-cap); }
```
- 首页的 40rpx 边距如果是刻意的“纸张留白”，在注释里写明，并用 `--gutter-wide: 40rpx` 表达，不要散落成魔法数。

### RU12 · P2 · 点按反馈覆盖率很低（10 / 209）
- 只有门、托盘按钮、stepper、home-btn 等少数元素有 `hover-class`。菜单商品行 `menu.wxml:31`、分类 `:20`、订单卡 `orders.wxml:9`、结算选项、后台列表、`.op` 全部没有，在弱网下用户容易重复点。
- **改法**：加一个全局反馈类，给可点的卡片和行批量补上。
```css
/* app.wxss */
.tap-hover { background: var(--sky-a35); }
.tap-dim { opacity: .7; }
```
```xml
<view class="goods-item" hover-class="tap-hover" hover-stay-time="80" …>
<view class="order" hover-class="tap-hover" …>
<text class="op" hover-class="tap-dim" …>
```

### RU13 · P2 · 仍有多处触控热区不足 88rpx（或 72rpx 文字链接）
| 位置 | 估算高度 | 改法 |
|---|---|---|
| `menu.wxss:33` `.pick`“选规格” | ≈60rpx | `min-height: 64rpx;` 再加 `.pick::after{content:'';position:absolute;inset:-12rpx -8rpx;}` |
| `menu.wxss:52` `.tray-btn` | 80rpx | 改用 `height: var(--hit)`，或保持 80 视觉加 `::after` 外扩 |
| `menu.wxss:56` 托盘“清空” | 56rpx | 删掉这条覆盖，回到 `.link` 的 72rpx |
| `index.wxss:70` 小票“地址/电话”行 | ≈63rpx | `.r-row{padding:18rpx 0;min-height:72rpx}` |
| `admin/products/products.wxss:8` 库存快改 `.stock` | ≈40rpx | `padding:12rpx 20rpx; position:relative;` + `::after{inset:-12rpx}`，它是店员最常点的快捷操作 |
| `admin/group-edit/group-edit.wxss:2` 日期 `.dt` | ≈56rpx | 改用全局 `.picker-box`（72rpx） |
| `admin/group-summary/group-summary.wxss:7` `.check` 34rpx | 整行可点但只有 ≈52rpx | `.bar .row{min-height:72rpx}` |
| `admin/fulfillment/fulfillment.wxss:9` `.order-ref` | ≈60rpx | `padding: 18rpx 0;` |
| `admin/order/order.wxss:13` `.qty-input` | ≈64rpx | `min-height:72rpx; box-sizing:border-box;`，或改用 stepper（见 RU15） |

### RU14 · P2 · 后台订单详情：操作扁平，危险操作和普通操作一样重
- `admin/order/order.wxml:14`：“打印标签 / 改单 / 退款 / 核销 / 发货管理 / 手工交寄”最多 6 个同级 `btn ghost block` 竖排，“归档”和“查看资金”是混在其中的文字链接。底栏 `:15` 又有一个主按钮。
- **问题**：后厨和前台要在一屏里找到“下一步”。退款这种不可逆操作和“打印标签”同样醒目，容易误触。
- **改法**：按“下一步 / 常用 / 危险”分三组。
```xml
<view class="card actions">
  <view class="adm-section">常用</view>
  <view class="act-grid">
    <button class="btn ghost small" bindtap="printLabels">打印标签</button>
    <button class="btn ghost small" bindtap="verify">核销</button>
    <button class="btn ghost small" bindtap="openChange">改单</button>
  </view>
  <view class="adm-section">资金</view>
  <button class="btn ghost block danger" bindtap="refund">退商品 / 单独退运费</button>
  <view class="row" style="justify-content:space-between">
    <text class="op" bindtap="viewFunds">顾客资金与充值</text><text class="op danger" bindtap="remove">归档订单</text>
  </view>
</view>
```
```css
.act-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16rpx; }
.btn.ghost.danger { color: var(--stamp-ink); border-color: var(--stamp-ink); }
```

### RU15 · P2 · 后台改单/退款表单：输入框没有标签，数量靠手打
- `admin/order/order.wxml:17`：省/市/区是三个 `.small-field`，没有 placeholder 和标签；“电话”没有 `type="number"`。`:16` 的退款数量用裸 `input`，可以输入超过 `maxQty` 的值；“原因”没有提示，也没有必填标记；“预计退款”和普通行一样重。
- **改法**：
```xml
<input class="small-field" placeholder="省" aria-label="省" … /><input class="small-field" placeholder="市" aria-label="市" … /><input class="small-field" placeholder="区" aria-label="区" … />
<input class="field-input" type="number" maxlength="11" … />
<!-- 数量改用组件，自动夹在 0..maxQty -->
<stepper value="{{item.selectedQty}}" min="0" max="{{item.maxQty}}" data-i="{{index}}" bind:change="refundQtyStep" />
<view class="field"><text class="field-label">原因<text class="req">*</text></text><input class="field-input" placeholder="如：顾客临时取消 / 缺货" … /></view>
<view class="between refund-total"><text>预计退款</text><price value="{{refundEstimate}}" size="md" /></view>
```

### RU16 · P2 · 菜单页在测试模式下比一屏高
- `pages/menu/menu.wxml:2`（`<mock-banner />` 在 `.page` 外）、`menu.wxss:1`（`.page{height:100vh}`）
- **问题**：横幅约 48rpx，加上 100vh，整页可以上下滑。两栏 scroll-view 和页面滚动打架，底部还被吃掉一截。目前所有测试都在测试模式下，验收时会直接碰到。
- **改法**：把横幅放进 flex 列。
```xml
<view class="page"><mock-banner /><view class="top">…
```
```css
mock-banner { flex-shrink: 0; }
```

### RU17 · P3 · 后台订单列表里“去发货 ›”像按钮但不是按钮
- `admin/orders/orders.wxml:45`：没有 `catchtap`，点了会冒泡到卡片，进入详情。
- **改法**：直接跳发货页，和“开始制作”等按钮行为一致。
```xml
<view wx:elif="{{item.status === 'paid' && !item.locked}}" class="btn small ghost" catchtap="goFulfillment" data-id="{{item._id}}">去发货 ›</view>
```

### RU18 · P3 · 后台首页菜单字体混用
- `admin/index/index.wxml:38-40`：“发货管理 / 核销管理 / 资金流水”是系统字体，其余 8 个是 `.hand`，同一网格里两种字体。
- **改法**：统一加 `class="hand"`，然后运行 `node tools/build-assets.mjs --fonts-only` 把字补进子集（CLAUDE.md 规定的流程）。

### RU19 · P3 · 视图层按钮的忙碌态只换文字，不禁用
- `admin/fulfillment/fulfillment.wxml:47`（保存配置）、`admin/verification/verification.wxml:15`（确认核销）、`admin/group-edit/group-edit.wxml:49`（保存/开团）、`pages/mine/mine.wxml:47` 都是 `view.btn`，`busy` 时只改文案。JS 有防连点，但视觉上仍然像可点。
- **改法**：
```xml
<view class="btn block {{busy ? 'disabled' : ''}}" aria-disabled="{{busy}}" bindtap="confirm">…</view>
```
- 或改用 `<button loading="{{busy}}" disabled="{{busy}}">`，和结算、退款保持一致。

### RU20 · P3 · 品牌一致性：“订单小票”只在首页有锯齿
- CLAUDE.md 要求保留“结算信封、订单小票”。首页 `index.wxss:65-69` 的 `.receipt` 有锯齿遮罩，但结算页“我的订单”（`checkout.wxml:28`，`checkout.wxss:30` 只有 padding）和订单详情的商品卡都是普通卡片。
- **改法**：把锯齿抽成全局类，用在结算汇总和订单详情金额卡上。
```css
/* app.wxss */
.receipt-edge { padding-bottom: 44rpx; -webkit-mask: radial-gradient(circle at 12rpx 100%, transparent 11rpx, #000 12rpx) -12rpx 0 / 24rpx 100% repeat-x; mask: radial-gradient(circle at 12rpx 100%, transparent 11rpx, #000 12rpx) -12rpx 0 / 24rpx 100% repeat-x; }
```
```xml
<view class="card receipt receipt-edge">…</view>
```
- 订单详情 `.h-t`（48rpx 系统字体）可以借参考图的“云 上 雪”留白，上下各加 `--sp-5` 的空间。

### RU21 · P3 · 弹层细节
- `components/sheet/sheet.wxss:27` 的 `.grip` 已定义但 WXML 里没用到（死样式），有标题的弹层也没有拖拽把手。
- 弹层打开后没有焦点管理，读屏仍能进入遮罩下的内容。
- **改法**：在无标题分支用上 `.grip`，或者删掉这条样式。根节点加 `aria-role="dialog" aria-modal="true" aria-label="{{title}}"`，遮罩加 `aria-hidden="true"`。

### RU22 · P3 · 首页 `.r-contact` 和电话行都调用 `call`，但语义不同
- `pages/index/index.wxml:103,107`：电话行写“联系 ›”，下面的“联系店家 · 电话 / 企业微信”也触发同一个事件。如果 `call` 打开的是 `contact-sheet`，电话行的文案“联系 ›”是对的；如果是直接拨号，就和下面的文案冲突。建议电话行直接拨号，下面那行打开联系弹层，两个入口各司其职。

### RU23 · P3 · 结算备注和若干输入框缺 `placeholder-class`，必填不一致
- `checkout.wxml:29` 的备注没有 `placeholder-class="placeholder"`，会退回到基础库的浅灰。商品编辑 `product-edit.wxml:19,43` 的名称和价格是必填，但没有 `.req`。团购编辑同理。
- **改法**：补上 `placeholder-class` 和 `<text class="req">*</text>`。备注加字数提示 `<text class="field-tip">{{remark.length}}/100</text>`。

### RU24 · P3 · 宽屏只限制了 `.page/.list`
- `app.wxss:205-207`：订单列表的 `.tabs`、首页的 `.doors`、`.bottom-bar`、托盘都没有限宽。在 iPad 或 PC 微信上，底栏会横跨整屏，和居中的内容错位。
- **改法**：
```css
@media (min-width: 600px) {
  .tabs, .bottom-bar, .tray { max-width: 560px; margin-left: auto; margin-right: auto; }
  .bottom-bar { left: 0; right: 0; }
}
```

### RU25 · P3 · WXML 可维护性：关键页面被压成超长单行
- 超过 400 字符的行：`admin/order/order.wxml` 11 行（最长 2351 字符）、`admin/settings/settings.wxml` 2 行（1986）、`admin/group-summary` 2 行（1385）、`pages/order/order.wxml` 5 行（1195）、`pages/checkout/checkout.wxml` 5 行（1069）、`pages/member/member.wxml` 3 行（1010）、`admin/finance` 5 行（870）。
- **问题**：结算和订单是资金关键路径，单行无法做逐元素审查和 diff，报问题也只能定位到“第 N 行”。
- **改法**：一次性格式化，每个元素一行（只换行，不改结构），之后在 `tools/check-frontend.cjs` 里限制行长不超过 240 字符。

### RU26 · P3 · 店员入口靠“连点 5 下底部小字”
- `pages/mine/mine.wxml:39`、`admin/staff/staff.wxml:2`
- 作为隐藏入口可以理解（防顾客误入），但店员很难发现，读屏也碰不到。建议保留隐藏手势，同时在邀请码分享文案里附一个带 `?join=1` 的路径，`mine.js` 在 `onLoad` 读到参数就直接打开“店员入口”弹层。

---

## 关键路径走查小结

| 路径 | 现状 | 主要缺口 |
|---|---|---|
| 首页 → 点单 → 托盘 → 结算 | 托盘抽屉、stepper 扩展热区、骨架/错误态（菜单）都好 | RU6 缺桌码、RU7 哑火按钮、RU8 不可用方式、RU9 地址字段、RU16 测试横幅 |
| 结算 → 付款 → 订单详情 | 报价变更弹窗确认、取消二次确认、取餐号大字、核销码二维码都到位 | RU1 列表失败误报、RU5 桌号章对比度、RU20 小票风格 |
| 团购 | 票根、倒计时、进度条、底栏接龙/分享并列 | 进度条 `--crust` 对 `--paper-2` 只有 2.36（非文字 3:1，P3，可改用 `--crust-deep`） |
| 后台出餐/核销/发货 | 待办计数、20 秒刷新、底部批量按钮、核销先预览再确认 | RU2 首页假状态、RU13 快改热区、RU14 操作分组、RU15 表单、RU17 假按钮 |

## 评分：76 / 100

| 维度 | 得分 / 满分 | 说明 |
|---|---|---|
| 品牌与视觉一致性 | 18 / 20 | 手绘风格保留完整；小票风格没有贯穿，后台字体混用 |
| 排版层级与间距 | 11 / 15 | 主次清楚；字号和间距档位太多，标题尺寸不统一 |
| 设计令牌 | 7 / 10 | 颜色令牌完善；布局令牌零使用，硬编码 hex 和半径残留 |
| 对比度 | 7 / 10 | 正文已达 AA；盖章、禁用选项、未选边框不达标 |
| 触控与安全区 | 9 / 10 | 安全区完整，主控件热区达标；少数次级控件不足 |
| 加载/空/错误态 | 6 / 10 | 详情页做得好；列表、首页、后台首页有假状态 |
| 结算与订单关键路径 | 10 / 12 | 报价确认、二次确认扎实；缺项引导和地址模型有坑 |
| 后台效率 | 7 / 8 | 批量底栏、待办、自动刷新都好；详情页操作扁平，表单无标签 |
| 无障碍 | 1 / 5 | 语义标注为 0 |
| **合计** | **76 / 100** | 可维护性（RU25）不计分，只作为审查风险提示 |

### 距 90 分还差什么（按投入产出排序）
1. **消除假状态（+4）**：RU1、RU2、RU3。顾客订单列表、后台首页、首页、会员、商品管理、营业数据统一用“骨架 → 数据 / 错误 + 重试”，开关在数据到达前禁用。
2. **无障碍最小集（+3）**：RU4、RU21。stepper、弹层关闭、底栏、自绘复选和单选补 `aria-role/label/selected/checked`，装饰图补 `aria-hidden`。
3. **对比度收尾（+2）**：RU5。盖章去掉透明度改用 `*-ink` 字色，`.choice.off` 改成虚线、不降透明度，加 `--line-ui` 让未选边框达到 3:1。
4. **结算引导（+2）**：RU6、RU7、RU8、RU9。缺桌码时给按钮，主按钮不哑火、点了指向缺的字段，不可用方式置灰并显示原因，地址位置和门牌分开。
5. **令牌与后台表单（+3）**：RU10、RU11（托盘、抽屉、书签改用 `--tabbar-h/--tray-h`，加字号和间距令牌，消灭 WXML 里的 hex），再加上 RU14、RU15（后台操作分组、退款和改单表单）。

完成第 1–3 项约 85 分，加上第 4 项约 87 分，第 5 项做完达到 90 分。以上都不需要改动手绘素材或品牌字体。

---

### 附：对比度计算脚本（/tmp/c.py 摘要）
WCAG 相对亮度 `L = 0.2126R + 0.7152G + 0.0722B`（sRGB 线性化），`ratio = (L1+0.05)/(L2+0.05)`。半透明前景先按 alpha 混到实际背景色上再算。主要结果：ink/paper 12.61，ink-2/paper 6.79，muted/paper 4.67，muted/card 4.96，muted/paper-2 4.28，sky-ink/paper 5.06，stamp-ink/card 5.58，白字/stamp-ink 5.91，stamp×0.85/card 3.24，stamp.blue×0.85/paper 3.79，choice.off 中 muted 2.17，line/card 1.32，ink-4/card 3.09，crust/paper-2 2.36。
