# 评审5 · UI 与交互体验

## 1. 对象与独立性声明

- 对象：`sannian66/shiyi-bakery` 分支 `audit/integration` @ `c285b99`；本报告在分支 `review/r5-ui`（自 c285b99 拉出）。
- 范围：顾客端（首页、点单、托盘、结算、订单列表/详情、团购列表/详情、会员/充值、我的、品牌故事）与后台 16 页的视觉一致性与风格还原、状态完整性、文案、金额与倒计时、可访问性、性能、导航与返回、异常恢复。
- 独立性：只读了 `CLAUDE.md`、`docs/参考风格图.jpg`、`miniprogram/`、`cloudfunctions/`（核对金额字段口径）、`tools/`（门禁与测试）。**未读** `docs/审计/` 下任何旧评审、复现、交接或审计报告，**未看** `review/*` 分支。代码注释里引用的旧评审编号只作为代码现状看待，不作为结论依据。
- 方法：WXML/WXSS/JS 静态阅读 + 用仓库自带 `tools/test/mp-harness.js`（vm 模拟逻辑层）与云函数纯函数做行为复现。**没有微信开发者工具和真机**，未做真机、渲染、读屏、支付验证；凡涉及渲染层表现的结论都标了“需真机确认”。
- 标准：按商业上线从严。不改业务代码，只新增本报告与复现脚本。

## 2. 门禁结果

| 门禁 | 命令 | 结果 |
|---|---|---|
| 业务测试 | `npm test`（Node 22.23） | 通过，625/625，0 fail |
| 前端检查 | `node tools/check-frontend.cjs` | 通过，126 项 + JS 语法与 JSON 全部通过 |
| Lint | `npm run lint` | 0 error / 0 warning（基线 0） |
| 循环依赖 | `npm run check:cycles` | 无新增 |
| 格式 | `npm run format:check` | 通过 |
| 包体（`tools/frontend-gates.cjs` 口径，未压缩源文件，已扣 packOptions.ignore） | `packageSizes()` | 主包 986,577 B ≈ 963 KB / 预算 1200 KB（80%）；admin 分包 359,092 B ≈ 351 KB / 500 KB（70%）；最大单图 story-750.jpg 61 KB / 100 KB |
| 复现脚本 | `node --test docs/审计/评审5-ui-复现/*.test.js` | 4/4 通过（通过=问题仍存在） |

包体构成说明：`styles/hand-font.js`（手写字体子集 Data URL）343 KB，占主包 36%；18 张 320×320（logo 400×400）PNG 图标合计约 330 KB。

## 3. 分项打分（每项满分 100，总分为平均）

| 分项 | 分 | 依据（要点） |
|---|---|---|
| 视觉一致性与风格还原 | 84 | 设计令牌、`.wobble/.stamp/.hand`、托盘/信封/小票/票根语言贯通前后台，配色与参考图（米白纸、深棕线、天空蓝水彩）一致；扣分：后台 emoji 残留、`.hand` 文本混入楷体字形（缺 `· → ›`）、字体启动替换会跳动、首页按店主决定改为商品照片轮播后与参考图的“水彩插画主视觉”有距离（按 CLAUDE.md 属既定取舍，不计问题） |
| 状态完整性（加载/空/错误/处理中/防连点） | 88 | 几乎所有页有骨架→数据/空/错误+重试三态，刷新失败保留旧数据加失败条；付款确认中/超时/轮询完整；`navigate` 800ms 防重复跳转；后台写操作普遍 busy 防护。扣分：首页门状态与点单页判定不一致、个别按钮无忙碌视觉态 |
| 文案统一与准确 | 80 | 总体口语化、统一（“没拿到 · 点这里重试”）。扣分：详情上限提示数字错误、外卖“休息中/暂停”混用、团购引导只讲邮寄、空营业时间“营业  · 点击导航”、故事图读屏替代文字与图片不符、故事图含绝对化宣传语 |
| 金额与倒计时展示 | 78 | 金额格式全端统一（util.money / fmt.wxs / price 组件同口径，负号前置），报价未就绪写“待核对”，倒计时只提交变化字段、到期只刷新一次后低频轮询。扣分：**订单详情小票商品行已扣优惠又单列“-优惠”，逐行相加对不上合计**（P2-1） |
| 可访问性（热区、对比度、字号） | 85 | 文字色经过 AA 校准（ink-2/muted/sky-ink/stamp-ink），字号档位统一（最小 22rpx），步进器/小按钮伪元素扩热区到 88rpx，aria-role/label 覆盖广，弹层对读屏隐藏/声明对话框。扣分：快递单号“复制”热区为 0 高度扩展、故事长图替代文字不准确、包内故事图不能放大 |
| 性能（setData 粒度、包体、图片、字体） | 82 | 托盘增量 setData、倒计时路径级 patch、列表缩略图 `_t_s`/`_t_m`、懒加载、字体不内联进 wxss，预算门禁在。扣分：343 KB 字体 Data URL 每次冷启动 require+解码（`HAND_FONT_URL` 默认空）、图标 320px 远大于显示尺寸（≤120rpx） |
| 导航与返回 | 88 | 无底栏页都有 home-btn，`util.back` 无上一页时 reLaunch，页面栈 9 层改 redirectTo，结算完成 redirect 到订单详情避免回退重复下单。扣分：结算页普通点单显示不可用的“堂食/外卖”切换签 |
| 异常恢复 | 83 | 报价变化弹窗确认、建单后金额不同提示“继续付款/稍后再付”、托盘被其他页清空检测、充值确认中本地持久化。扣分：**带 loading 的调用失败时错误 toast 可能被随后的 hideLoading 关掉**（P2-2，需真机确认）、拨号失败兜底不一致 |
| **总分** | **83.5** | (84+88+80+78+85+82+88+83)/8 |

