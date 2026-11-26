# 【UI 与前端】独立评审 · shiyi-bakery `audit/integration`

> 只读评审，没有 commit 或 push，也没有阅读 docs/审计/。依据是 WXML、WXSS、JS 静态阅读，加上 `node tools/check-frontend.cjs`（46 项全过）和 `npm run lint`（通过）。没有微信开发者工具，也没有真机，所以凡写“需真机确认”的条目都只在代码层面确认了风险。

## 评分：78 / 100

**理由**：设计系统做得扎实。令牌覆盖字号、间距、颜色和布局常量，对比度按 AA 调过。加载、空、失败三态在订单、会员、后台首页、订单详情等页做了区分。定时器普遍有代次号或 hidden 守卫。下单有报价指纹、请求号和 QUOTE_CHANGED 确认，读屏语义的最小集也已覆盖。离商业级还差这几处：
- 点单页切换堂食或外卖时有竞态。切换失败后，页面会以新模式的名义继续显示旧模式的菜单。
- 商品编辑保存后约 700ms 内可以再点一次保存，库存增减量会被重复叠加。
- 菜单页看不到“休息中”，也拿不到最新库存。
- 价格旁标的“起”不是最低价。
- 隐私授权完全依赖平台默认弹窗。
- 首屏性能（360KB 内联字体、原图当缩略图）以及部分 CSS 兼容性没有处理。

---

## 问题清单

### P1

| # | 文件:行 | 问题 | 修复建议 |
|---|---|---|---|
| 1 | `miniprogram/admin/product-edit/product-edit.js:144-146` | `save()` 成功后立刻 `setData({saving:false})`，700ms 后才 `navigateBack`，这段时间里保存按钮重新可用。编辑已有商品时请求没有 requestId，后端 `mergeSkus` 按 `was + stock − stockBase` 合并（`cloudfunctions/api/lib/catalog.js:128-130`），所以第二次保存会把同一增减量再加一次。网络超时后重点保存也会重复叠加，库存因此出错。 | 成功后保持 `saving:true` 直到离开页面。编辑也带 requestId，后端做幂等。或者改成 `expectedStock` 比较后写入：不一致返回 `STOCK_CHANGED`，与 `adjustProductStock` 一致。 |
| 2 | `miniprogram/pages/menu/menu.js:110-116, 67-83`；`menu.wxml:23-24` | 切换堂食或外卖时，`switchMode` 先改了 `mode`，`sections` 和 `this.products` 却还是旧模式的。① 新菜单加载期间旧商品仍可点“+”，`quickChange` 会用旧商品和新 mode 写进新模式的托盘（例如只能堂食的商品进了外卖托盘）。② 加载失败时，错误态只在 `!sections.length` 时显示，于是顶部是“外卖”，下面却静默显示堂食菜单，没有任何提示。 | 切换时清空 `sections` 或加遮罩并禁止加购，同时把 `this.products` 置空。`sections` 非空时加载失败也要显示失败条和重试，并回滚 `mode`。 |

### P2

