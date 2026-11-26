const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const R = '/workspace/projects/10981e56-de29-4f3c-975c-a82bb904b6d5/work/wt/review-orders';
const path = require('path');
const mock = require(R + '/tools/test/mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve(R + '/tools/test/mock-sdk') : resolve.call(this, req, ...rest);
};
const load = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './fulfillment' && parent && /lib\/orders\.js$/.test(parent.filename))
    return { providerReady: async () => ({ ready: true }) };
  return load.call(this, req, parent, ...rest);
};
const API = R + '/cloudfunctions/api';
const shop = require(API + '/shop.config.js');
const common = require(API + '/lib/common.js');
const { C } = common;
const orders = require(API + '/lib/orders.js');
const finance = require(API + '/lib/finance.js');
const changes = require(API + '/lib/changes.js');
const catalog = require(API + '/lib/catalog.js');
const store = () => mock.__store();
const put = (coll, id, data) => C(coll).doc(id).set({ data });
let clock;
test.beforeEach(async () => {
  mock.__reset();
  common.resetSecretCache();
  mock.__state.getHook = null;
  clock = 1800000000000;
  Date.now = () => clock;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('settings', 'shop', { memberLevels: [], fullReduceTiers: [{ over: 2000, off: 300 }] });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [
      { id: 's', name: '单个', price: 1000, stock: 30 },
      { id: 't', name: '大', price: 1000, stock: 30 },
    ],
  });
  await put('groups', 'g', {
    title: '团',
    startAt: clock - 1000,
    endAt: clock + 86400e3,
    allowedFulfillments: ['pickup'],
    pickupStartAt: clock,
    pickupEndAt: clock + 2 * 86400e3,
    joined: 0,
    items: [
      { productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock: 10, sold: 0 },
      { productId: 'p', skuId: 't', name: '卷', skuName: '大', price: 1000, stock: 10, sold: 0 },
    ],
  });
});
async function place(p) {
  mock.__state.openid = 'alice';
  const q = await orders.checkoutQuote('alice', p);
  const o = await orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
  await finance.payOrder('alice', { id: o._id });
  return store().orders[o._id];
}
test('团购改单整单换品：参团人数被误减', async () => {
  const o = await place({
    source: 'group',
    groupId: 'g',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  assert.equal(store().groups.g.joined, 1);
  const p = { id: o._id, items: [{ productId: 'p', skuId: 't', qty: 1 }], requestId: 'c1' };
  const pv = await changes.previewOrderChange('boss', p);
  await changes.createOrderChange('boss', { ...p, quoteToken: pv.quoteToken });
  console.log(
    'order status',
    store().orders[o._id].status,
    'items',
    store().orders[o._id].items.map((i) => i.skuId),
    'joined',
    store().groups.g.joined,
  );
  assert.equal(store().groups.g.joined, 0);
});
test('部分退款后满减失效：不改任何商品的“改单”向顾客要补款', async () => {
  const o = await place({
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [
      { productId: 'p', skuId: 's', qty: 1 },
      { productId: 'p', skuId: 't', qty: 1 },
    ],
  });
  console.log('total', o.total, 'discount', o.discountAmount);
  await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'rf1',
    reason: 'x',
  });
  const cur = store().orders[o._id];
  console.log('refunded', cur.refundAmount);
  const pv = await changes.previewOrderChange('boss', { id: o._id, remark: '只改备注' });
  console.log('preview difference for remark-only change:', pv.difference);
  assert.ok(pv.difference > 0);
});