## 4. 问题清单

统计：P0 0 条，P1 0 条，P2 3 条，P3 15 条。

### P2-1 订单详情小票：商品行显示已扣优惠的实付，下方又减一次“优惠”，逐行对不上合计

- 位置：`miniprogram/pages/order/order.wxml:72`；后台 `miniprogram/admin/order/order.wxml:40`（同写法）。金额来源 `cloudfunctions/api/lib/orders.js:178-181`（`netAmount = price*qty - 分摊优惠`）。
- 证据：行金额取 `item.netAmount`，随后 `wx:if="{{o.discountAmount}}"` 再列“-¥优惠”，最后“当前订单金额 = total”。例：30+20 元、满50减10 → 行显示 24、16，优惠 -10，合计 40；顾客按小票相加得 30。复现：`docs/审计/评审5-ui-复现/p2-1-order-lines-double-discount.test.js`。结算页行金额用 `price*qty`，与详情口径也不一致。
- 影响：有满减的订单（满减是店主常用活动）顾客会以为多收了钱，产生客诉；店员在后台详情也看到同样对不上的小票。
- 修复：小票行统一显示原价小计 `item.goodsAmount || price*qty`，“优惠”行保留；若想显示分摊后实付，则去掉单列优惠行改为行下小字“优惠后 ¥x”。后台退款弹层已有“按优惠后的实付退”说明，可在退款弹层里单独展示 net。

### P2-2 带 loading 的云函数调用失败时，错误提示可能被立即关掉（需真机确认）

- 位置：`miniprogram/utils/api.js:2-27`。
- 证据：链式顺序 `.catch` 里 `wx.showToast(错误)` → `.finally` 里 `wx.hideLoading()`。复现脚本记录到调用顺序 `showLoading → showToast:库存不足 → hideLoading`：`docs/审计/评审5-ui-复现/p2-2-loading-hides-error-toast.test.js`。微信 showLoading 与 showToast 共用一个提示层、同时只能显示一个，hideLoading 在部分基础库/机型上会把刚弹出的 toast 一并关闭（静态无法确证，需真机确认）。
- 影响：所有 `{ loading: ... }` 且非 silent 的调用的失败原因可能一闪而过或不显示：下单中（库存不足、超出范围）、确认支付、创建充值单、后台核销/退款/改单/交寄等。顾客看到“没反应”会重复点击。
- 修复：在 `.catch` 里先 `if (opts.loading) wx.hideLoading()` 再 `showToast`，`.finally` 只在成功路径隐藏（或用标志避免二次 hide）；补一条回归测试断言 hideLoading 先于 showToast。

### P2-3 品牌故事默认长图的内容风险：第三方动漫形象、绝对化宣传语，读屏替代文字不符

- 位置：`miniprogram/images/story-750.jpg`（由店主素材 `story.jpg` 派生）、`miniprogram/pages/story/story.wxml:15`（`sr-only` 文字）。
- 证据：图中使用了疑似《蜡笔小新》一家的人物形象；文案含“最新鲜最健康”“0添加”“纯天然材料”等绝对化/功效化表述。`sr-only` 写的是“每天只烤一炉，卖完就收工。详细内容请联系店家了解”，与图片实际文字不一致。
- 影响：商业上线后有著作权/商标与《广告法》绝对化用语风险（不是代码问题，但会随小程序发布）；读屏用户拿到的是错误内容。按 CLAUDE.md 素材不能由工具覆盖，需店主决定。
- 修复：提请店主替换为自有插画并改写宣传语（如“新鲜现烤”“不额外添加防腐剂”等可证实表述）；或改用店铺设置里的受控图文块（`brandStoryBlocks`）承载文字；`sr-only` 改为图片文字的逐句转写。

