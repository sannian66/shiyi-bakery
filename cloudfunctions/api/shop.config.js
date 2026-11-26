/**
 * ★ 店铺上线前需要改的配置都在这里 ★
 */
module.exports = {
  // 微信支付商户号（在「云开发控制台 → 设置 → 其他设置 → 微信支付配置」里绑定后填这里）
  // 留空时：如果 MOCK_PAY 为 true，就走「模拟支付」，点一下直接算付款成功，只能用来测试
  MCH_ID: '',

  // 模拟支付开关。正式收款前一定要改成 false！
  // 改成 false 后如果 MCH_ID 还是空的，下单时会提示「收款未开通」，不会出现白吃的单
  MOCK_PAY: true,

  // 允许模拟支付的云开发环境 ID 白名单（在「云开发控制台 → 设置」里复制，例如 'shiyi-test-xxxx'）。
  // 只有 MCH_ID 为空、MOCK_PAY 为 true、且当前环境在这里面，才会走模拟支付；其他环境一律按「收款未开通」拒绝下单。
  // 正式环境千万不要填进来。留空 = 任何环境都不能模拟付款。
  // 第二道确认：环境 ID 里要带 test / dev / staging / sandbox 字样；不带的测试环境，需在数据库 settings/secret 里加一项
  // mockPayEnv: '该环境 ID'，否则模拟付款会被拒绝，后台首页也会出现资金告警。
  MOCK_ENVS: [],

  // 店内USB标签打印客户端的HTTPS服务地址，开通printBridge后填写；留空时暂不配对电脑。
  LABEL_PRINT_SERVICE_URL: '',

  // 店员邀请码：在「我的 → 店员入口」输入这个码就会成为管理员（能退款、能看到顾客电话地址）。
  // 默认留空：留空时谁也不能用邀请码加入，直到店主在小程序「店铺管理 → 店员」里设置邀请码
  // （存在数据库 settings/secret，顾客读不到，也不会随代码包泄露）。不建议把真实邀请码写在这里。
  // 第一位店主不用这个码：见 docs/上线指南.md「第一次成为店主」，在数据库 settings/secret 写一次性 bootstrapCode。
  ADMIN_INVITE_CODE: '',

  // 店员单笔退款上限（分）：超过这个金额的退款（含改单退差价、合并退邮费）必须由店主操作。0 = 不限制（旧行为）
  STAFF_REFUND_LIMIT: 20000,
  // 店员同一订单累计、以及每位店员每天（北京时间）累计退款上限（分）。单订单累计沿用 STAFF_REFUND_LIMIT；
  // 当日累计默认是单笔上限的 3 倍，0 = 不限当日累计。超过都返回 NEED_OWNER，由店主操作。店主不受这些限制。
  STAFF_DAILY_REFUND_LIMIT: 60000,

  // 未付款订单多少分钟后自动取消（释放库存）
  UNPAID_TIMEOUT_MIN: 15,

  // 每位顾客同时最多几张未付款订单（超过提示先支付或取消上一单）。0 = 不限制
  UNPAID_ORDER_LIMIT: 3,
  // 每个规格一单最多买几份（商品规格或团购商品单独填了 maxPerOrder 时以那个为准）。0 = 只受库存和 99 份限制
  MAX_QTY_PER_SKU: 10,

  // 桌码小程序码打开的版本：release 正式版 / trial 体验版 / develop 开发版
  QRCODE_ENV: 'release',

  // 微信通知（订阅消息）：出餐 / 备好可取 / 发货时，给顾客的微信推一条消息。
  // id 留空 = 不通知。开通步骤见 docs/上线指南.md「开通微信通知」。
  // fields 的写法：左边是模板详情页里的字段名（如 thing1），右边是要填进去的内容，可选：
  //   ready（出餐 / 可取货）：pickupNo 取餐号、shop 店名、items 商品、tip 提示语、type 堂食或自取、
  //                           table 桌号、address 店铺地址、orderNo 订单号、amount 金额、time 时间
  //   shipped（已发货）：items 商品、expressCompany 快递公司、expressNo 快递单号、receiver 收件人、
  //                      address 收货地址、tip 提示语、orderNo 订单号、amount 金额、time 发货时间
  NOTIFY: {
    ready: { id: '', fields: {} },   // 例：{ character_string1: 'pickupNo', thing2: 'shop', thing3: 'tip' }
    shipped: { id: '', fields: {} }, // 例：{ thing1: 'items', thing2: 'expressCompany', character_string3: 'expressNo' }
    // 店主资金提醒（评审3 P2-2）：可用字段 title 标题、summary 首条异常、count 异常项数、time 时间、tip 处理提示。
    // 例：{ thing1: 'title', thing2: 'summary', number3: 'count', time4: 'time' }。不填则只在后台首页显示、记录不推送。
    fundsAlert: { id: '', fields: {} },
    // 改单补款提醒（评审4 P2-3）：店里改单需顾客补款时推给顾客。可用字段 orderNo 订单号、amount 需补金额、items 修改后商品、
    // deadline 补款截止时间、shop 店名、time 发送时间、tip 提示。例：{ character_string1: 'orderNo', amount2: 'amount', time3: 'deadline', thing4: 'tip' }。
    // 不填则不推送：后台首页列出“等顾客补款”的改单，顾客订单页顶部醒目提示，由店员联系顾客。
    changePayment: { id: '', fields: {} },
  },
};
