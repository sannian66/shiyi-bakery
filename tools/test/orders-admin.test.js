// 后台完成订单、首页计数与统计：内存数据库，不产生真实支付或物流。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const { C, db, cnDayStart } = require('../../cloudfunctions/api/lib/common');
const admin = require('../../cloudfunctions/api/lib/admin');
const real = { now: Date.now, MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY, collection: db.collection };
let clock;
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const read = async (coll, id) => (await C(coll).doc(id).get()).data;
const order = (id, patch = {}) =>
  put('orders', id, {
    orderNo: id,
    openid: 'alice',
    source: 'group',
    groupId: 'g',
    fulfillment: 'express',
    status: 'paid',
    total: 2000,
    paidAmount: 2000,
    refundAmount: 0,
    items: [{ productId: 'p', skuId: 's', name: '卷', qty: 1, price: 2000 }],
    paidAt: clock,
    createdAt: clock,
    ...patch,
  });

test.beforeEach(async () => {
  mock.__reset();
  clock = Date.parse('2026-11-20T12:00:00+08:00');
  Date.now = () => clock;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
});
test.afterEach(() => {
  Date.now = real.now;
  shop.MCH_ID = real.MCH_ID;
  shop.MOCK_PAY = real.MOCK_PAY;
  db.collection = real.collection;
});

test('O6 已取号未交寄的配送单不能在后台直接完成；交寄后可以', async () => {
  await order('o1', { shipmentId: 'S1', fulfillmentLocked: true, logisticsStatus: 'waybill_created' });
  await put('shipments', 'S1', { state: 'awaiting_pickup', orderIds: ['o1'], fulfillment: 'express', waybill: 'KD1' });
  await assert.rejects(admin.completeOrder({ id: 'o1' }, 'boss'), /还没有交寄/);
  assert.equal((await read('orders', 'o1')).status, 'paid');
  await C('shipments')
    .doc('S1')
    .update({ data: { state: 'in_transit', handedOverAt: clock } });
  await C('orders')
    .doc('o1')
    .update({ data: { status: 'shipped', shippedAt: clock } });
  assert.deepEqual(await admin.completeOrder({ id: 'o1' }, 'boss'), { ok: true });
  const o = await read('orders', 'o1');
  assert.equal(o.status, 'completed');
  assert.equal(o.completedBy, 'boss');
});

test('O6 未发货快递单、配送锁、资金锁、晚到付款单都不能直接完成', async () => {
  await order('a');
  await assert.rejects(admin.completeOrder({ id: 'a' }, 'boss'), /先填写快递单号/);
  await order('b', { fulfillmentLocked: true });
  await assert.rejects(admin.completeOrder({ id: 'b' }, 'boss'), /配送任务处理中/);
  await order('c', { status: 'shipped', shippedAt: clock, financialLock: true });
  await assert.rejects(admin.completeOrder({ id: 'c' }, 'boss'), /改单或退款/);
  await order('d', { status: 'shipped', shippedAt: clock, paidAfterCancel: true });
  await assert.rejects(admin.completeOrder({ id: 'd' }, 'boss'), /晚到的付款/);
  await order('e', { status: 'shipped', shippedAt: clock, expressNo: 'SF1' });
  assert.deepEqual(await admin.completeOrder({ id: 'e' }, 'boss'), { ok: true });
  // 历史跑腿单店铺自送：无运单时允许完成
  await order('f', { fulfillment: 'courier', source: 'menu' });
  assert.deepEqual(await admin.completeOrder({ id: 'f' }, 'boss'), { ok: true });
});

test('C17 管理首页按履约方式 count()，兼容旧 type，正式收款时排除模拟单与归档单', async () => {
  await order('x1', { fulfillment: 'dinein', source: 'menu' });
  await order('x2', { fulfillment: undefined, type: 'pickup', source: undefined });
  await order('x3', { fulfillment: 'courier' });
  await order('x4', { fulfillment: undefined, type: 'delivery' });
  await order('x5');
  await order('x6', { fulfillment: undefined, type: 'group' });
  await order('x7', { archived: true });
  await order('x8', { mock: true, transactionId: 'MOCK' });
  await order('x9', { status: 'completed' });
  let d = await admin.dashboard();
  assert.deepEqual([d.pendingDinein, d.pendingDelivery, d.pendingShip], [2, 2, 3], '模拟付款环境计入模拟单');
  shop.MCH_ID = '1900000000';
  shop.MOCK_PAY = false;
  d = await admin.dashboard();
  assert.deepEqual([d.pendingDinein, d.pendingDelivery, d.pendingShip], [2, 2, 2]);
});

test('C17 统计页资金流水优先用聚合一次求和，不可用时分页累加', async () => {
  const start = cnDayStart();
  await put('ledger', 'l1', { createdAt: start + 1000, cashDelta: 1500 });
  await put('ledger', 'l2', { createdAt: start + 2000, cashDelta: -300 });
  await put('ledger', 'l3', { createdAt: start + 3000, cashDelta: 999, mock: true });
  await put('ledger', 'l4', { createdAt: start - 30 * 24 * 3600e3, cashDelta: 7 });
  assert.equal((await admin.stats({ days: 1 })).cashFlow, 1200);
  // 模拟云数据库聚合接口：match → group → end
  let aggregated = 0;
  const coll = db.collection;
  db.collection = (n) => {
    const q = coll(n);
    if (n === 'ledger')
      q.aggregate = () => {
        let rows = [];
        const chain = {
          match: (w) => {
            rows = w;
            return chain;
          },
          group: (g) => {
            assert.equal(g._id, null);
            return chain;
          },
          end: async () => {
            aggregated++;
            const l = (await coll('ledger').where(rows).get()).data;
            return { list: [{ _id: null, sum: l.reduce((s, x) => s + (x.cashDelta || 0), 0) }] };
          },
        };
        return chain;
      };
    return q;
  };
  db.command.aggregate = db.command.aggregate || { sum: (f) => ({ $sum: f }) };
  assert.equal((await admin.stats({ days: 1 })).cashFlow, 1200);
  assert.equal(aggregated, 1);
});

test('评审4-code P3-5 资金流水分页读到上限时标 cashFlowTruncated，不悄悄少算', async () => {
  const start = cnDayStart();
  const s = mock.__store();
  s.ledger = {};
  for (let i = 0; i < 5001; i++)
    s.ledger['l' + String(i).padStart(5, '0')] = {
      _id: 'l' + String(i).padStart(5, '0'),
      createdAt: start + 1000 + i,
      cashDelta: 1,
    };
  let r = await admin.stats({ days: 1 });
  assert.equal(r.cashFlowTruncated, true);
  assert.equal(r.cashFlow, 5000);
  delete s.ledger.l05000;
  r = await admin.stats({ days: 1 });
  assert.equal(r.cashFlowTruncated, false);
});