| # | 文件:行 | 问题 | 修复建议 |
|---|---|---|---|
| 3 | `miniprogram/pages/menu/menu.wxml`（全文没有用 `settings.*Open`）；`pages/index/index.wxml:78,85` | 首页门上盖了“休息中/暂停”章，但点进去照常进点单。菜单页不显示营业状态或下次营业时间，顾客加完托盘到结算时才知道不能下单。 | 菜单顶部加营业状态条（休息中、几点开始接单），加购和去结算按钮同步禁用或改文案。 |
| 4 | `miniprogram/pages/menu/menu.js:35-46`；`menu.json`（`disableScroll` 且没开下拉刷新）；`menu.js:53` | 回到点单 tab 时只要模式没变就不重新加载菜单，`onPullDownRefresh` 也永远不会触发（死代码）。一次会话里库存、售罄、上下架都是旧的，加购上限也按旧库存算。 | `onShow` 节流后重载，例如距上次加载超过 60 秒；或者给商品栏的 scroll-view 开 `refresher-enabled`。 |
| 5 | `pages/menu/menu.wxml:52-53`；`pages/groups/groups.wxml:20-21`；`pages/index/index.wxml:66-67, 110` | 价格旁的“起”取的是 `skus[0].price` 或 `items[0].price`，不一定是最低价，首页“今日出炉”还可能用到已售罄的规格。只有首页轮播算了最小值（`index.js:76`）。 | 统一用工具函数算可售规格的最低价，菜单、团列表、首页票根和货架共用。 |
| 6 | `miniprogram/pages/checkout/checkout.js:45` | 团购结算拉取团信息失败时 `catch (e) {}` 静默吞掉，`group` 为空，`updateOptions` 退回普通点单的“堂食/自取/跑腿”选项，页面上看不出失败。 | 失败时显示页级错误加重试，在团信息到位前不渲染取货方式和付款按钮。 |
| 7 | `miniprogram/pages/checkout/checkout.wxml:104-122` | 托盘为空时（从旧链接或分享进入、托盘已被清空）结算页没有空态，照样显示 0 元小票和付款按钮。 | `lines` 为空时显示空态和“回去挑面包”按钮。 |
| 8 | `miniprogram/pages/order/order.js:8-14, 19-20`；`order.wxml:3-5` | 非店员扫到核销码（只带 scene、没有 id）时只弹一个 toast，`load()` 因为没有 id 直接 return，页面停在骨架屏上。 | 没有 id 时设置 `loadError`（例如“这是到店核销码，请向店员出示”），并给出回首页按钮。 |
| 9 | 全项目没有 `wx.onNeedPrivacyAuthorization` 或自有隐私弹窗（grep 为空） | 用到的隐私接口有 `chooseAddress`、`chooseLocation`、`chooseMedia`、`setClipboardData`、`saveImageToPhotosAlbum`、`scanCode`。现在完全依赖平台默认弹窗和后台填写的隐私指引。顾客拒绝后，只有 `chooseAddress` 会引导去设置（`checkout.js:120`），`chooseLocation`、`useWechatAddress`、`mine.address` 失败时没有任何反馈。 | 在结算这类关键路径实现自有隐私弹窗（`onNeedPrivacyAuthorization` 加 `agreePrivacyAuthorization` 按钮），所有选择类接口失败都给出可理解的提示。上线前核对后台的隐私指引条目。 |
| 10 | `miniprogram/app.wxss:4` → `styles/font.wxss`（360KB base64） | 手写字体以内联 base64 形式放进 app.wxss，每个页面 WebView 都要解析一遍，首开和跳页都有开销，也挤占主包。 | 改用 `wx.loadFontFace({global:true})` 从云存储或 CDN 加载，同时保留系统楷体回退；或者再精简子集。 |
| 11 | `miniprogram/utils/upload.js:14`；菜单、订单、托盘缩略图（`menu.wxml:45`、`orders.wxml:18` 等） | 商品图按 1280px 上传，列表里 84–230rpx 的缩略图也直接加载原图 fileID，流量和解码开销都大。 | 上传时另存缩略图，或在展示时用云存储图片处理参数取小图，列表统一用缩略图。 |
| 12 | `components/sheet/sheet.wxss:1`、`pages/index/index.wxss:30`、`pages/menu/menu.wxss:31`、`admin/stats/stats.wxss:22`；另有 15 个 wxss 用了 flex `gap` | `inset` 和 flex `gap` 在 iOS 14.5 以下的 WKWebView 不支持。弹层遮罩 `.mask{inset:0}` 可能盖不住全屏，售罄和休息中的蒙层可能失效，间距可能塌掉。需真机确认。 | 把 `inset:0` 改成 `top/right/bottom/left:0`。关键布局的 `gap` 改用 margin，或者在后台把最低基础库和系统版本设高。 |
| 13 | `miniprogram/admin/orders/orders.wxml:48-50`；`orders.js:79-114` | 列表里的“开始制作/已备好/已出餐”一点就生效，没有确认，也不能撤销。“已出餐”会完成订单并通知顾客，高峰期容易误触。 | 不可逆的那一步（已出餐、完成）加轻确认，或者 toast 带“撤销”（几秒内可回退）。按钮加 loading 或禁用态，现在的 `lock` 只在逻辑上防连点，界面上看不出来。 |
| 14 | `miniprogram/admin/orders/orders.js:18-20, 64-65` | 新单提醒只在店员停留在“订单”页的待出餐或待配送 tab 时生效：每 20 秒轮询一次，只震动，没有声音。在后台首页、其他页或锁屏时都收不到提醒。 | 后台首页也轮询并显示待办角标，提醒时播放提示音（`InnerAudioContext`），给店员开订阅消息新单通知。 |
| 15 | `miniprogram/admin/group-summary/group-summary.js:32` | `refundMergedShipping` 返回后直接 `setInterval` 轮询，没有检查页面是否已隐藏或卸载。如果等待期间离开页面，定时器会泄漏，持续每 10 秒请求一次。 | 加 `this.visible` 或代次号守卫，与 `fulfillment.js` 的 `alive` 一致。 |
| 16 | `miniprogram/admin/product-edit/product-edit.js:23-49`；`admin/group-edit/group-edit.js` onLoad | 编辑页初始加载失败或商品不存在时没有错误态，表单是空的，标题却是“编辑商品”，店员可能把它当新表单填写后保存，覆盖原商品资料。 | 加载失败时显示错误加重试，并禁用保存。找不到商品时提示并返回列表。 |
| 17 | `miniprogram/admin/order/order.js:97` | 改单报价失效靠正则匹配错误文案（`/报价\|核算\|版本.../`）来判断，后端文案一改就失效：旧预览不会作废，店员会一直拿过期的 quoteToken 重试。 | 后端返回明确的错误码（如 `CHANGE_QUOTE_CHANGED`），前端用 `api.isCode` 判断。 |
| 18 | `miniprogram/utils/cart.js:47-57` | `cart.sync` 会悄悄删掉已下架的规格，并把数量压到当前库存以内，顾客不知道托盘变了。 | 返回变更摘要，页面提示“X 已售罄，已从托盘移除”或“Y 只剩 N 份”。 |

