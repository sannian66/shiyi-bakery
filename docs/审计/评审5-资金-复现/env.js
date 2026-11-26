// 评审5（资金）复现脚本公用环境：内存 SDK + 正式收款模式下一笔已付款订单。只读业务代码，不改任何业务文件。
'use strict';
const path = require('path');
const { mock, stubProviderReady } = require('../../../tools/test/helpers');
stubProviderReady();
const API_DIR = path.resolve(__dirname, '../../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const changes = require(path.join(API_DIR, 'lib/changes.js'));
const wxbill = require(path.join(API_DIR, 'lib/wxbill.js'));
const { C } = common;

const wxPay = mock.cloudPay;
const original = { ...wxPay };
const store = () => mock.__store();
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const realNow = Date.now;

async function setup() {
  Date.now = realNow;
  mock.__reset();
  common.resetSecretCache();
  Object.assign(wxPay, original);
  delete wxPay.downloadBill;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  process.env.INTERNAL_KEY = 'test-internal-key-0123456789abcdefXYZ';
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', {
    rechargeOpen: true,
    topupTiers: [10000],
    memberLevels: [],
    latitude: 30,
    longitude: 120,
    deliveryTiers: [{ maxM: 5000, fee: 500 }],
    deliveryMaxM: 5000,
  });
}
function teardown() {
  Date.now = realNow;
  Object.assign(wxPay, original);
  delete process.env.INTERNAL_KEY;
}
const live = () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
};
async function createOrder(openid, p) {
  const q = await orders.checkoutQuote(openid, p);
  return orders.createOrder(openid, { ...p, quoteToken: q.quoteToken });
}
/** 正式收款模式下单并微信付款入账（qty 件 12 元的卷，自取）。 */
async function livePaid(qty = 1) {
  live();
  mock.__state.openid = 'alice';
  const o = await createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
  });
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  return store().orders[o._id];
}
/** 查退款：未提交过的号返回 REFUNDNOTEXIST（微信确认没有这笔），其余按 statuses 表。 */
function refundQueryFrom(statuses, fees = new Map()) {
  return async (p) => {
    const s = statuses.get(p.outRefundNo);
    if (!s) return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'REFUNDNOTEXIST', errCodeDes: '退款不存在' };
    return {
      returnCode: 'SUCCESS',
      resultCode: 'SUCCESS',
      refund_count: 1,
      out_refund_no_0: p.outRefundNo,
      refund_status_0: s,
      refund_fee_0: fees.get(p.outRefundNo),
      refund_success_time_0: '2026-11-26 10:00:00',
    };
  };
}
const H = 3600e3;
const y = (f) => '`' + (f / 100).toFixed(2);
const TRADE_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,订单金额,代金券金额,商品名称,商户数据包,手续费,费率';
const REFUND_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,' +
  '应结订单金额,代金券金额,退款申请时间,退款成功时间,微信退款单号,商户退款单号,退款金额,充值券退款金额,退款类型,退款状态,商品名称,商户数据包,手续费,费率,订单金额,申请退款金额';
const tradeRow = (no, fen) =>
  [
    '`x',
    '`a',
    '`1',
    '`m',
    '`',
    '`TX' + no,
    '`' + no,
    '`o',
    '`JSAPI',
    '`SUCCESS',
    '`CFT',
    '`CNY',
    y(fen),
    '`0.00',
    '`b',
    '`',
    '`0.00',
    '`0.60%',
  ].join(',');
const refundRow = (payNo, refundNo, fen, state) =>
  [
    '`x',
    '`a',
    '`1',
    '`m',
    '`',
    '`TX' + payNo,
    '`' + payNo,
    '`o',
    '`JSAPI',
    '`REFUND',
    '`CFT',
    '`CNY',
    y(0),
    '`0.00',
    '`申请',
    '`',
    '`WX' + refundNo,
    '`' + refundNo,
    y(fen),
    '`0.00',
    '`ORIGINAL',
    '`' + state,
    '`b',
    '`',
    '`0.00',
    '`0.60%',
    y(fen),
    y(fen),
  ].join(',');

module.exports = {
  mock,
  shop,
  common,
  orders,
  finance,
  changes,
  wxbill,
  wxPay,
  original,
  store,
  put,
  setup,
  teardown,
  live,
  livePaid,
  refundQueryFrom,
  H,
  TRADE_HEAD,
  REFUND_HEAD,
  tradeRow,
  refundRow,
};
