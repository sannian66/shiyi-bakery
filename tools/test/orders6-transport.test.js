// 评审4 P3-4 / P3-10：快递100 清关异常与停止监控、达达建单失败（1000）的状态映射（假适配器，不调用真实平台）。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./orders6-env');
// 评审4 P3-3（sec5）：快递100 回调盐不足 16 位一律验签失败，测试用足长的盐。
const SALT = 'salt-0123456789abcdef';
const fulfillment = E.lib('fulfillment'),
  orders = E.lib('orders');
const dada = E.lib('integrations/dada');
const realDada = { ...dada };

async function expressOrder(id = 'e1', sid = 'S1') {
  await E.put('orders', id, {
    orderNo: id,
    openid: 'c1',
    source: 'group',
    groupId: 'g',
    fulfillment: 'express',
    mode: 'takeout',
    status: 'shipped',
    shippedAt: E.env.clock,
    total: 2000,
    paidAmount: 2000,
    shippingFee: 500,
    items: [{ productId: 'p', skuId: 's', name: '卷', qty: 1, price: 1500 }],
    address: E.address,
    paidAt: E.env.clock,
    readyAt: E.env.clock,
    preparationStatus: 'ready',
    transactionId: 'TX',
    shipmentId: sid,
    fulfillmentLocked: true,
    logisticsStatus: 'in_transit',
    expressNo: 'SF1',
    mock: false,
  });
  await E.put('shipments', sid, {
    batchId: 'B',
    fulfillment: 'express',
    carrier: 'shunfeng',
    carrierName: '顺丰速运',
    orderIds: [id],
    state: 'in_transit',
    taskId: 'T-' + sid,
    waybill: 'SF-' + sid,
    callbackSalt: SALT,
    submittedAt: E.env.clock - 60e3,
    printedAt: E.env.clock - 50e3,
    handedOverAt: E.env.clock,
    leaseUntil: 0,
    integrationVersion: 'iv1',
  });
}
async function courierOrder(id = 'c1o', sid = 'D1', shipment = {}) {
  await E.put('orders', id, {
    orderNo: id,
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
    shipmentId: sid,
    fulfillmentLocked: true,
    mock: false,
  });
  await E.put('shipments', sid, {
    batchId: 'B',
    fulfillment: 'courier',
    carrier: 'dada',
    orderIds: [id],
    state: 'courier_waiting',
    submittedAt: E.env.clock - 120e3,
    quoteId: 'Q',
    quotedFee: 600,
    totalShipping: 500,
    leaseUntil: 0,
    attempts: 1,
    integrationVersion: 'iv1',
    nextCheckAt: 0,
    ...shipment,
  });
}
test.beforeEach(async () => {
  await E.reset();
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
});
test.afterEach(() => {
  Object.assign(dada, realDada);
  E.restore();
});

test('P3-4 快递100 state=13 清关异常记异常；10/11/12 清关中仍在途', async () => {
  for (const code of ['10', '11', '12', '1', '101', '8'])
    assert.equal(fulfillment.kuaidiTransportState(code), 'in_transit', code);
  assert.equal(fulfillment.kuaidiTransportState('13'), 'exception');
  await expressOrder();
  await E.kdPush(fulfillment, 'SF-S1', SALT, 13, '清关异常，海关查验');
  assert.equal((await E.read('shipments', 'S1')).state, 'exception');
  const o = await E.read('orders', 'e1');
  assert.equal(o.logisticsStatus, 'exception');
  assert.ok(o.logisticsExceptionAt > 0);
  assert.equal((await orders.orderDetail('c1', { id: 'e1' })).shipmentStatus, 'exception');
});

test('P3-4 快递100 停止监控（abort）：在途件记异常、不自动确认收货；已签收不回退', async () => {
  await expressOrder();
  await E.kdPush(fulfillment, 'SF-S1', SALT, 0, '运输中', { status: 'abort', message: '3天无轨迹' });
  const s = await E.read('shipments', 'S1');
  assert.equal(s.state, 'exception');
  assert.equal(s.monitoringError, '3天无轨迹');
  assert.ok((await E.read('orders', 'e1')).logisticsExceptionAt > 0);
  E.env.clock += 11 * 86400e3;
  await orders.expireJob({ deadline: Date.now() + 30e3 });
  assert.notEqual((await E.read('orders', 'e1')).status, 'completed', '异常件不自动确认收货');
  // 已登记异常后可走 P2-2 退回重发
  assert.equal((await fulfillment.returnShipment('boss', { id: 'S1', reason: '单号停更，联系快递确认退回' })).ok, true);

  await expressOrder('e2', 'S2');
  await E.kdPush(fulfillment, 'SF-S2', SALT, 3, '已签收', { status: 'abort', message: '签收后停止' });
  assert.equal((await E.read('shipments', 'S2')).state, 'completed');
});

test('P3-4 无轨迹的 abort 推送：在途运单记异常，未交寄运单只记 monitoringError', async () => {
  await expressOrder();
  const push = (salt, extra) => {
    const param = JSON.stringify({ status: 'abort', message: '单号错误', ...extra });
    return fulfillment.handleCallback({ body: { taskId: 'T-S1', param, sign: E.real.md5(param + salt) } });
  };
  await push(SALT);
  let s = await E.read('shipments', 'S1');
  assert.equal(s.state, 'exception');
  assert.equal(s.monitoringError, '单号错误');
  await E.C('shipments')
    .doc('S1')
    .update({ data: { state: 'awaiting_pickup', handedOverAt: 0 } });
  await push(SALT, { message: '再次中止' });
  s = await E.read('shipments', 'S1');
  assert.equal(s.state, 'awaiting_pickup');
  assert.equal(s.monitoringError, '再次中止');
});

test('P3-10 达达 1000 建单失败：视同确认未建单（failed、submittedAt=0），可直接取消，不调平台取消接口', async () => {
  let cancels = 0;
  Object.assign(dada, {
    query: async () => ({ exists: true, status: 1000, provider: {} }),
    cancel: async () => {
      cancels++;
      return { fee: 0 };
    },
  });
  await courierOrder();
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const s = await E.read('shipments', 'D1');
  assert.equal(s.state, 'failed');
  assert.equal(s.submittedAt, 0);
  assert.equal(s.providerStatus, 1000);
  assert.match(s.error, /1000/);
  assert.ok(!(await E.read('orders', 'c1o')).logisticsExceptionAt, '不算物流异常');
  const r = await fulfillment.cancelShipment('boss', { id: 'D1' });
  assert.equal(r.shipment.state, 'cancelled');
  assert.equal(cancels, 0);
  assert.equal((await E.read('orders', 'c1o')).shipmentId, '');
});

test('P3-10 达达 1000 迟到：已取货/已完成的运单不回退', async () => {
  Object.assign(dada, { query: async () => ({ exists: true, status: 1000, provider: {} }) });
  await courierOrder('c2o', 'D2', { state: 'in_transit', handedOverAt: E.env.clock });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const s = await E.read('shipments', 'D2');
  assert.equal(s.state, 'in_transit');
  assert.ok(s.submittedAt > 0);
});
