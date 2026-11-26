// 评审4-订单 复现用例（不在 npm test 的 tools/test/*.test.js 里，单独运行）：
//   node --test "docs/审计/评审4-订单-复现/orders-r4.repro.test.js"
// 每个用例断言的是“当前的（有问题的）行为”：修复后对应断言应改为相反方向。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const Module = require('module');
const T = path.join(__dirname, '../../../tools/test');
const API = path.join(__dirname, '../../../cloudfunctions/api');
const mock = require(T + '/mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? require.resolve(T + '/mock-sdk') : resolve.call(this, req, ...rest); };
const shop = require(API + '/shop.config');
const { C } = require(API + '/lib/common');
const orders = require(API + '/lib/orders');
const fulfillment = require(API + '/lib/fulfillment');
const admin = require(API + '/lib/admin');
const notify = require(API + '/lib/notify');
const kuaidi = require(API + '/lib/integrations/kuaidi100');
const real = { now: Date.now, MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY, md5: kuaidi.md5 };
let clock;
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const read = async (coll, id) => (await C(coll).doc(id).get()).data;
const address = { name: '顾客', phone: '13900000000', province: '省', city: '市', district: '区', detail: '1号', lat: 30, lng: 120 };
const integ = () => ({ version: 'iv1', kuaidi100: { enabled: true, key: 'k', secret: 's', printerId: 'p', callbackUrl: 'https://x.test/cb', defaultWeightKg: 1,
  sender: { name: '店', phone: '13800000000', address: '地址' }, carriers: [{ code: 'shunfeng', name: '顺丰速运', partnerId: 'pid', tempId: 't' }] }, dada: {} });

test.beforeEach(async () => {
  mock.__reset(); clock = 1800000000000; Date.now = () => clock; shop.MCH_ID = ''; shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('settings', 'integrations', integ()); await put('settings', 'iv1', integ());
});
test.afterEach(() => { Date.now = real.now; shop.MCH_ID = real.MCH_ID; shop.MOCK_PAY = real.MOCK_PAY; });

// R4-1：后台「团购邮寄」开关（mailOpen）关掉后，顾客仍能下团购快递单
test('R4-1 mailOpen=false 时团购快递邮寄仍可报价、下单', async () => {
  await put('settings', 'shop', { mailOpen: false });
  await put('groups', 'g', { title: '周末团', startAt: clock - 1e3, endAt: clock + 86400e3, allowedFulfillments: ['express'],
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock: 10, sold: 0 }], joined: 0 });
  const params = { source: 'group', mode: 'takeout', fulfillment: 'express', groupId: 'g', items: [{ productId: 'p', skuId: 's', qty: 1 }], address };
  const q = await orders.checkoutQuote('alice', params);
  assert.equal(q.available, true, '报价仍显示可邮寄');
  const o = await orders.createOrder('alice', { ...params, quoteToken: q.quoteToken, requestId: 'r1' });
  assert.equal(o.status, 'unpaid', '仍然建单（后台开关承诺“顾客马上就不能下这类单”未兑现）');
});