### P3-1 商品详情：托盘已有同规格时，数量上限和提示都按整份库存算

- 位置：`miniprogram/pages/menu/menu.wxml`（详情 footer 步进器 `max="{{detail.skus[detailSku].stock}}"`）、`miniprogram/utils/cart.js:28`。
- 证据：库存 5、托盘已有 3，详情里仍能选到 5，点“放进托盘”提示“最多还能买 5 份”（实际只能再加 2）。复现：`docs/审计/评审5-ui-复现/p3-detail-max-toast.test.js`。
- 修复：详情步进器 max 用 `stock - 托盘已有`；cart 提示改为 `最多还能再加 ${l.max - l.qty} 份`（为 0 时“托盘里已是全部库存”）。

### P3-2 首页“两扇门”的休息印章与点单页营业判定不一致

- 位置：`miniprogram/pages/index/index.wxml:81-93`。
- 证据：门的印章只看 `dineinOpen` / `pickupOpen && deliveryOpen` 开关，不看临时暂停 `temporarilyClosed` 与每周时段 `scheduleEnabled`；点单页用 `utils/shop-status.js` 的 `menuStatus`。临时暂停或营业时段外，首页门不盖章，进去才看到“休息中”。复现：`docs/审计/评审5-ui-复现/p3-home-door-status.test.js`。
- 修复：首页用 `menuStatus(settings, 'dinein'|'takeout')` 决定印章与 aria-label，并显示 `status.text`（如“明天 08:00 开始接单”）。

### P3-3 外卖模式关门时托盘按钮写“休息中”，关门条写“暂停”

- 位置：`miniprogram/pages/menu/menu.wxml:111`（`status.open ? '去结算' : '休息中'`），对照 `:23`。
- 修复：按钮与关门条同源：`mode === 'dinein' ? '休息中' : '暂停接单'`，或直接用 `status.text` 的短语。

### P3-4 结算页（普通点单）显示“堂食 / 外卖”切换签，另一项不可用

- 位置：`miniprogram/pages/checkout/checkout.wxml:12-15`（`canDinein/canTakeout` 默认 true）、`checkout.js:320-326`。
- 证据：普通点单两枚签都显示成可选，点另一枚只弹“请回菜单切换堂食或外卖”。假可点、违背所见即所得。
- 修复：`source === 'menu'` 时只显示当前方式的静态标签（或整行不显示），团购才显示可切换的 tablist。

### P3-5 营业时间/导航文案在缺数据时不成立

- 位置：`miniprogram/pages/checkout/checkout.wxml:58`（“营业 {{settings.hours}} · 点击导航”）、`miniprogram/pages/mine/mine.wxml:33`。
- 证据：未填营业时间显示“营业  · 点击导航”；未设坐标时整卡可点却无反应（`openMap` 静默返回）。
- 修复：`hours` 为空不渲染“营业”；无坐标不写“点击导航”、不加 hover/aria-role=button，或点了提示“店铺还没设置定位”。

### P3-6 拨号失败兜底不一致

- 位置：`miniprogram/pages/index/index.js:212`（`fail: () => {}`）、`miniprogram/admin/order/order.js:115,118`（无 fail）。对照 `components/contact-sheet/contact-sheet.js` 已有“没能拨号，号码已复制”。
- 影响：平板/PC 微信、模拟器上点“拨打 ›”毫无反应。
- 修复：抽成 `utils` 里的 `dial(phone)`（非取消失败复制号码），三处共用。

### P3-7 后台风格口径残留：emoji 与测试模式横幅

- 位置：`miniprogram/admin/index/index.wxml:14`（“🔔 资金异常微信提醒”）、`miniprogram/admin/products/products.wxml:40`（“✎”）；`admin/index/index.wxml` 未挂 `<mock-banner />`（用自有“注意”条，CLAUDE.md 要求每页顶部横幅）。
- 修复：🔔 改“注意”小印章或文字“提醒”；✎ 改“改”字或描边小图标；后台首页同样挂 `<mock-banner />`，自有提示保留为部署说明。

### P3-8 手写字体子集缺 `· → ›`，`.hand` 文本混入楷体；启动时字体替换会跳动

- 位置：`miniprogram/styles/hand-font.js` 头注释（“原字体没有的字：·→›«»”）；用到处 `pages/index/index.wxml:19`（日期“11 月 26 日 · 星期四”）、`:72`（“去接龙 →”）、`pages/mine/mine.wxml:17`（“→”）。字体在 `app.js` 启动后异步 `loadFontFace`，首屏先用楷体再换龙藏体（需真机确认跳动幅度）。
- 修复：`.hand` 文本里的箭头/间隔号用 `<text class="sym">` 包成系统字体或改用插画箭头；首页店名/门字体加载完成前可保留占位行高，避免替换时换行变化。

### P3-9 团购列表引导文案只描述邮寄

