// 评审4 P2-2：快递退回/拒签、达达返回完成后的“重新发货”路径（假物流适配器，不向平台创建真实运单）。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./orders6-env');
// 评审4 P3-3（sec5）：快递100 回调盐不足 16 位一律验签失败，测试用足长的盐。
const SALT = 'salt-0123456789abcdef';
const fulfillment = E.lib('fulfillment'),
  admin = E.lib('admin'),
  orders = E.lib('orders');
const kuaidi = E.lib('integrations/kuaidi100'),
  dada = E.lib('integrations/dada');
const realKd = { ...kuaidi },
  realDada = { ...dada };
let calls;

async function shippedOrder(id = 'e1', sid = 'S1', patch = {}) {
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
    ...patch,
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
test.beforeEach(async () => {
  await E.reset();
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  calls = { create: 0, msgs: 0 };
  Object.assign(kuaidi, {
    create: async (c, s) => {
      calls.create++;
      return { waybill: 'KD' + calls.create, taskId: 'TK' + calls.create };
    },
    print: async () => ({ accepted: true }),
    subscribe: async () => ({ accepted: true }),
    cancel: async () => ({ cancelled: true }),
  });
});
test.afterEach(() => {
  Object.assign(kuaidi, realKd);
  Object.assign(dada, realDada);
  E.restore();
});

test('P2-2 退回→登记退回→新建运单→签收：订单正常完成，旧运单作废留痕，顾客端状态正确', async () => {
  await shippedOrder();
  await E.kdPush(fulfillment, 'SF-S1', SALT, 6, '已退回寄件人');
  assert.equal((await E.read('shipments', 'S1')).state, 'exception');
  let view = await orders.orderDetail('c1', { id: 'e1' });
  assert.equal(view.shipmentStatus, 'exception', '顾客端：物流异常（退回中）');
  assert.equal(view.status, 'shipped');

  await assert.rejects(fulfillment.returnShipment('boss', { id: 'S1', reason: ' ' }), /核对说明/);
  const r = await fulfillment.returnShipment('boss', { id: 'S1', reason: '顾客拒收，包裹已回店' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.orderIds, ['e1']);
  const old = await E.read('shipments', 'S1');
  assert.equal(old.state, 'returned');
  assert.equal(old.stateBeforeReturn, 'exception');
  assert.equal(old.returnedBy, 'boss');
  let o = await E.read('orders', 'e1');
  assert.equal(o.status, 'paid');
  assert.equal(o.shipmentId, '');
  assert.equal(o.fulfillmentLocked, false);
  assert.equal(o.shippedAt, 0);
  assert.ok(o.awaitingReshipAt > 0);
  assert.ok(o.logisticsExceptionAt > 0);
  assert.equal(o.reshipCount, 1);
  assert.equal(o.returnedShipments[0].waybill, 'SF-S1');
  assert.equal(o.returnedShipments[0].reason, '顾客拒收，包裹已回店');
  assert.ok(E.all('integration_events').some((e) => e.kind === 'shipment_returned' && e.shipmentId === 'S1'));
  view = await orders.orderDetail('c1', { id: 'e1' });
  assert.equal(view.shipmentStatus, 'reship', '顾客端：包裹已退回，待重新发货');
  const alert = await fulfillment.transportExceptionAlert();
  assert.equal(alert.transportException, 1);
  assert.equal(alert.transportExceptionOrders[0].awaitingReship, true);
  // 重复登记幂等
  assert.equal((await fulfillment.returnShipment('boss', { id: 'S1', reason: '再点一次' })).ok, true);
  assert.equal((await E.read('orders', 'e1')).reshipCount, 1);

  // 旧运单迟到的签收轨迹不再改订单
  await E.kdPush(fulfillment, 'SF-S1', SALT, 3, '已签收');
  assert.equal((await E.read('orders', 'e1')).status, 'paid');
  assert.equal((await E.read('shipments', 'S1')).state, 'returned');

  // 重新发货：新建运单 → 取号打印 → 交寄 → 签收
  await fulfillment.createShipmentBatch('boss', {
    orderIds: ['e1'],
    requestId: 'reship-1',
    kind: 'express',
    carrier: 'shunfeng',
  });
  o = await E.read('orders', 'e1');
  assert.ok(o.shipmentId && o.shipmentId !== 'S1');
  assert.equal(o.awaitingReshipAt, 0);
  assert.equal(o.logisticsExceptionAt, 0);
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const sid = o.shipmentId,
    s = await E.read('shipments', sid);
  assert.equal(s.waybill, 'KD1');
  await fulfillment.markShipmentHandover('boss', { id: sid });
  assert.equal((await E.read('orders', 'e1')).status, 'shipped');
  assert.equal((await orders.orderDetail('c1', { id: 'e1' })).shipmentStatus, 'delivering');
  await E.kdPush(fulfillment, 'KD1', s.callbackSalt, 3, '已签收');
  o = await E.read('orders', 'e1');
  assert.equal(o.status, 'completed');
  assert.equal(o.logisticsStatus, 'completed');
  assert.equal((await fulfillment.transportExceptionAlert()).transportException, 0);
});

test('P2-2 退回后手工补快递单号：订单直接已发货并清掉待重发', async () => {
  await shippedOrder();
  await E.kdPush(fulfillment, 'SF-S1', SALT, 14, '拒签');
  await fulfillment.returnShipment('boss', { id: 'S1', reason: '拒签退回' });
  const r = await admin.shipOrder({ id: 'e1', expressNo: 'SF-NEW' }, 'boss');
  assert.equal(r.ok, true);
  const o = await E.read('orders', 'e1');
  assert.equal(o.status, 'shipped');
  assert.equal(o.expressNo, 'SF-NEW');
  assert.equal(o.awaitingReshipAt, 0);
  assert.equal(o.logisticsExceptionAt, 0);
  assert.ok(o.shippedAt > 0);
  assert.equal((await orders.orderDetail('c1', { id: 'e1' })).shipmentStatus, '');
});

test('P2-2 登记退回的前置条件：只认异常运单、跑腿须返回完成、资金锁期间不处理', async () => {
  await shippedOrder();
  await assert.rejects(fulfillment.returnShipment('boss', { id: 'S1', reason: 'x' }), /退回、拒签等异常/);
  await assert.rejects(fulfillment.returnShipment('boss', { id: 'nope', reason: 'x' }), /不存在/);
  await E.kdPush(fulfillment, 'SF-S1', SALT, 6, '退回');
  await E.C('orders')
    .doc('e1')
    .update({ data: { pendingRefundId: 'R1' } });
  await assert.rejects(fulfillment.returnShipment('boss', { id: 'S1', reason: 'x' }), /改单或退款/);
  await E.C('shipments')
    .doc('S1')
    .update({ data: { leaseUntil: E.env.clock + 30e3 } });
  await assert.rejects(fulfillment.returnShipment('boss', { id: 'S1', reason: 'x' }), /正在处理/);
  await assert.rejects(fulfillment.returnShipment('cust', { id: 'S1', reason: 'x' }), /管理权限/);
  // 跑腿：返回中（9）不能登记，返回完成（10）可以
  await shippedOrder('c2', 'S2', { fulfillment: 'courier', source: 'menu' });
  await E.C('shipments')
    .doc('S2')
    .update({ data: { fulfillment: 'courier', carrier: 'dada', state: 'exception', providerStatus: 9 } });
  await assert.rejects(fulfillment.returnShipment('boss', { id: 'S2', reason: 'x' }), /返回途中/);
  await E.C('shipments')
    .doc('S2')
    .update({ data: { providerStatus: 10 } });
  await fulfillment.returnShipment('boss', { id: 'S2', reason: '骑手已送回' });
  const o = await E.read('orders', 'c2');
  assert.equal(o.status, 'paid');
  assert.equal(o.shipmentId, '');
  // 已完成/已退款的单只解绑，不改回待发货
  await shippedOrder('c3', 'S3', { status: 'refunded' });
  await E.C('shipments')
    .doc('S3')
    .update({ data: { state: 'exception' } });
  await fulfillment.returnShipment('boss', { id: 'S3', reason: '已退款的退件' });
  const r3 = await E.read('orders', 'c3');
  assert.equal(r3.status, 'refunded');
  assert.ok(!r3.awaitingReshipAt);
});