### P3

| # | 文件:行 | 问题 | 修复建议 |
|---|---|---|---|
| 19 | `pages/menu/menu.wxss:7,12`（.mode/.table 72rpx）；`pages/checkout/checkout.wxss:39`（.mode-chip 72rpx）、`:42`（.fulfill 约 74rpx）；`pages/group/group.wxss:19`（.group-cat 约 74rpx）；`pages/index/index.wxss:71`（.r-row 72rpx）；`components/home-btn/home-btn.wxss:3-6`（宽 54rpx） | 点按热区不到 88rpx。 | 设 `min-height: var(--hit)`，或用伪元素扩展热区。书签按钮向右扩到 88rpx 宽。 |
| 20 | `pages/mine/mine.wxml:20,22-25`；`pages/groups/groups.wxml:7`；`pages/group/group.wxml:28`；`pages/index/index.wxml:119`（地址行） | 可点的 view 缺少 `aria-role="button"`，团购分类缺少 `tab`/`aria-selected` 语义。 | 补上语义属性，并纳入 check-frontend 的静态规则。 |
| 21 | `pages/index/index.wxml:130` | `settings.slogan` 是店主可改的动态文案，却用了 `.hand` 字体子集，缺字时会混入楷体。这违反了项目自己的“动态文字不用 .hand”规则。 | 只有默认文案用 `.hand`，自定义文案改用系统字体。 |
| 22 | `pages/story/story.js:4`；`story.wxml:5` | 没有配置品牌故事图时，`previewImage` 传入的是包内路径 `/images/story.jpg`，预览接口不支持这种路径。故事长图也没有文字替代。 | 包内图不开预览，或者先换成可访问的 URL。给图片加 `aria-label` 或文字版。 |
| 23 | `pages/orders/orders.js:14-17` | 每次 `onShow` 都把列表重置到第 1 页。用户翻到第 3 页后点进详情再返回，列表被截回 20 条。 | 从详情返回时只刷新已加载的范围，或保留分页、只更新状态。 |
| 24 | `custom-tab-bar/index.js`、`pages/menu/menu.js:155-156` | 托盘角标只在点单页的底栏实例上设置，首页、订单、我的这几页的底栏看不到托盘件数。 | 各 tab 页 `onShow` 时用 `cart.summary` 同步 badge。 |
| 25 | `components/sheet/sheet.wxml:2` | 只有遮罩 `catchtouchmove`，在弹层头部或底部操作区拖动时，下层页面会跟着滚动。 | 弹层根节点加 `catchtouchmove`（body 的 scroll-view 不受影响），或用 `page-meta` 锁住页面滚动。 |
| 26 | `pages/order/order.wxml:92-93` | 订单详情的“足额余额支付”没有像结算页那样检查余额是否足够并引导充值，余额不足时只能等服务端报错。 | 复用结算页的 `insufficient` 逻辑和样式。 |
| 27 | `admin/order/order.js:99,111,112` | `cancelChange`、`remove`、`restore` 没有 busy 守卫，也没有按钮禁用态。 | 统一走 `guarded`/`busy`。 |
| 28 | `admin/orders/orders.js:106-114`（`deliver` 在 WXML 里没有入口）；`pages/order/order.js:7`（`fresh` 没被用到） | 死代码。 | 删除，或补上入口（例如跑腿单的“已送达”）。 |
| 29 | `pages/mine/mine.js:19` | “收货地址”宫格选完地址后没有任何反馈，拒绝授权时也没有引导。 | 选完后 toast“已保存为默认收货地址”，拒绝授权时引导去设置。 |
| 30 | `admin/settings/settings.wxml:119-199`、`admin/fulfillment/fulfillment.wxml:4,168,176,182`、`admin/group-edit/group-edit.wxml:82,117` 等 | 后台还有不少内联 `style="margin…rpx"`，没走间距令牌，与 RU10/RU11 的令牌化目标不一致。 | 收进各页 wxss 的类，并用令牌。 |
| 31 | `admin/product-edit/product-edit.js` | 商品编辑页没有“未保存离开”提醒，店铺设置页有（`settings.js:160`）。 | 表单脏了以后调用 `wx.enableAlertBeforeUnload`。 |

