// 评审5-订单 复现用例（只读业务代码，不改实现）。运行：
//   node --test docs/审计/评审5-订单-复现/r5-orders.test.js
// 断言写的是「期望的正确行为」：当前实现下失败即问题复现。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const E = require(path.resolve(__dirname, '../../../tools/test/orders6-env'));
const orders = E.lib('orders');
const finance = E.lib('finance');
const fulfillment = E.lib('fulfillment');
const admin = E.lib('admin');

const H = 3600e3;
async function seed({ fulfillments = ['express'], pickupStartAt = 0, pickupEndAt = 0 } = {}) {
  await E.put('users', 'alice', { role: 'customer' });
  await E.put('settings', 'shop', { shopName: '十一', shippingFee: 0, freeShippingOver: 0 });
  await E.put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1000, stock: 30 }],
  });
  await E.put('groups', 'g', {
    title: '团',
    startAt: E.env.clock - 1000,
    endAt: E.env.clock + 24 * H,
    allowedFulfillments: fulfillments,
    pickupStartAt,
    pickupEndAt,
    joined: 0,
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock: 10, sold: 0 }],
  });
}
async function groupOrder(fulfillment, qty, requestId) {
  const payload = {
    source: 'group',
    groupId: 'g',
    mode: 'takeout',
    fulfillment,
    ...(fulfillment === 'express' ? { address: E.address } : {}),
    items: [{ productId: 'p', skuId: 's', qty }],
  };
  const q = await orders.checkoutQuote('alice', payload);
  const o = await orders.createOrder('alice', { ...payload, quoteToken: q.quoteToken, requestId });
  await finance.payOrder('alice', { id: o._id });
  return o;
}

test.beforeEach(E.reset);
test.afterEach(E.restore);

test('R5-P3-1 已制作的团购单部分退款后手工返库：不应把参团人数减 1（订单仍有效）', async () => {
  await seed();
  const o = await groupOrder('express', 2, 'j1');
  assert.equal((await E.read('groups', 'g')).joined, 1);
  await fulfillment.startPreparation('boss', { id: o._id }); // 已开始制作 → 退款需验收返库
  const line = (await E.read('orders', o._id)).items[0];
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: '少做一个',
    requestId: 'rf1',
  });
  assert.equal(r.status, 'success');
  assert.equal(r.requiresReturn, true);
  await finance.returnRefundStock('boss', { refundId: r._id });
  const after = await E.read('orders', o._id);
  assert.equal(after.status, 'paid', '订单仍有 1 件未退');
  assert.equal((await E.read('groups', 'g')).items[0].sold, 1, '团已售回到 1');
  assert.equal((await E.read('groups', 'g')).joined, 1, '订单仍有效，参团人数不应减少');
});

test('R5-P3-1b 已制作的团购单整单退款后返库：参团人数应减 1（与未制作整单退款一致）', async () => {
  await seed();
  const o = await groupOrder('express', 2, 'j2');
  await fulfillment.startPreparation('boss', { id: o._id });
  const r = await finance.refundOrder('boss', { id: o._id, reason: '整单退', requestId: 'rf2' });
  assert.equal(r.status, 'success');
  await finance.returnRefundStock('boss', { refundId: r._id });
  assert.equal((await E.read('orders', o._id)).status, 'refunded');
  assert.equal((await E.read('groups', 'g')).joined, 0, '整单退完应退团');
});

test('R5-P3-2 团购自取：店员手工“取走”不应早于约定领取开始时间（扫码核销会拒绝）', async () => {
  await seed({ fulfillments: ['pickup'], pickupStartAt: E.env.clock + 5 * H, pickupEndAt: E.env.clock + 8 * H });
  const o = await groupOrder('pickup', 1, 'w1');
  await fulfillment.readyOrder('boss', { id: o._id });
  const code = (await fulfillment.verificationQrcode('alice', { id: o._id }).catch(() => null))?.code;
  if (code) {
    const pv = await fulfillment.verificationPreview('boss', { code });
    assert.equal(pv.canVerify, false, '扫码核销在窗口前被拒');
  }
  const err = await admin.serveOrder({ id: o._id }, 'boss').catch((e) => e);
  assert.ok(err instanceof Error, '手工取走也应按领取开始时间拒绝');
});
