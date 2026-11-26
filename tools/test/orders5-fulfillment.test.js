// fix/orders5 履约回归（评审3-订单）：物流退签/退回/返回中不当成完成、异常件不自动确认收货并在首页告警、跑腿取货通知。
// 内存数据库与假物流适配器，不向平台创建真实运单。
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
const orders = require('../../cloudfunctions/api/lib/orders');
const admin = require('../../cloudfunctions/api/lib/admin');
const notify = require('../../cloudfunctions/api/lib/notify');
const kuaidi = require('../../cloudfunctions/api/lib/integrations/kuaidi100');
const dada = require('../../cloudfunctions/api/lib/integrations/dada');
const real = {
  kuaidi: { ...kuaidi },
  dada: { ...dada },
  send: notify.send,
  now: Date.now,
  MCH_ID: shop.MCH_ID,
  MOCK_PAY: shop.MOCK_PAY,
};
let clock, platform, sent;
const DAY = 24 * 3600e3;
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
  platform = { status: 2, deductFee: 0, queries: 0 };
  sent = [];
  const c = config();
  await put('settings', 'integrations', c);
  await put('settings', 'iv1', c);
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  Object.assign(dada, {
    quote: async () => ({ quoteId: 'Q', fee: 800, expiresAt: clock + 180e3 }),
    create: async () => ({ accepted: true }),
    query: async () => {
      platform.queries++;
      return { exists: true, status: platform.status, actualFee: 800, provider: { deductFee: platform.deductFee } };
    },
    cancel: async () => {
      platform.status = 5;
      return { fee: 0 };
    },
  });
  notify.send = async (kind, o) => {
    sent.push({ kind, orderNo: o.orderNo, fulfillment: o.fulfillment });
    return true;
  };
});
test.afterEach(() => {
  Object.assign(kuaidi, real.kuaidi);
  Object.assign(dada, real.dada);
  notify.send = real.send;
  Date.now = real.now;
  shop.MCH_ID = real.MCH_ID;
  shop.MOCK_PAY = real.MOCK_PAY;
});

async function dispatch(id, requestId) {
  await fulfillment.createShipmentBatch('boss', { orderIds: [id], requestId, kind: 'courier' });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  return (await read('orders', id)).shipmentId;
}
async function poll(minutes = 3) {
  clock += minutes * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
}
// 已取号交寄的快递包裹（直接落库，回调用真实验签）
async function expressInTransit(id) {
  await order(id, {
    source: 'group',
    groupId: 'g',
    fulfillment: 'express',
    shipmentId: 'S-' + id,
    fulfillmentLocked: true,
    status: 'shipped',
    shippedAt: clock,
    logisticsStatus: 'in_transit',
  });
  await put('shipments', 'S-' + id, {
    batchId: 'B',
    fulfillment: 'express',
    carrier: 'shunfeng',
    carrierName: '顺丰速运',
    orderIds: [id],
    state: 'in_transit',
    taskId: 'T-' + id,
    waybill: 'SF' + id,
    callbackSalt: 'salt-0123456789abcdef-' + id,
    submittedAt: clock - 60e3,
    printedAt: clock - 50e3,
    handedOverAt: clock,
    leaseUntil: 0,
    integrationVersion: 'iv1',
  });
}
function tracking(id, state, ischeck, minutesLater = 1) {
  const t = new Date(clock + 8 * 3600e3 + minutesLater * 60e3).toISOString().slice(0, 19).replace('T', ' ');
  const param = JSON.stringify({
    status: 'polling',
    lastResult: {
      nu: 'SF' + id,
      com: 'shunfeng',
      state: String(state),
      ischeck: String(ischeck),
      data: [{ ftime: t, context: '轨迹 state=' + state }],
    },
  });
  return { body: { param, sign: real.kuaidi.md5(param + 'salt-0123456789abcdef-' + id) } };
}

// ---------- P2-1 物流异常结局 ----------
for (const [state, name] of [
  ['4', '退签'],
  ['6', '退回'],
  ['14', '拒签'],
  ['401', '退签子状态'],
]) {
  test(`O5-P2-1 快递100 ${name}（state=${state}，ischeck=1）不算完成：订单保持已发货、标记运单异常并在首页告警`, async () => {
    await expressInTransit('e' + state);
    await fulfillment.handleCallback(tracking('e' + state, state, 1));
    const o = await read('orders', 'e' + state),
      s = await read('shipments', 'S-e' + state);
    assert.equal(s.state, 'exception');
    assert.notEqual(o.status, 'completed');
    assert.equal(o.logisticsStatus, 'exception');
    assert.ok(o.logisticsExceptionAt > 0);
    const d = await admin.dashboard();
    assert.equal(d.transportException, 1);
    assert.deepEqual(
      d.transportExceptionOrders.map((x) => x.orderNo),
      ['e' + state],
    );
  });
}

test('O5-P2-1 快递100 签收（state=3 或 3 开头子状态）仍算完成；疑难件后来签收也能完成并清掉异常', async () => {
  await expressInTransit('ok');
  await fulfillment.handleCallback(tracking('ok', 2, 0, 1));
  assert.equal((await read('orders', 'ok')).logisticsStatus, 'exception');
  await fulfillment.handleCallback(tracking('ok', 301, 1, 2));
  const o = await read('orders', 'ok');
  assert.equal(o.status, 'completed');
  assert.equal(o.logisticsExceptionAt, 0);
  assert.equal((await admin.dashboard()).transportException, 0);
});

