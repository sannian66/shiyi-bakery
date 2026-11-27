// 评审6（资金）复现公用环境：内存 SDK + 正式收款模式下单付款等样板。用例通过 = 问题仍存在。
'use strict';
const path = require('path');
const { mock, stubProviderReady } = require('../../../tools/test/helpers');
stubProviderReady();
const API_DIR = path.resolve(__dirname, '../../../cloudfunctions/api');
const api = require(API_DIR);
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const changes = require(path.join(API_DIR, 'lib/changes.js'));
const { C } = common;
const wxPay = mock.cloudPay;
const original = { ...wxPay };
const store = () => mock.__store();
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const realNow = Date.now;
const shopBackup = { ...shop };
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
  Object.assign(shop, shopBackup);
  delete process.env.INTERNAL_KEY;
}
const live = () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
};
const at = (t) => {
  Date.now = () => t;
};
const as = (openid) => {
  mock.__state.openid = openid;
};
async function createOrder(openid, p) {
  const q = await orders.checkoutQuote(openid, p);
  return orders.createOrder(openid, { ...p, quoteToken: q.quoteToken });
}
/** 正式收款下单并微信付款入账（qty 件 12 元的卷，自取）。 */
async function livePaid(qty = 1, openid = 'alice') {
  live();
  as(openid);
  const o = await createOrder(openid, {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
  });
  await finance.payOrder(openid, { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  return store().orders[o._id];
}
/** 查退款：未登记的号返回 REFUNDNOTEXIST，其余按 statuses。 */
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
const rejectRefund = async () => ({
  returnCode: 'SUCCESS',
  resultCode: 'FAIL',
  errCode: 'USER_ACCOUNT_ABNORMAL',
  errCodeDes: '退款请求失败',
});
const ledgers = () => Object.values(store().ledger || {});
module.exports = {
  mock,
  api,
  shop,
  common,
  orders,
  finance,
  changes,
  C,
  wxPay,
  store,
  put,
  setup,
  teardown,
  live,
  at,
  as,
  createOrder,
  livePaid,
  refundQueryFrom,
  rejectRefund,
  ledgers,
  M: 60e3,
  H: 3600e3,
};
