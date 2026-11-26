// fix/orders4 履约回归：达达平台侧取消提醒与重发、运单状态并发（内存数据库与假物流适配器，不向平台创建真实运单）。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const { C } = require('../../cloudfunctions/api/lib/common');
const fulfillment = require('../../cloudfunctions/api/lib/fulfillment');
const admin = require('../../cloudfunctions/api/lib/admin');
const kuaidi = require('../../cloudfunctions/api/lib/integrations/kuaidi100');
const dada = require('../../cloudfunctions/api/lib/integrations/dada');
const real = { kuaidi: { ...kuaidi }, dada: { ...dada }, now: Date.now, MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY };
let clock, platform;
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const read = async (coll, id) => (await C(coll).doc(id).get()).data;
const config = () => ({
  version: 'iv1',
  kuaidi100: {
    enabled: true,
    key: 'k',
    secret: 's',
    printerId: 'p',
    callbackUrl: 'https://x.test/cb',
    defaultWeightKg: 1,
    sender: { name: '店', phone: '13800000000', address: '地址' },
    carriers: [{ code: 'shunfeng', name: '顺丰速运', partnerId: 'pid', tempId: 't' }],
  },
  dada: {
    enabled: true,
    appKey: 'a',
    appSecret: 'b',
    sourceId: 'c',
    shopNo: 'd',
    environment: 'production',
    callbackUrl: 'https://x.test/cb',
    defaultWeightKg: 1,
  },
});
const address = {
  name: '顾客',
  phone: '13900000000',
  province: '省',
  city: '市',
  district: '区',
  detail: '1号',
  lat: 30,
  lng: 120,
};
const order = (id, patch = {}) =>
  put('orders', id, {
    orderNo: id,
    openid: 'c-' + id,
    source: 'menu',
    fulfillment: 'courier',
    mode: 'takeout',
    status: 'paid',
    total: 2000,
    paidAmount: 2000,
    shippingFee: 500,
    items: [{ productId: 'p', skuId: 's', name: '卷', qty: 1, price: 1500 }],
    address,
    paidAt: clock,
    readyAt: clock,
    preparationStatus: 'ready',
    transactionId: 'TX',
    ...patch,
  });

test.beforeEach(async () => {
  mock.__reset();
  clock = 1800000000000;
  Date.now = () => clock;
  shop.MCH_ID = '1900000000';
  shop.MOCK_PAY = false;
  platform = { status: 2, deductFee: 0, cancels: 0 };
  const c = config();
  await put('settings', 'integrations', c);
  await put('settings', 'iv1', c);
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  Object.assign(dada, {
    quote: async () => ({ quoteId: 'Q', fee: 800, expiresAt: clock + 180e3 }),
    create: async () => ({ accepted: true }),
    query: async () => ({
      exists: true,
      status: platform.status,
      actualFee: 800,
      provider: { deductFee: platform.deductFee },
    }),
    cancel: async () => {
      platform.cancels++;
      platform.status = 5;
      return { fee: 0 };
    },
  });
});
test.afterEach(() => {
  Object.assign(kuaidi, real.kuaidi);
  Object.assign(dada, real.dada);
  Date.now = real.now;
  shop.MCH_ID = real.MCH_ID;
  shop.MOCK_PAY = real.MOCK_PAY;
});

async function dispatch(id, requestId) {
  await fulfillment.createShipmentBatch('boss', { orderIds: [id], requestId, kind: 'courier' });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  return (await read('orders', id)).shipmentId;
}

// ---------- O4-P2 达达平台侧取消 ----------
test('O4-P2 配送平台侧取消（店里没发起）：订单退回待配送、首页告警列出订单；重新发单后告警消失', async () => {
  await order('o1');
  const sid = await dispatch('o1', 'r1');
  assert.equal((await read('shipments', sid)).state, 'courier_waiting');
  platform.status = 5; // 骑手久未接单，平台取消
  clock += 3 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const s = await read('shipments', sid),
    o = await read('orders', 'o1');
  assert.equal(s.state, 'cancelled');
  assert.equal(s.cancelledBy, 'platform');
  assert.ok(s.platformCancelledAt);
  assert.match(s.error, /配送平台已取消/);
  assert.equal(o.shipmentId, '');
  assert.equal(o.courierCancelledAt, clock);
  let d = await admin.dashboard();
  assert.equal(d.courierCancelled, 1);
  assert.deepEqual(
    d.courierCancelledOrders.map((x) => x.orderNo),
    ['o1'],
  );
  // 发货页的订单引用带标记，可以直接重新发单
  const page = await fulfillment.fulfillmentOrders('boss', { scope: 'delivery' });
  assert.ok(page.groups.some((g) => g.orders.some((x) => x._id === 'o1' && x.courierCancelledAt)));
  assert.ok(page.shipments.some((x) => x._id === sid && x.platformCancelledAt));
  platform.status = 2;
  const again = await dispatch('o1', 'r2');
  assert.notEqual(again, sid);
  assert.equal((await read('orders', 'o1')).courierCancelledAt, 0);
  d = await admin.dashboard();
  assert.equal(d.courierCancelled, 0);
});

