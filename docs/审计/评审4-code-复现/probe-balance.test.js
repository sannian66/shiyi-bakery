// 评审4-code 复现探针：乐观并发下余额支付两单（余额只够一单）。只读业务代码，不改动。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const T = path.resolve(__dirname, '../../../tools/test');
const mock = require(path.join(T, 'mock-sdk'));
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? path.join(T, 'mock-sdk.js') : resolve.call(this, req, ...rest);
};
const API = path.resolve(__dirname, '../../../cloudfunctions/api');
const shop = require(path.join(API, 'shop.config.js'));
const common = require(path.join(API, 'lib/common.js'));
const orders = require(path.join(API, 'lib/orders.js'));
const finance = require(path.join(API, 'lib/finance.js'));
const fulfillment = require(path.join(API, 'lib/fulfillment.js'));
fulfillment.providerReady = async () => ({ ready: true });
const store = () => mock.__store();
const put = (c, id, data) => common.C(c).doc(id).set({ data });
async function create() {
  const p = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty: 1 }] };
  const q = await orders.checkoutQuote('alice', p);
  return orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
}
test('余额只够一单时，两单并发余额支付不会扣成负数', async () => {
  mock.__reset();
  common.resetSecretCache && common.resetSecretCache();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  shop.UNPAID_ORDER_LIMIT = 0;
  mock.__state.openid = 'alice';
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer', balance: 1200 });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', { latitude: 30, longitude: 120 });
  const a = await create();
  const b = await create();
  Object.assign(mock.__state, { txMode: 'optimistic', txYield: true, txRetries: 2 });
  const rs = await Promise.allSettled([a, b].map((o) => finance.payOrder('alice', { id: o._id, method: 'balance' })));
  const u = store().users.alice;
  const paid = Object.values(store().orders).filter((o) => o.status === 'paid').length;
  console.log(
    'results',
    rs.map((r) => r.status + ':' + (r.reason ? r.reason.message : JSON.stringify(r.value))),
    'balance',
    u.balance,
    'paid',
    paid,
    'tx',
    mock.__txStats(),
  );
  assert.ok((u.balance || 0) >= 0, '余额不为负');
  assert.ok(paid <= 1, '最多一单付款成功');
});
