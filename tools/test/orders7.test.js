// fix/orders7 回归：评审5-订单（docs/审计/评审5-订单.md）P2-1、P3-1～P3-8。
// 评审复现脚本 r5-orders.test.js 断言的是“问题仍存在”，这里逐条改成修好后的正向断言。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./orders6-env');
const orders = E.lib('orders');
const finance = E.lib('finance');
const fulfillment = E.lib('fulfillment');
const admin = E.lib('admin');
const notify = E.lib('notify');
const dada = E.lib('integrations/dada');
const realDada = { ...dada };

const H = 3600e3;
async function seed({ fulfillments = ['express'], pickupStartAt = 0, pickupEndAt = 0, stock = 10 } = {}) {
  await E.put('users', 'alice', { role: 'customer' });
  await E.put('users', 'bob', { role: 'customer' });
  await E.put('settings', 'shop', { shopName: '十一', shippingFee: 0, freeShippingOver: 0 });
  await E.put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1000, stock: 300 }],
  });
  await E.put('groups', 'g', {
    title: '团',
    startAt: E.env.clock - 1000,
    endAt: E.env.clock + 72 * H,
    allowedFulfillments: fulfillments,
    pickupStartAt,
    pickupEndAt,
    joined: 0,
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock, sold: 0 }],
  });
}
async function groupOrder(fulfillment, qty, requestId, openid = 'alice') {
  const payload = {
    source: 'group',
    groupId: 'g',
    mode: 'takeout',
    fulfillment,
    ...(fulfillment === 'express' ? { address: E.address } : {}),
    items: [{ productId: 'p', skuId: 's', qty }],
  };
  const q = await orders.checkoutQuote(openid, payload);
  const o = await orders.createOrder(openid, { ...payload, quoteToken: q.quoteToken, requestId });
  await finance.payOrder(openid, { id: o._id });
  return E.read('orders', o._id);
}

test.beforeEach(E.reset);
test.afterEach(() => {
  Object.assign(dada, realDada);
  E.restore();
});

// ---------- P2-1 达达已过期 / 未知状态码 ----------
async function courierSetup() {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  await E.put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  await E.put('orders', 'c1o', {
    orderNo: 'c1o',
    openid: 'c1',
    source: 'menu',
    fulfillment: 'courier',
    mode: 'takeout',
    status: 'paid',
    total: 2000,
    paidAmount: 2000,
    shippingFee: 500,
    items: [{ productId: 'p', skuId: 's', name: '卷', qty: 1, price: 1500 }],
    address: E.address,
    paidAt: E.env.clock,
    transactionId: 'TX',
    shipmentId: 'D1',
    fulfillmentLocked: true,
    mock: false,
  });
  await E.put('shipments', 'D1', {
    batchId: 'B',
    fulfillment: 'courier',
    carrier: 'dada',
    orderIds: ['c1o'],
    state: 'courier_waiting',
    submittedAt: E.env.clock - 120e3,
    quoteId: 'Q',
    quotedFee: 600,
    totalShipping: 500,
    leaseUntil: 0,
    attempts: 1,
    integrationVersion: 'iv1',
    nextCheckAt: 0,
  });
}
const errorsOf = async (scope) => E.all('errors').filter((r) => r.scope === scope);

test('P2-1 达达查单返回 7（已过期）：记运单异常、首页告警；店员取消任务不再向平台发取消，订单回待配送可重新发单', async () => {
  await courierSetup();
  let cancelCalls = 0;
  Object.assign(dada, {
    query: async () => ({ exists: true, status: 7, provider: {} }),
    cancel: async () => {
      cancelCalls++;
      return { fee: 0 };
    },
  });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const s = await E.read('shipments', 'D1');
  assert.equal(s.state, 'exception');
  assert.equal(s.providerStatus, 7);
  assert.ok(s.unknownStatusAt > 0);
  assert.match(s.error, /已过期/);
  assert.equal(s.pollFailures, 0, '不再按查单失败无限退避');
  const o = await E.read('orders', 'c1o');
  assert.ok(o.logisticsExceptionAt > 0, '订单记运单异常');
  const ex = await fulfillment.transportExceptionAlert();
  assert.equal(ex.transportException, 1, '首页“运单异常”告警');
  assert.equal(ex.transportExceptionOrders[0].orderNo, 'c1o');
  assert.equal((await errorsOf('dada-status')).length, 0, '7 是已知含义（已过期），不当未知码写 errors');
  // 仍按较长间隔继续轮询
  assert.ok(s.nextCheckAt - E.env.clock >= 10 * 60e3 - 1);
  // 店员（非店主）直接取消任务：已过期不再调平台取消，订单回到待配送
  const r = await fulfillment.cancelShipment('staff', { id: 'D1' });
  assert.equal(r.shipment.state, 'cancelled');
  assert.equal(cancelCalls, 0);
  const after = await E.read('orders', 'c1o');
  assert.equal(after.shipmentId, '');
  assert.equal(after.fulfillmentLocked, false);
  assert.equal(after.logisticsExceptionAt, 0);
  assert.equal((await fulfillment.transportExceptionAlert()).transportException, 0);
});

