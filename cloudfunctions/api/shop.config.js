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

  // 店内USB标签打印客户端的HTTPS服务地址，开通printBridge后填写；留空时暂不配对电脑。
  LABEL_PRINT_SERVICE_URL: '',

  // 开店码：仅在店里还没有任何店员时有效，第一个输入的人成为店主；开店后立即失效，
  // 系统会自动生成随机店员码，店主在「店铺管理 → 店员」查看或更换。新部署请先改成只有你知道的码。
  // 同一个微信连续输错 5 次会被锁 1 小时。
  ADMIN_INVITE_CODE: 'YZC32FYR',

  // 一张订单最多多少件（所有规格数量合计），防止一单锁光当天库存；同一顾客最多同时保留3张未付款单
  MAX_ITEMS_PER_ORDER: 100,

  // 未付款订单多少分钟后自动取消（释放库存）
  UNPAID_TIMEOUT_MIN: 15,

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
  },
};