- 位置：`miniprogram/pages/groups/groups.wxml:4-5`（“一起接龙，统一烤、统一寄”“烤好就发”）。
- 证据：团购支持堂食/自取/快递（CLAUDE.md），到店领取的团看到“统一寄”会误解。
- 修复：改为不绑定履约方式的表述，如“一起接龙，截团后统一烤制，按团约定领取或寄出”。

### P3-10 包体与启动性能：字体 Data URL 与过大图标

- 位置：`miniprogram/styles/hand-font.js`（343 KB，主包 36%）、`miniprogram/config.js:7`（`HAND_FONT_URL: ''`）、`miniprogram/images/*.png`（320×320，显示多为 56–120rpx）。
- 影响：每次冷启动 require 并解码 343 KB 字符串；图标解码内存与包体浪费约 200 KB。预算仍有余量，不阻塞上线。
- 修复：上线前把 woff 子集放云存储/CDN 并填 `HAND_FONT_URL`（包内保留回退或改为只在低版本兜底）；图标按最大显示尺寸 ×3 导出（约 160px）或转 WebP，`check-frontend` 可加“图标像素不超过显示尺寸 3 倍”的门禁。

### P3-11 品牌故事默认图不能放大，750px 宽长图在 3x 屏偏糊

- 位置：`miniprogram/pages/story/story.js:15-18`（包内路径 `canPreview=false`）。
- 证据：图宽 750px，页面内显示宽约 686rpx（3x 屏约 1029px 物理像素），文字为图片内嵌，无法预览放大。
- 修复：随 P2-3 改为图文块；若保留长图，把默认图上传云存储以支持 `previewImage`，或导出 1080px 宽 JPEG（仍在 100 KB 单图预算内需压缩）。

### P3-12 快递单号“复制”热区不足

- 位置：`miniprogram/pages/order/order.wxml:27`（`class="link inline"`，`app.wxss` 中 `.link.inline` 为 `display:inline; min-height:0`，伪元素只扩 ±8rpx）。
- 修复：单号行改为整行可点复制（同订单号写法），或给该“复制”用块级 `.link`（≥72rpx）。

### P3-13 后台首页的部署级告警对所有店员显示且用技术术语

- 位置：`miniprogram/admin/index/index.wxml:41-52`（INTERNAL_KEY、`errors 集合（scope=maintenance）`、“api触发器和云函数日志”），云函数 `cloudfunctions/api/lib/admin.js:446-476` 对店员也返回。
- 影响：普通店员看到无法处理的红色告警，易恐慌或忽略；店主（不写代码）也难理解。
- 修复：这类告警只对 `isOwner` 显示，文案改成“支付/物流回调配置有问题，请联系开发者（截图本条）”，技术细节收进可展开的小字。

### P3-14 后台“确认已取消并解锁原单”“登记退回”无忙碌视觉态

- 位置：`miniprogram/admin/fulfillment/fulfillment.wxml:151,160`。逻辑上 `fulfillment.js:299-355` 已有 busy 防护，但按钮无 `disabled` 样式和“处理中…”文字，与同页“保存接口配置”不一致。
- 修复：同 `saveConfig` 写法加 `{{busy ? 'disabled' : ''}}`、`aria-disabled` 与“处理中…”。

### P3-15 首页日期只在 onLoad 计算，跨零点不更新

- 位置：`miniprogram/pages/index/index.js:44-50`。
- 影响：小程序后台保活跨夜后回到首页，主视觉日期仍是昨天（“今日出炉”语义随之错位）。
- 修复：`onShow` 里重算 `dateText`（值不变时不 setData）。

## 5. 做得好的地方（简记，供修复时保持）

- 金额：分存储、前端三处格式函数同口径，负号前置；报价未到不拿商品价冒充合计；QUOTE_CHANGED 与建单后金额变化分别有清楚的确认文案。
- 倒计时：只提交变化字段，到期刷新一次后 15/20/30 秒退避轮询并有上限，支付确认中禁用“去付款/取消”。
- 状态：首页缓存先渲染+骨架占位防跳动；订单列表切 tab 变淡不闪空；后台首页数据未到不显示 ¥0。
- 可访问性：令牌化对比度、热区伪元素、aria 覆盖率高且有门禁。

## 6. 复现脚本

目录：`docs/审计/评审5-ui-复现/`（说明见其中 README.md）

| 文件 | 对应问题 |
|---|---|
| `p2-1-order-lines-double-discount.test.js` | P2-1 |
| `p2-2-loading-hides-error-toast.test.js` | P2-2（调用顺序；渲染层效果需真机确认） |
| `p3-detail-max-toast.test.js` | P3-1 |
| `p3-home-door-status.test.js` | P3-2 |

其余问题为静态证据，已在问题条目中给出文件与行号。