test('P2-1 达达返回未知状态码：记运单异常、写 errors（同一状态只写一次），平台恢复已知状态后自动回到正常流程', async () => {
  await courierSetup();
  let status = 42;
  Object.assign(dada, { query: async () => ({ exists: true, status, provider: {}, riderName: '骑手' }) });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  let s = await E.read('shipments', 'D1');
  assert.equal(s.state, 'exception');
  assert.match(s.error, /无法识别的状态（42）/);
  assert.ok((await E.read('orders', 'c1o')).logisticsExceptionAt > 0);
  assert.equal((await fulfillment.transportExceptionAlert()).transportException, 1);
  const errs = await errorsOf('dada-status');
  assert.equal(errs.length, 1);
  assert.match(errs[0].msg, /42/);
  E.env.clock += 11 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  assert.equal((await errorsOf('dada-status')).length, 1, '同一未知状态不重复写 errors');
  // 平台恢复为“待取货”：回到等待骑手，清掉订单异常标记
  status = 2;
  E.env.clock += 11 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  s = await E.read('shipments', 'D1');
  assert.equal(s.state, 'courier_waiting');
  assert.equal(s.unknownStatusAt, 0);
  assert.equal(s.error, '');
  assert.equal((await E.read('orders', 'c1o')).logisticsExceptionAt, 0);
  // 之后骑手取货：照常发货
  status = 3;
  E.env.clock += 3 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  assert.equal((await E.read('orders', 'c1o')).status, 'shipped');
});

test('P2-1 未知状态码的运单店员取消任务：仍向平台发正式取消（不确定平台状态）', async () => {
  await courierSetup();
  let cancelCalls = 0;
  Object.assign(dada, {
    query: async () => ({ exists: true, status: 42, provider: {} }),
    cancel: async () => {
      cancelCalls++;
      return { fee: 0 };
    },
  });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const r = await fulfillment.cancelShipment('staff', { id: 'D1' });
  assert.equal(r.shipment.state, 'cancelled');
  assert.equal(cancelCalls, 1);
  assert.equal((await E.read('orders', 'c1o')).shipmentId, '');
});

// ---------- P3-1 参团人数按退款前后是否整单退判断 ----------
test('P3-1 已制作团购单部分退款后手工返库：订单仍有效，参团人数不变', async () => {
  await seed();
  const o = await groupOrder('express', 2, 'j1');
  assert.equal((await E.read('groups', 'g')).joined, 1);
  await fulfillment.startPreparation('boss', { id: o._id });
  const line = (await E.read('orders', o._id)).items[0];
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: '少做一个',
    requestId: 'rf1',
  });
  assert.equal(r.status, 'success');
  assert.equal(r.requiresReturn, true);
  assert.equal((await E.read('groups', 'g')).joined, 1, '部分退款不算退团');
  await finance.returnRefundStock('boss', { refundId: r._id });
  assert.equal((await E.read('orders', o._id)).status, 'paid');
  assert.equal((await E.read('groups', 'g')).items[0].sold, 1, '库存照常返还');
  assert.equal((await E.read('groups', 'g')).joined, 1, '仍有效的订单不算退团');
});

test('P3-1 已制作团购单整单退款：退款落账即减参团人数，之后手工返库不再重复减', async () => {
  await seed();
  await groupOrder('express', 1, 'other', 'bob');
  const o = await groupOrder('express', 2, 'j2');
  assert.equal((await E.read('groups', 'g')).joined, 2);
  await fulfillment.startPreparation('boss', { id: o._id });
  const r = await finance.refundOrder('boss', { id: o._id, reason: '整单退', requestId: 'rf2' });
  assert.equal(r.status, 'success');
  assert.equal((await E.read('orders', o._id)).status, 'refunded');
  assert.equal((await E.read('groups', 'g')).joined, 1, '整单退完减 1');
  assert.equal((await E.read('groups', 'g')).items[0].sold, 3, '已制作待验收，库存先不返');
  await finance.returnRefundStock('boss', { refundId: r._id });
  assert.equal((await E.read('groups', 'g')).joined, 1, '返库不重复减');
  assert.equal((await E.read('groups', 'g')).items[0].sold, 1);
});

test('P3-1 已制作团购单分两次退完：第二次退款（退完剩余）才减参团人数', async () => {
  await seed();
  const o = await groupOrder('express', 2, 'j3');
  await fulfillment.startPreparation('boss', { id: o._id });
  const line = (await E.read('orders', o._id)).items[0];
  const r1 = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: '一',
    requestId: 'rf3a',
  });
  await finance.returnRefundStock('boss', { refundId: r1._id });
  assert.equal((await E.read('groups', 'g')).joined, 1);
  await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: '二',
    requestId: 'rf3b',
  });
  assert.equal((await E.read('orders', o._id)).status, 'refunded');
  assert.equal((await E.read('groups', 'g')).joined, 0);
});