test('O5-P2-1 达达 已取货→返回中→返回完成：返回中继续轮询；退回店里的单 10 天后不自动确认收货，首页告警', async () => {
  await order('c1');
  const sid = await dispatch('c1', 'r1');
  platform.status = 3;
  await poll();
  assert.equal((await read('orders', 'c1')).status, 'shipped');
  platform.status = 9;
  await poll();
  assert.equal((await read('shipments', sid)).state, 'exception');
  assert.equal((await read('orders', 'c1')).logisticsStatus, 'exception');
  const before = platform.queries;
  platform.status = 10;
  await poll(60);
  assert.ok(platform.queries > before, '返回中的运单仍要轮询，才能看到返回完成');
  assert.equal((await read('shipments', sid)).providerStatus, 10);
  clock += 11 * DAY;
  const r = await orders.expireJob({});
  assert.equal(r.autoCompleted, 0);
  const o = await read('orders', 'c1');
  assert.equal(o.status, 'shipped');
  assert.ok(!o.autoCompleted);
  const d = await admin.dashboard();
  assert.equal(d.transportException, 1);
  assert.deepEqual(
    d.transportExceptionOrders.map((x) => x.orderNo),
    ['c1'],
  );
  // 返回完成是终态，不再无限轮询
  const settled = platform.queries;
  await poll(120);
  assert.equal(platform.queries, settled);
});

test('O5-P2-1 正常在途的已发货单 10 天后照常自动确认收货', async () => {
  await order('c2');
  await dispatch('c2', 'r1');
  platform.status = 3;
  await poll();
  clock += 11 * DAY;
  await orders.expireJob({});
  assert.equal((await read('orders', 'c2')).status, 'completed');
});

// ---------- P2-4 跑腿取货通知 ----------
test('O5-P2-4 跑腿骑手取货（首次进入配送中）给顾客发一次“已取货”通知，之后送达不重复发', async () => {
  await order('c3');
  await dispatch('c3', 'r1');
  assert.equal(sent.length, 0);
  platform.status = 3;
  await poll();
  assert.deepEqual(sent, [{ kind: 'shipped', orderNo: 'c3', fulfillment: 'courier' }]);
  platform.status = 4;
  await poll();
  assert.equal(sent.length, 1);
  assert.equal((await read('orders', 'c3')).status, 'completed');
});

test('O5-P2-4 跑腿通知文案：同城跑腿 / 骑手已取货', () => {
  const v = notify.valuesOf(
    'shipped',
    { orderNo: 'x', total: 100, items: [{ name: '卷', qty: 1 }], source: 'menu', fulfillment: 'courier', address },
    { shopName: '十一' },
  );
  assert.equal(v.expressCompany, '同城跑腿');
  assert.match(v.tip, /骑手已取货/);
});

// ---------- P3-3 取号成功后写订单物流字段要在事务内校验关联 ----------
test('O5-P3-3 取号期间订单已改关联新运单：旧运单取号成功后不把旧单号写回订单', async () => {
  await put('groups', 'g', { defaultCarrier: 'shunfeng', pickupStartAt: clock - 3600e3, pickupEndAt: clock + 3600e3 });
  await order('e1', { source: 'group', groupId: 'g', fulfillment: 'express' });
  Object.assign(kuaidi, {
    create: async (c, s) => {
      // 平台响应很慢：期间旧运单已被确认取消、订单重新发单关联到新运单 S-new
      await C('orders')
        .doc('e1')
        .update({ data: { shipmentId: 'S-new', expressNo: 'SF-NEW', logisticsStatus: 'waybill_created' } });
      return { waybill: 'SF-OLD-' + s._id, taskId: 'T-' + s._id };
    },
    print: async () => ({ accepted: true }),
    subscribe: async () => ({ accepted: true }),
  });
  await fulfillment.createShipmentBatch('boss', { orderIds: ['e1'], requestId: 'x1', carrier: 'shunfeng' });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const o = await read('orders', 'e1');
  assert.equal(o.shipmentId, 'S-new');
  assert.equal(o.expressNo, 'SF-NEW', '旧运单的单号不能覆盖新运单');
});

test('O5-P3-3 正常取号：仍关联本运单的订单写入快递单号', async () => {
  await put('groups', 'g', { defaultCarrier: 'shunfeng', pickupStartAt: clock - 3600e3, pickupEndAt: clock + 3600e3 });
  await order('e2', { source: 'group', groupId: 'g', fulfillment: 'express' });
  Object.assign(kuaidi, {
    create: async (c, s) => ({ waybill: 'SF-' + s._id, taskId: 'T-' + s._id }),
    print: async () => ({ accepted: true }),
    subscribe: async () => ({ accepted: true }),
  });
  await fulfillment.createShipmentBatch('boss', { orderIds: ['e2'], requestId: 'x2', carrier: 'shunfeng' });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const o = await read('orders', 'e2');
  assert.equal(o.expressNo, 'SF-' + o.shipmentId);
  assert.equal(o.expressCompany, '顺丰速运');
});