test('O4-P2 店里自己取消的配送不算平台取消，不告警', async () => {
  await order('o2');
  const sid = await dispatch('o2', 'r1');
  await fulfillment.cancelShipment('boss', { id: sid });
  assert.equal(platform.cancels, 1);
  const s = await read('shipments', sid);
  assert.equal(s.state, 'cancelled');
  assert.ok(!s.platformCancelledAt);
  assert.equal((await read('orders', 'o2')).courierCancelledAt, 0);
  assert.equal((await admin.dashboard()).courierCancelled, 0);
});

test('O4-P2 平台取消时订单正在退款（资金锁）：暂不释放但记下平台已取消并告警，解锁后下一次查单释放', async () => {
  await order('o3');
  const sid = await dispatch('o3', 'r1');
  await C('orders')
    .doc('o3')
    .update({ data: { pendingRefundId: 'F1', financialLock: true } });
  platform.status = 5;
  clock += 3 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  let s = await read('shipments', sid);
  assert.notEqual(s.state, 'cancelled');
  assert.ok(s.platformCancelledAt);
  assert.match(s.error, /配送平台已取消/);
  assert.equal((await admin.dashboard()).courierCancelled, 1);
  await C('orders')
    .doc('o3')
    .update({ data: { pendingRefundId: '', financialLock: false } });
  clock += 60 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  s = await read('shipments', sid);
  assert.equal(s.state, 'cancelled');
  assert.equal((await read('orders', 'o3')).courierCancelledAt, clock);
  assert.equal((await admin.dashboard()).courierCancelled, 1, '只算一次（运单已释放，订单待重发）');
});

// ---------- O4-P3 运单状态并发 ----------
test('O4-P3 发单后骑手立即取货的回调先到：发单收尾不把订单从“配送中”改回“等待骑手”', async () => {
  await order('o4');
  dada.verifyCallback = () => true;
  dada.create = async (c, s) => {
    platform.status = 3; // 平台秒接单并取货，回调先于发单收尾到达
    await fulfillment.handleCallback({ order_id: s._id, signature: 'sig', update_time: Math.floor(clock / 1000) });
    return { accepted: true };
  };
  const sid = await dispatch('o4', 'r1');
  const o = await read('orders', 'o4'),
    s = await read('shipments', sid);
  assert.equal(s.state, 'in_transit');
  assert.equal(o.logisticsStatus, 'in_transit');
  assert.equal(o.status, 'shipped');
  assert.equal(o.deliveryCostIncurred, true);
});

test('O4-P3 取消待确认的快递面单不能复打（复打会把状态改回“正在打印”绕开取消核对）', async () => {
  await order('e1', { source: 'group', groupId: 'g', fulfillment: 'express' });
  await put('shipments', 'S1', {
    batchId: 'B',
    fulfillment: 'express',
    carrier: 'shunfeng',
    orderIds: ['e1'],
    state: 'cancellation_check',
    taskId: 'T1',
    waybill: 'W1',
    submittedAt: clock - 60e3,
    printAttempts: 1,
    leaseUntil: 0,
    integrationVersion: 'iv1',
  });
  await assert.rejects(fulfillment.reprintShipment('boss', { id: 'S1', requestId: 'rp1' }), /不能复打/);
  assert.equal((await read('shipments', 'S1')).state, 'cancellation_check');
  await C('shipments')
    .doc('S1')
    .update({ data: { state: 'exception' } });
  await assert.rejects(fulfillment.reprintShipment('boss', { id: 'S1', requestId: 'rp2' }), /不能复打/);
});