---

## 要达到 ≥90 还差什么（按优先级）

1. **修掉两个 P1**：商品编辑保存要防重复提交并做幂等（前后端一起）；点单页切换模式时要清空或锁住旧菜单，切换失败要给错误态。
2. **点单信息实时又可信**（#3、#4、#5、#18）：菜单显示营业状态并禁用下单，回到点单页时节流刷新库存，“起”价取最低价，托盘被同步修改时告诉顾客。
3. **补齐结算和订单路径上的异常态**（#6、#7、#8、#26）：团信息加载失败、空托盘、只扫码没有订单号、余额不足，都要有明确的页面状态和下一步。
4. **隐私合规闭环**（#9）：自有隐私弹窗，所有选择类和授权类接口失败时都要有引导；对照后台的隐私指引逐项核对。
5. **性能**（#10、#11）：字体不再内联进 app.wxss，列表改用缩略图。主包目前约 1.05MB，有余量，但首开解析和流量要优化。
6. **兼容性**（#12）：去掉 `inset`，关键处的 flex `gap` 改用 margin，在 iOS 14 低版本和安卓真机上过一遍弹层、蒙层和间距。
7. **后台易用性**（#13、#14、#15、#16、#17）：不可逆操作加确认或撤销，新单提醒覆盖后台各页并带声音，补上轮询泄漏守卫，编辑页失败要有错误态，错误判断改用错误码。
8. **收尾**（P3 各项）：热区统一到 88rpx 以上，补全读屏语义，清理死代码和内联样式，并把这些规则加进 `check-frontend.cjs`，防止回退。
9. **真机验收**：在微信开发者工具和 iOS/安卓真机上跑一遍完整的下单、支付、核销、退款路径，确认 `button[disabled]` 样式、底栏和托盘与安全区的叠放、胶囊避让、键盘弹起时弹层里输入框不被遮挡。
