// 履约 worker 排队、达达拒单与发货页查询：内存数据库和假物流适配器，不向平台创建真实运单。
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
const kuaidi = require('../../cloudfunctions/api/lib/integrations/kuaidi100');
const dada = require('../../cloudfunctions/api/lib/integrations/dada');
const http = require('../../cloudfunctions/api/lib/integrations/http');
const real = { kuaidi: { ...kuaidi }, dada: { ...dada }, now: Date.now, MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY };
let clock, calls;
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
    source: 'group',
    groupId: 'g',
    fulfillment: 'express',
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
  calls = { create: 0, print: 0, quote: 0, courierCreate: 0, query: 0 };
  const c = config();
  await put('settings', 'integrations', c);
  await put('settings', 'iv1', c);
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  Object.assign(kuaidi, {
    create: async (c, s) => {
      calls.create++;
      return { waybill: 'KD-' + s._id, taskId: 'T-' + s._id };
    },
    print: async () => {
      calls.print++;
      return { accepted: true };
    },
    subscribe: async () => ({ accepted: true }),
  });
  Object.assign(dada, {
    quote: async (c, s) => {
      calls.quote++;
      return { quoteId: 'Q' + calls.quote, fee: 800, expiresAt: clock + 180e3 };
    },
    create: async () => {
      calls.courierCreate++;
      return { accepted: true };
    },
    query: async () => {
      calls.query++;
      return { exists: true, status: 2, actualFee: 800, provider: {} };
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

test('O4/C20 100 个快递在途件不再堵住 worker，新排队运单会取号', async () => {
  for (let i = 0; i < 120; i++)
    await put('shipments', 'old' + i, {
      state: 'in_transit',
      fulfillment: 'express',
      orderIds: [],
      updatedAt: i,
      leaseUntil: 0,
    });
  await order('new');
  await fulfillment.createShipmentBatch('boss', { orderIds: ['new'], requestId: 'r', carrier: 'shunfeng' });
  clock += 1000;
  const r = await fulfillment.maintenance();
  assert.equal(r.processed, 1);
  assert.equal(calls.create, 1);
  assert.equal(calls.print, 1);
  assert.equal((await read('orders', 'new')).logisticsStatus, 'waybill_created');
});

test('O4 单轮按时间预算处理多个运单，预算不够留给下一轮', async () => {
  for (let i = 0; i < 5; i++) {
    await order('o' + i, { openid: 'u' + i });
    await fulfillment.createShipmentBatch('boss', { orderIds: ['o' + i], requestId: 'r' + i, carrier: 'shunfeng' });
  }
  kuaidi.create = async (c, s) => {
    calls.create++;
    clock += 5000;
    return { waybill: 'KD-' + s._id, taskId: 'T-' + s._id };
  };
  const r = await fulfillment.maintenance();
  assert.equal(r.processed, 4, '45 秒预算、单件最坏 30 秒：已用 15 秒内才开始新的一件，每件实际 5 秒');
  assert.equal(r.deferred, 1);
  assert.equal((await fulfillment.maintenance()).processed, 1);
  assert.equal(calls.create, 5);
});

test('O4 HTTP 超时与租约匹配：单个运单最坏耗时小于租约，worker 预算小于云函数 60 秒', () => {
  assert.equal(http.TIMEOUT_MS, 8000);
  assert.ok(3 * http.TIMEOUT_MS + 6000 < 60000);
});

test('O4 跑腿在途件按 nextCheckAt 轮询，查单失败指数退避', async () => {
  await order('c1', { fulfillment: 'courier', source: 'menu' });
  await put('shipments', 'S1', {
    state: 'courier_waiting',
    fulfillment: 'courier',
    orderIds: ['c1'],
    businessId: 'S1',
    integrationVersion: 'iv1',
    totalShipping: 500,
    updatedAt: 1,
  });
  await C('orders')
    .doc('c1')
    .update({ data: { shipmentId: 'S1', fulfillmentLocked: true } });
  await fulfillment.maintenance();
  assert.equal(calls.query, 1);
  assert.equal((await read('shipments', 'S1')).nextCheckAt, clock + 2 * 60e3);
  await fulfillment.maintenance();
  assert.equal(calls.query, 1, '未到时间不重复查');
  dada.query = async () => {
    calls.query++;
    throw Object.assign(new Error('网络不稳'), { uncertain: true });
  };
  clock += 2 * 60e3;
  await fulfillment.maintenance();
  let s = await read('shipments', 'S1');
  assert.equal(s.pollFailures, 1);
  assert.equal(s.nextCheckAt, clock + 4 * 60e3);
  clock += 4 * 60e3;
  await fulfillment.maintenance();
  s = await read('shipments', 'S1');
  assert.equal(s.pollFailures, 2);
  assert.equal(s.nextCheckAt, clock + 8 * 60e3);
});

test('O10 达达明确拒单：运单失败、清除发单记录，重试会重新询价发单', async () => {
  await order('o1', { fulfillment: 'courier', source: 'menu' });
  dada.create = async () => {
    calls.courierCreate++;
    throw Object.assign(new Error('京东秒送：询价单已失效'), { providerCode: 2076, uncertain: false });
  };
  const b = await fulfillment.createShipmentBatch('boss', { orderIds: ['o1'], requestId: 'r1', kind: 'courier' });
  await fulfillment.maintenance();
  let s = await read('shipments', b.shipmentIds[0]);
  assert.equal(s.state, 'failed');
  assert.equal(s.submittedAt, 0);
  assert.equal(s.quoteId, '');
  assert.match(s.error, /拒绝发单/);
  clock += 61e3;
  await fulfillment.maintenance();
  assert.equal(calls.courierCreate, 1, 'failed 不自动重发');
  dada.create = async () => {
    calls.courierCreate++;
    return { accepted: true };
  };
  await fulfillment.retryShipmentBatch('boss', { id: b._id });
  s = await read('shipments', b.shipmentIds[0]);
  assert.equal(s.state, 'courier_waiting');
  assert.equal(calls.quote, 2);
  assert.equal(calls.courierCreate, 2);
  assert.equal(s.businessId, b.shipmentIds[0], '沿用原业务号');
});

test('O10 拒单后取消配送立即释放订单锁，不需要平台查单', async () => {
  await order('o1', { fulfillment: 'courier', source: 'menu' });
  dada.create = async () => {
    throw Object.assign(new Error('京东秒送：余额不足'), { providerCode: 2003 });
  };
  const b = await fulfillment.createShipmentBatch('boss', { orderIds: ['o1'], requestId: 'r1', kind: 'courier' });
  await fulfillment.maintenance();
  const r = await fulfillment.cancelShipment('boss', { id: b.shipmentIds[0] });
  assert.equal(r.shipment.state, 'cancelled');
  assert.equal(calls.query, 0);
  const o = await read('orders', 'o1');
  assert.equal(o.fulfillmentLocked, false);
  assert.equal(o.shipmentId, '');
});

test('O10 未知结果仍先查单；持续查无此单超过 10 分钟才转为可重发', async () => {
  await order('o1', { fulfillment: 'courier', source: 'menu' });
  dada.create = async () => {
    calls.courierCreate++;
    throw Object.assign(new Error('响应丢失'), { uncertain: true });
  };
  dada.query = async () => {
    calls.query++;
    return { exists: false };
  };
  const b = await fulfillment.createShipmentBatch('boss', { orderIds: ['o1'], requestId: 'r1', kind: 'courier' });
  await fulfillment.maintenance();
  const id = b.shipmentIds[0];
  assert.equal((await read('shipments', id)).state, 'reconcile');
  for (let i = 0; i < 5; i++) {
    clock += 61e3;
    await fulfillment.maintenance();
  }
  assert.equal((await read('shipments', id)).state, 'reconcile', '10 分钟内继续查证');
  clock += 6 * 60e3;
  await fulfillment.maintenance();
  const s = await read('shipments', id);
  assert.equal(s.state, 'failed');
  assert.equal(s.submittedAt, 0);
  assert.equal(calls.courierCreate, 1);
});

test('O8/C17 发货页只查待处理订单，旧待发货单不被已完成单挤掉，分组不重复带完整订单', async () => {
  for (let i = 0; i < 2100; i++)
    await put('orders', 'done' + i, { status: 'completed', fulfillment: 'express', paidAt: clock + i, items: [] });
  await order('old', { paidAt: clock - 30 * 24 * 3600e3 });
  await order('pickup', { fulfillment: 'pickup', source: 'menu' });
  await order('archived', { archived: true });
  const r = await fulfillment.fulfillmentOrders('boss', {});
  assert.deepEqual(r.orders.map((o) => o._id).sort(), ['old', 'pickup']);
  assert.ok(
    r.orders.every((o) => !o.openid),
    '不返回顾客 openid',
  );
  assert.equal(r.groups.length, 1);
  assert.deepEqual(r.groups[0].orderIds, ['old']);
  assert.equal(r.groups[0].orders[0].orderNo, 'old');
  assert.equal(r.groups[0].orders[0].address, undefined);
  assert.equal(r.groups[0].key, undefined);
  assert.equal(r.truncated, false);
  assert.deepEqual(
    (await fulfillment.fulfillmentOrders('boss', { scope: 'instore' })).orders.map((o) => o._id),
    ['pickup'],
  );
  assert.deepEqual(
    (await fulfillment.fulfillmentOrders('boss', { scope: 'delivery' })).orders.map((o) => o._id),
    ['old'],
  );
  assert.deepEqual(r.carriers, [{ code: 'shunfeng', name: '顺丰速运' }]);
  assert.equal(r.availability.express.ready, true);
});