// R4-2：快递退回（state=6）后，订单无法重新发货：建运单、手工发货、取消运单全部被拒，只能“完成”或退款
test('R4-2 快递退回后没有重新发货的路径', async () => {
  await put('orders', 'e1', { orderNo: 'e1', openid: 'c1', source: 'group', groupId: 'g', fulfillment: 'express', mode: 'takeout', status: 'shipped', shippedAt: clock,
    total: 2000, paidAmount: 2000, shippingFee: 500, items: [{ productId: 'p', skuId: 's', name: '卷', qty: 1, price: 1500 }], address, paidAt: clock, readyAt: clock,
    preparationStatus: 'ready', transactionId: 'TX', shipmentId: 'S1', fulfillmentLocked: true, logisticsStatus: 'in_transit', mock: false });
  await put('shipments', 'S1', { batchId: 'B', fulfillment: 'express', carrier: 'shunfeng', carrierName: '顺丰速运', orderIds: ['e1'], state: 'in_transit', taskId: 'T1', waybill: 'SF1',
    callbackSalt: 'salt', submittedAt: clock - 60e3, printedAt: clock - 50e3, handedOverAt: clock, leaseUntil: 0, integrationVersion: 'iv1' });
  const t = new Date(clock + 8 * 3600e3 + 60e3).toISOString().slice(0, 19).replace('T', ' ');
  const param = JSON.stringify({ status: 'polling', lastResult: { nu: 'SF1', com: 'shunfeng', state: '6', ischeck: '1', data: [{ ftime: t, context: '已退回寄件人' }] } });
  await fulfillment.handleCallback({ body: { param, sign: real.md5(param + 'salt') } });
  assert.equal((await read('shipments', 'S1')).state, 'exception');
  assert.equal((await read('orders', 'e1')).status, 'shipped');
  shop.MCH_ID = '1900000000'; shop.MOCK_PAY = false;
  await assert.rejects(fulfillment.createShipmentBatch('boss', { orderIds: ['e1'], requestId: 'again', kind: 'express', carrier: 'shunfeng' }), /尚未安排配送|未付款/);
  await assert.rejects(fulfillment.cancelShipment('boss', { id: 'S1' }), /已交寄|售后/);
  await assert.rejects(fulfillment.confirmShipmentCancellation('boss', { id: 'S1', reason: '包裹已退回店里' }), /已交付|售后/);
  await assert.rejects(admin.shipOrder({ id: 'e1', expressNo: 'SF2' }, 'boss'), /已有运单/);
  // 唯一出路：标完成（顾客其实没收到）或退款
  const r = await admin.completeOrder({ id: 'e1' }, 'boss');
  assert.equal(r.ok, true);
});

// R4-3：通知「商品」字段把已退款的件数和行也算进去
test('R4-3 通知文案商品件数含已退部分、首行已全退仍用其名称', async () => {
  const o = { orderNo: 'n1', items: [{ name: '已退的蛋糕', qty: 2, refundedQty: 2 }, { name: '海盐卷', qty: 1, refundedQty: 0 }], total: 3000, address };
  const v = notify.valuesOf('ready', { ...o, source: 'menu', fulfillment: 'pickup' }, { shopName: '十一' });
  assert.equal(v.items, '已退的蛋糕等3件');
  assert.equal(v.amount, '30.00元', '金额取下单 total，不扣已退');
});

// R4-4：快递100 state=13（清关异常）被当作在途，不标运单异常
test('R4-4 快递100 清关异常（13）记为在途', async () => {
  await put('orders', 'e2', { orderNo: 'e2', openid: 'c2', source: 'group', groupId: 'g', fulfillment: 'express', mode: 'takeout', status: 'shipped', shippedAt: clock,
    total: 2000, paidAmount: 2000, items: [{ productId: 'p', skuId: 's', name: '卷', qty: 1, price: 1500 }], address, shipmentId: 'S2', logisticsStatus: 'in_transit' });
  await put('shipments', 'S2', { fulfillment: 'express', carrier: 'shunfeng', orderIds: ['e2'], state: 'in_transit', taskId: 'T2', waybill: 'SF2',
    callbackSalt: 'salt2', handedOverAt: clock, leaseUntil: 0, integrationVersion: 'iv1' });
  const t = new Date(clock + 8 * 3600e3 + 60e3).toISOString().slice(0, 19).replace('T', ' ');
  const param = JSON.stringify({ status: 'polling', lastResult: { nu: 'SF2', com: 'shunfeng', state: '13', ischeck: '0', data: [{ ftime: t, context: '清关异常' }] } });
  await fulfillment.handleCallback({ body: { param, sign: real.md5(param + 'salt2') } });
  assert.equal((await read('shipments', 'S2')).state, 'in_transit');
  assert.ok(!(await read('orders', 'e2')).logisticsExceptionAt);
});
