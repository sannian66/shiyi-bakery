// 履约测试均使用内存数据库和假物流适配器，不向平台创建真实运单或叫骑手。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const crypto = require('crypto');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const fulfillment = require('../../cloudfunctions/api/lib/fulfillment');
const kuaidi = require('../../cloudfunctions/api/lib/integrations/kuaidi100');
const dada = require('../../cloudfunctions/api/lib/integrations/dada');
const http = require('../../cloudfunctions/api/lib/integrations/http');
const shop = require('../../cloudfunctions/api/shop.config');
const real = { kuaidi: { ...kuaidi }, dada: { ...dada }, http: { ...http }, now: Date.now };
const paymentConfig = { MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY };
const db = mock.database();
let calls, clock;
const put = async (collection, id, { _id, ...data }) => db.collection(collection).doc(id).set({ data });
const read = async (collection, id) => (await db.collection(collection).doc(id).get()).data;
const config = () => ({
  version: 'iv_test',
  kuaidi100: {
    enabled: true,
    key: 'test-key',
    secret: 'test-secret',
    printerId: 'test-printer',
    callbackUrl: 'https://example.test/logistics',
    defaultWeightKg: 1,
    trackingEnabled: true,
    sender: { name: '面包店', phone: '13800000000', address: '测试寄件地址' },
    carriers: [
      {
        code: 'shunfeng',
        name: '顺丰速运',
        partnerId: 'test-partner',
        partnerKey: 'test-password',
        tempId: 'test-template',
      },
    ],
  },
  dada: {
    enabled: true,
    appKey: 'test-app',
    appSecret: 'test-secret',
    sourceId: 'test-source',
    shopNo: 'test-shop',
    callbackUrl: 'https://example.test/logistics',
    defaultWeightKg: 1,
    environment: 'sandbox',
  },
});
const address = () => ({
  name: '顾客',
  phone: '13900000000',
  province: '测试省',
  city: '测试市',
  district: '测试区',
  detail: '家园1号',
  lat: 30,
  lng: 120,
});
function order(id, patch = {}) {
  return {
    _id: id,
    orderNo: id,
    openid: 'customer',
    source: 'group',
    type: 'group',
    groupId: 'group-a',
    groupTitle: '周末团',
    fulfillment: 'express',
    status: 'paid',
    total: 2500,
    paidAmount: 2500,
    shippingFee: 500,
    shippingRefundedAmount: 0,
    refundAmount: 0,
    items: [
      {
        lineId: 'line-a',
        productId: 'p1',
        skuId: 's1',
        name: '海盐卷',
        skuName: '单个',
        qty: 2,
        price: 1000,
        refundedQty: 0,
      },
    ],
    address: address(),
    paidAt: clock,
    preparationStatus: 'queued',
    verificationCode: 'verify_' + id,
    ...patch,
  };
}
async function seedOrder(id, patch = {}) {
  const o = order(id, patch);
  await put('orders', id, o);
  return o;
}
async function batch(ids, patch = {}) {
  return fulfillment.createShipmentBatch('owner', {
    orderIds: ids,
    requestId: 'request-' + ids.join('-'),
    carrier: 'shunfeng',
    ...patch,
  });
}
function printCallback(s, status = 200) {
  const param = JSON.stringify({ status, message: status === 200 ? '打印完成' : '缺纸' });
  return { body: { taskId: s.taskId, pushType: 'printStatus', param, sign: real.kuaidi.md5(param + s.callbackSalt) } };
}
function dadaCallback(s, status = 4) {
  const data = {
    client_id: 'test-client',
    order_id: s.businessId,
    update_time: String(Math.floor(clock / 1000)),
    order_status: status,
  };
  data.signature = crypto
    .createHash('md5')
    .update([data.client_id, data.order_id, data.update_time].sort().join(''))
    .digest('hex');
  return { body: data };
}
test.beforeEach(async () => {
  mock.__reset();
  clock = 1800000000000;
  Date.now = () => clock;
  calls = {
    create: [],
    print: [],
    cancel: [],
    subscribe: [],
    quote: [],
    courierCreate: [],
    query: [],
    courierCancel: [],
  };
  await put('users', 'owner', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', owner: false, createdAt: 2 });
  await put('users', 'customer', { role: 'customer', createdAt: 3 });
  const c = config();
  await put('settings', 'integrations', c);
  await put('settings', c.version, c);
  await put('groups', 'group-a', {
    defaultCarrier: 'shunfeng',
    pickupStartAt: clock - 3600e3,
    pickupEndAt: clock + 3600e3,
  });
  Object.assign(kuaidi, {
    create: async (c, s) => {
      calls.create.push({ c, s });
      return { waybill: 'KD-' + s._id, taskId: 'T-' + s._id };
    },
    print: async (c, s) => {
      calls.print.push({ c, s });
      return { accepted: true };
    },
    cancel: async (c, s) => {
      calls.cancel.push({ c, s });
      return { cancelled: true };
    },
    subscribe: async (c, s) => {
      calls.subscribe.push({ c, s });
      return { accepted: true };
    },
  });
  Object.assign(dada, {
    quote: async (c, s) => {
      calls.quote.push({ c, s });
      return { quoteId: 'Q-' + s._id, fee: 1200, expiresAt: clock + 3 * 60e3 };
    },
    create: async (c, s) => {
      calls.courierCreate.push({ c, s });
      return { accepted: true };
    },
    query: async (c, s) => {
      calls.query.push({ c, s });
      return { exists: true, status: 1, riderName: '', riderPhone: '', actualFee: 1200, provider: {} };
    },
    cancel: async (c, s) => {
      calls.courierCancel.push({ c, s });
      return { cancelled: true, fee: 300 };
    },
  });
  http.postJSON = async () => {
    throw new Error('测试禁止真实网络发单');
  };
  http.postForm = async () => {
    throw new Error('测试禁止真实网络发单');
  };
});
test.afterEach(() => {
  Object.assign(kuaidi, real.kuaidi);
  Object.assign(dada, real.dada);
  Object.assign(http, real.http);
  Object.assign(shop, paymentConfig);
  Date.now = real.now;
});

test('同用户、同团、同收件人电话和规范地址才合包，退款邮费只统计剩余部分', () => {
  const a = order('order-a', { shippingRefundedAmount: 200, shippingRefundAmount: 400 });
  const b = order('order-b', {
    address: { ...address(), detail: ' 家园 1号 ' },
    items: [{ ...a.items[0], qty: 3, refundedQty: 1 }],
  });
  const others = [
    order('different-address', { address: { ...address(), detail: '家园2号' } }),
    order('different-user', { openid: 'other' }),
    order('different-group', { groupId: 'group-b' }),
    order('different-phone', { address: { ...address(), phone: '13900000001' } }),
    order('different-mode', { fulfillment: 'courier' }),
    order('menu', { source: 'menu' }),
  ];
  const groups = fulfillment.buildMergeGroups([a, b, ...others]);
  assert.equal(groups.length, 7);
  const merged = groups.find((g) => g.count === 2);
  assert.equal(merged.totalShipping, 800);
  assert.equal(merged.items[0].qty, 4);
});

test('已安排包裹、已发货的原单不并入新的未发货订单', () => {
  const groups = fulfillment.buildMergeGroups([
    order('new-a'),
    order('new-b'),
    order('bound-a', { shipmentId: 'old-shipment' }),
    order('bound-b', { shipmentId: 'old-shipment' }),
    order('sent', { status: 'shipped', shippedAt: clock - 1000 }),
    order('other-bound', { shipmentId: 'other-shipment' }),
  ]);
  assert.equal(groups.length, 4);
  assert.deepEqual(groups.map((g) => g.count).sort(), [1, 1, 2, 2]);
});

test('核销仅预览不修改，核销记录按退款后剩余数量保存且重复核销拒绝', async () => {
  const o = await seedOrder('pickup-order', {
    source: 'menu',
    fulfillment: 'pickup',
    readyAt: clock - 1000,
    preparationStatus: 'ready',
    items: [{ ...order('x').items[0], qty: 3, refundedQty: 1 }],
  });
  const preview = await fulfillment.verificationPreview('staff', { code: o.verificationCode });
  assert.equal(preview.canVerify, true);
  assert.equal((await read('orders', o._id)).verificationAt, undefined);
  const r = await fulfillment.verifyOrder('staff', { code: o.verificationCode });
  assert.equal(r.order.status, 'completed');
  assert.equal(r.verification.items[0].qty, 2);
  await assert.rejects(fulfillment.verifyOrder('staff', { code: o.verificationCode }), /已结束|核销过/);
  assert.equal(Object.keys(mock.__store().verifications).length, 1);
});

test('团购堂食到店先核销和制作，核销不会提前完成订单', async () => {
  const o = await seedOrder('dinein-order', { fulfillment: 'dinein' });
  await assert.rejects(fulfillment.startPreparation('staff', { id: o._id }), /先.*核销/);
  const r = await fulfillment.verifyOrder('staff', { code: o.verificationCode });
  assert.equal(r.order.status, 'paid');
  assert.equal(r.order.preparationStatus, 'preparing');
  assert.ok(r.order.preparingAt);
  assert.ok(r.order.verificationAt);
  await fulfillment.readyOrder('staff', { id: o._id });
  assert.equal((await read('orders', o._id)).preparationStatus, 'ready');
});

test('未付、全退、配送、未备好、重复、财务锁、预约前和逾期均拒绝核销', async () => {
  const cases = [
    { status: 'pending' },
    { status: 'refunded' },
    { items: [{ ...order('x').items[0], refundedQty: 2 }] },
    { fulfillment: 'express' },
    { readyAt: 0, preparationStatus: 'queued' },
    { verificationAt: clock - 1000 },
    { pendingRefundId: 'r' },
    { pendingChangeId: 'c' },
    { financialLock: 'l' },
    { pickupStartAt: clock + 1000 },
    { pickupEndAt: clock - 1000 },
  ];
  for (let i = 0; i < cases.length; i++) {
    const o = await seedOrder('invalid-' + i, { fulfillment: 'pickup', readyAt: clock - 1000, ...cases[i] });
    assert.equal((await fulfillment.verificationPreview('staff', { code: o.verificationCode })).canVerify, false);
    await assert.rejects(fulfillment.verifyOrder('staff', { code: o.verificationCode }));
  }
  assert.equal(Object.keys(mock.__store().verifications || {}).length, 0);
});

test('逾期不自动取消，店员延长后可以核销，延长不可缩短原截止时间', async () => {
  const o = await seedOrder('late-order', { fulfillment: 'pickup', readyAt: clock - 1000, pickupEndAt: clock - 1000 });
  assert.equal((await fulfillment.verificationPreview('staff', { code: o.verificationCode })).canVerify, false);
  assert.equal((await read('orders', o._id)).status, 'paid');
  await fulfillment.extendPickup('staff', { id: o._id, until: clock + 7200e3 });
  await assert.rejects(fulfillment.extendPickup('staff', { id: o._id, until: clock + 3600e3 }), /晚于原/);
  assert.equal((await fulfillment.verificationPreview('staff', { code: o.verificationCode })).canVerify, true);
  await fulfillment.verifyOrder('staff', { code: o.verificationCode });
});

test('核销码需唯一，顾客不能生成其他人的小程序核销码或操作核销', async () => {
  const o = await seedOrder('qr-order', { fulfillment: 'pickup', readyAt: clock - 1000 });
  const r = await fulfillment.verificationQrcode('customer', { id: o._id });
  assert.match(r.fileID, /qrcodes\/verify/);
  await assert.rejects(fulfillment.verificationQrcode('other', { id: o._id }), /权限/);
  await assert.rejects(fulfillment.verificationPreview('customer', { code: o.verificationCode }), /权限/);
  await put('orders', 'duplicate', order('duplicate', { verificationCode: o.verificationCode }));
  await assert.rejects(fulfillment.verificationPreview('staff', { code: o.verificationCode }), /唯一/);
});

test('并发核销只成功一次', async () => {
  const o = await seedOrder('race-pickup', { fulfillment: 'pickup', readyAt: clock - 1000 });
  const results = await Promise.allSettled([
    fulfillment.verifyOrder('staff', { code: o.verificationCode }),
    fulfillment.verifyOrder('owner', { code: o.verificationCode }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(Object.keys(mock.__store().verifications).length, 1);
});

test('批次锁定原订单且同请求并发只创建一次，不同请求不能重复安排', async () => {
  await seedOrder('order-a');
  await seedOrder('order-b');
  const [a, b] = await Promise.all([batch(['order-a', 'order-b']), batch(['order-a', 'order-b'])]);
  assert.equal(a._id, b._id);
  assert.equal(a.total, 1);
  assert.equal(Object.keys(mock.__store().shipments).length, 1);
  assert.equal((await read('orders', 'order-a')).shipmentId, (await read('orders', 'order-b')).shipmentId);
  assert.equal((await read('orders', 'order-a')).fulfillmentLocked, true);
  await assert.rejects(batch(['order-a'], { requestId: 'another' }), /尚未安排/);
});

test('已退款、财务锁、自提、未备好跑腿或没有快递授权均不可发单', async () => {
  const cases = [
    { status: 'refunded' },
    { pendingRefundId: 'r' },
    { pendingChangeId: 'c' },
    { fulfillment: 'pickup' },
    { fulfillment: 'courier' },
  ];
  for (let i = 0; i < cases.length; i++) {
    await seedOrder('blocked-' + i, cases[i]);
    await assert.rejects(batch(['blocked-' + i]));
  }
  await seedOrder('no-carrier');
  await assert.rejects(batch(['no-carrier'], { carrier: 'unknown' }), /授权/);
  assert.equal(calls.create.length, 0);
  assert.equal(calls.courierCreate.length, 0);
});

test('取号与打印分离，打印失败后复打原单且不再取号，复打请求幂等', async () => {
  await seedOrder('print-order');
  const b = await batch(['print-order']);
  kuaidi.print = async (c, s) => {
    calls.print.push({ c, s });
    throw new Error('打印机缺纸');
  };
  await fulfillment.runShipmentBatch('staff', { id: b._id });
  let s = await read('shipments', b.shipments[0]._id);
  assert.equal(s.state, 'print_failed');
  assert.equal(calls.create.length, 1);
  assert.equal((await read('orders', 'print-order')).status, 'paid');
  assert.equal((await read('orders', 'print-order')).expressCompany, '顺丰速运');
  await fulfillment.retryShipmentBatch('staff', { id: b._id });
  assert.equal(calls.print.length, 1);
  kuaidi.print = async (c, s) => {
    calls.print.push({ c, s });
  };
  await fulfillment.reprintShipment('staff', { id: s._id, requestId: 'reprint-1' });
  await fulfillment.reprintShipment('staff', { id: s._id, requestId: 'reprint-1' });
  assert.equal(calls.print.length, 2);
  assert.equal(calls.create.length, 1);
  s = await read('shipments', s._id);
  assert.equal(s.state, 'printing');
  await fulfillment.handleCallback(printCallback(s));
  assert.equal((await read('shipments', s._id)).state, 'awaiting_pickup');
});

test('打印回调签名每包裹独立，不能变更taskId重放别的包裹回调', async () => {
  await seedOrder('package-a');
  await seedOrder('package-b', { address: { ...address(), detail: '不同地址' } });
  const b = await batch(['package-a', 'package-b']);
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  const a = await read('shipments', b.shipments[0]._id),
    other = await read('shipments', b.shipments[1]._id);
  assert.notEqual(a.callbackSalt, other.callbackSalt);
  const replay = printCallback(a);
  replay.body.taskId = other.taskId;
  await assert.rejects(fulfillment.handleCallback(replay), /签名/);
  const valid = printCallback(other);
  await fulfillment.handleCallback(valid);
  const count = Object.keys(mock.__store().integration_events).length;
  assert.equal((await fulfillment.handleCallback(valid)).message, '已处理');
  assert.equal(Object.keys(mock.__store().integration_events).length, count);
});

test('快递未知结果保持同业务号复取，超过48小时禁止重新取号', async () => {
  await seedOrder('unknown-express');
  const b = await batch(['unknown-express']);
  kuaidi.create = async (c, s) => {
    calls.create.push({ c, s });
    throw Object.assign(new Error('响应丢失'), { uncertain: true });
  };
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  assert.equal((await read('shipments', b.shipments[0]._id)).state, 'reconcile');
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  assert.equal(calls.create.length, 1, '短时间内不忙轮询');
  clock += 60001;
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  assert.equal(calls.create[0].s.businessId, calls.create[1].s.businessId);
  clock += 48 * 3600e3;
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  assert.equal(calls.create.length, 2);
  assert.equal((await read('shipments', b.shipments[0]._id)).state, 'exception');
});

test('快递平台明确拒绝（如地址错误）转失败不再每分钟重试，店员重试后才再取号', async () => {
  await seedOrder('bad-express');
  const b = await batch(['bad-express']);
  kuaidi.create = async (c, s) => {
    calls.create.push({ c, s });
    throw Object.assign(new Error('快递100：收件地址不正确'), { providerCode: 30002, uncertain: false });
  };
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  assert.equal((await read('shipments', b.shipments[0]._id)).state, 'failed');
  for (let i = 0; i < 5; i++) {
    clock += 60001;
    await fulfillment.maintenance();
  }
  assert.equal(calls.create.length, 1, '明确失败后不自动重试');
  await fulfillment.retryShipmentBatch('owner', { id: b._id });
  assert.equal(calls.create.length, 2, '店员确认后重试一次');
});

test('跑腿平台明确未受理：转失败，店员重试时重新下单而非无限查单', async () => {
  await seedOrder('bad-courier', { fulfillment: 'courier', readyAt: clock - 1000 });
  const b = await batch(['bad-courier'], { kind: 'courier' });
  let fail = true;
  dada.create = async (c, s) => {
    calls.courierCreate.push({ c, s });
    if (fail) throw Object.assign(new Error('京东秒送：地址超出范围'), { providerCode: 2005, uncertain: false });
    return { accepted: true };
  };
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  const s1 = await read('shipments', b.shipments[0]._id);
  assert.equal(s1.state, 'failed');
  assert.equal(s1.submittedAt, 0);
  fail = false;
  await fulfillment.retryShipmentBatch('owner', { id: b._id });
  assert.equal(calls.courierCreate.length, 2);
  assert.equal((await read('shipments', b.shipments[0]._id)).state, 'courier_waiting');
});

test('平台响应丢失的跑腿任务只认证查单，未找到时不再下单', async () => {
  await seedOrder('unknown-courier', { fulfillment: 'courier', readyAt: clock - 1000 });
  const b = await batch(['unknown-courier'], { kind: 'courier' });
  dada.create = async (c, s) => {
    calls.courierCreate.push({ c, s });
    throw Object.assign(new Error('响应丢失'), { uncertain: true });
  };
  dada.query = async (c, s) => {
    calls.query.push({ c, s });
    return { exists: false };
  };
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  clock += 60001;
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  clock += 60001;
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  assert.equal(calls.courierCreate.length, 1);
  assert.equal(calls.query.length, 2);
  assert.equal((await read('shipments', b.shipments[0]._id)).state, 'reconcile');
  assert.equal((await read('orders', 'unknown-courier')).fulfillmentLocked, true);
});

test('跑腿平台费用与顾客配送费差额由店铺承担，回调状态需认证查询确认', async () => {
  await seedOrder('courier-order', { fulfillment: 'courier', readyAt: clock - 1000 });
  const b = await batch(['courier-order'], { kind: 'courier' });
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  const s = await read('shipments', b.shipments[0]._id);
  assert.equal(s.actualFee, 1200);
  assert.equal(s.feeDifference, 700);
  await fulfillment.handleCallback(dadaCallback(s, 4));
  assert.equal(calls.query.length, 1);
  assert.equal((await read('orders', 'courier-order')).status, 'paid', '伪造完成字段不能提前完成');
  clock += 1000;
  dada.query = async (c, s) => {
    calls.query.push({ c, s });
    return { exists: true, status: 4, riderName: '测试骑手', riderPhone: '13800000001', actualFee: 1200, provider: {} };
  };
  await fulfillment.handleCallback(dadaCallback(s, 1));
  assert.equal((await read('orders', 'courier-order')).status, 'completed');
  assert.equal((await read('orders', 'courier-order')).deliveryCostIncurred, true);
});

test('跑腿平台主动取消（如无骑手接单）：订单退回待发货，后台首页提醒店员直到确认', async () => {
  await seedOrder('plat-cancel', { fulfillment: 'courier', readyAt: clock - 1000 });
  const b = await batch(['plat-cancel'], { kind: 'courier' });
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  const sid = b.shipments[0]._id;
  dada.query = async () => ({ exists: true, status: 5, provider: { deductFee: 0 } });
  clock += 1000;
  await fulfillment.maintenance();
  const sh = await read('shipments', sid);
  assert.equal(sh.state, 'cancelled');
  assert.equal(sh.platformCancelled, true);
  assert.equal(sh.cancelAcknowledged, false);
  assert.ok(!(await read('orders', 'plat-cancel')).shipmentId, '订单退回待发货');
  const count = async () =>
    (await db.collection('shipments').where({ platformCancelled: true, cancelAcknowledged: false }).count()).total;
  assert.equal(await count(), 1);
  await assert.rejects(fulfillment.acknowledgeShipmentCancel('customer', { id: sid }), /没有管理权限/);
  await fulfillment.acknowledgeShipmentCancel('staff', { id: sid });
  assert.equal(await count(), 0);
});

test('平台取消遇到退款临时锁不误转异常，下一轮重试；商品已交给骑手时转异常且不能直接确认', async () => {
  await seedOrder('lock-cancel', { fulfillment: 'courier', readyAt: clock - 1000 });
  const b = await batch(['lock-cancel'], { kind: 'courier' });
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  const sid = b.shipments[0]._id;
  await db
    .collection('orders')
    .doc('lock-cancel')
    .update({ data: { financialLock: true, pendingRefundId: 'R1' } });
  dada.query = async () => ({ exists: true, status: 5, provider: { deductFee: 0 } });
  clock += 1000;
  await fulfillment.maintenance();
  assert.equal((await read('shipments', sid)).state, 'courier_waiting', '临时锁时不转异常');
  await db
    .collection('orders')
    .doc('lock-cancel')
    .update({ data: { financialLock: false, pendingRefundId: '' } });
  clock += 1000;
  await fulfillment.maintenance();
  assert.equal((await read('shipments', sid)).state, 'cancelled', '解锁后下一轮正常取消');
  // 已交给骑手的单被平台取消
  await seedOrder('handed', { fulfillment: 'courier', readyAt: clock - 1000 });
  const b2 = await batch(['handed'], { kind: 'courier', requestId: 'handed-2' });
  dada.query = async () => ({ exists: true, status: 2, provider: {} });
  await fulfillment.runShipmentBatch('owner', { id: b2._id });
  const sid2 = b2.shipments[0]._id;
  await db
    .collection('shipments')
    .doc(sid2)
    .update({ data: { handedOverAt: clock } });
  dada.query = async () => ({ exists: true, status: 5, provider: { deductFee: 0 } });
  clock += 1000;
  await fulfillment.maintenance();
  const sh2 = await read('shipments', sid2);
  assert.equal(sh2.state, 'exception');
  assert.equal(sh2.platformCancelled, true);
  await assert.rejects(fulfillment.acknowledgeShipmentCancel('staff', { id: sid2 }), /先联系平台/);
  await assert.rejects(fulfillment.resolvePlatformCancelException('staff', { id: sid2, note: 'x' }), /店主/);
  await assert.rejects(fulfillment.resolvePlatformCancelException('owner', { id: sid2, note: '' }), /说明/);
  await fulfillment.resolvePlatformCancelException('owner', { id: sid2, note: '平台已赔付' });
  const count = (await db.collection('shipments').where({ platformCancelled: true, cancelAcknowledged: false }).count())
    .total;
  assert.equal(count, 0, '结案后提醒消除');
  assert.equal((await read('orders', 'handed')).status, 'shipped', '原单按已发货处理，可走售后');
});

test('待处理批次可以取消并解除全部关联订单的配送锁', async () => {
  await seedOrder('cancel-a');
  await seedOrder('cancel-b');
  const b = await batch(['cancel-a', 'cancel-b']);
  await fulfillment.cancelShipment('staff', { id: b.shipments[0]._id });
  for (const id of ['cancel-a', 'cancel-b']) {
    const o = await read('orders', id);
    assert.equal(o.shipmentId, '');
    assert.equal(o.fulfillmentLocked, false);
    assert.equal(o.deliveryCostIncurred, false);
  }
  assert.equal((await fulfillment.shipmentBatch('owner', { id: b._id })).state, 'partial_failed');
  assert.equal(calls.cancel.length, 0);
});

test('跑腿取消产生的费用保留，不误当成未发生配送成本', async () => {
  await seedOrder('cancel-courier', { fulfillment: 'courier', readyAt: clock - 1000 });
  const b = await batch(['cancel-courier'], { kind: 'courier' });
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  await fulfillment.cancelShipment('staff', { id: b.shipments[0]._id });
  const o = await read('orders', 'cancel-courier');
  assert.equal(o.shipmentId, '');
  assert.equal(o.deliveryCostIncurred, true);
  assert.equal((await read('shipments', b.shipments[0]._id)).cancellationFee, 300);
});

test('取消结果不明时保持锁，只有店主可平台核对解锁，未知费用保守保留成本', async () => {
  await seedOrder('cancel-unknown');
  const b = await batch(['cancel-unknown']);
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  kuaidi.cancel = async () => {
    throw Object.assign(new Error('平台响应丢失'), { uncertain: true });
  };
  await assert.rejects(fulfillment.cancelShipment('staff', { id: b.shipments[0]._id }));
  assert.equal((await read('orders', 'cancel-unknown')).fulfillmentLocked, true);
  await assert.rejects(
    fulfillment.confirmShipmentCancellation('staff', { id: b.shipments[0]._id, reason: '平台已取消' }),
    /店主/,
  );
  await fulfillment.confirmShipmentCancellation('owner', { id: b.shipments[0]._id, reason: '平台客服已确认取消' });
  assert.equal((await read('orders', 'cancel-unknown')).fulfillmentLocked, false);
  assert.equal((await read('orders', 'cancel-unknown')).deliveryCostIncurred, true);
});

test('取消与取货状态竞争时不解除已交寄商品的锁', async () => {
  await seedOrder('cancel-race', { fulfillment: 'courier', readyAt: clock - 1000 });
  const b = await batch(['cancel-race'], { kind: 'courier' });
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  dada.cancel = async () => {
    await db
      .collection('shipments')
      .doc(b.shipments[0]._id)
      .update({ data: { state: 'in_transit', handedOverAt: clock } });
    return { cancelled: true, fee: 0 };
  };
  await assert.rejects(fulfillment.cancelShipment('owner', { id: b.shipments[0]._id }), /已交付|状态已改变/);
  assert.equal((await read('orders', 'cancel-race')).fulfillmentLocked, true);
});

test('快递面单生成不标发货，实际交寄后才通知和改变状态，复打不倒退状态', async () => {
  await seedOrder('handover-order', { readyAt: clock - 1000 });
  const b = await batch(['handover-order']);
  await fulfillment.runShipmentBatch('staff', { id: b._id });
  assert.equal((await read('orders', 'handover-order')).status, 'paid');
  await fulfillment.markShipmentHandover('staff', { id: b.shipments[0]._id });
  assert.equal((await read('orders', 'handover-order')).status, 'shipped');
  await fulfillment.reprintShipment('staff', { id: b.shipments[0]._id, requestId: 'sent-reprint' });
  assert.equal((await read('shipments', b.shipments[0]._id)).state, 'in_transit');
  await assert.rejects(fulfillment.cancelShipment('staff', { id: b.shipments[0]._id }), /已交寄/);
});

test('进行中任务继续使用原配置，店员不能查看或修改密钥，对外任务不含密钥salt', async () => {
  await seedOrder('config-order');
  const b = await batch(['config-order']);
  await assert.rejects(fulfillment.integrationSettings('staff'), /店主/);
  await assert.rejects(fulfillment.saveIntegrationSettings('staff', { settings: config() }), /店主/);
  const masked = await fulfillment.integrationSettings('owner');
  assert.equal(masked.settings.kuaidi100.secret, '');
  assert.equal(masked.settings.kuaidi100.secretConfigured, true);
  assert.equal(masked.settings.kuaidi100.carriers[0].partnerId, '');
  await fulfillment.saveIntegrationSettings('owner', {
    settings: { kuaidi100: { secret: 'new-test-secret', key: '' } },
  });
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  assert.equal(calls.create[0].c.secret, 'test-secret');
  const publicBatch = await fulfillment.shipmentBatch('staff', { id: b._id });
  assert.equal(publicBatch.shipments[0].callbackSalt, undefined);
  assert.equal(publicBatch.shipments[0].integrationVersion, undefined);
  assert.equal((await read('settings', 'integrations')).kuaidi100.key, 'test-key', '空输入保留密钥');
});

test('原配置版本丢失进入人工核对，不切换当前账号重下原单', async () => {
  await seedOrder('missing-config');
  const b = await batch(['missing-config']);
  await db.collection('settings').doc('iv_test').remove();
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  assert.equal((await read('shipments', b.shipments[0]._id)).state, 'exception');
  assert.equal(calls.create.length, 0);
});

test('正式付款环境禁止模拟订单履约，模拟付款也不能误用正式物流接口', async () => {
  shop.MCH_ID = 'real-test-merchant';
  shop.MOCK_PAY = false;
  const pickup = await seedOrder('mock-pickup', { mock: true, fulfillment: 'pickup', readyAt: clock - 1000 });
  await assert.rejects(fulfillment.verifyOrder('staff', { code: pickup.verificationCode }), /模拟/);
  await seedOrder('mock-express', { mock: true });
  await assert.rejects(batch(['mock-express']), /模拟/);
  await seedOrder('legacy-mock', { transactionId: 'MOCK' });
  await assert.rejects(batch(['legacy-mock']), /模拟/);
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await assert.rejects(batch(['mock-express']), /正式运单/);
  await assert.rejects(batch(['legacy-mock']), /正式运单/);
  assert.equal(
    fulfillment.buildMergeGroups([order('real-order'), order('legacy-order', { transactionId: 'MOCK' })]).length,
    2,
  );
  const available = await fulfillment.fulfillmentOrders('staff');
  assert.ok(available.groups.find((g) => g.orderIds.includes('legacy-mock')).blockedReason);
  const c = config();
  c.dada.environment = 'production';
  await put('settings', 'integrations', c);
  await seedOrder('mock-courier', { mock: true, fulfillment: 'courier', readyAt: clock - 1000 });
  await assert.rejects(batch(['mock-courier'], { kind: 'courier' }), /正式运单/);
  c.dada.environment = 'sandbox';
  await put('settings', 'integrations', c);
  await put('settings', c.version, c);
  const b = await batch(['mock-courier'], { kind: 'courier' });
  shop.MCH_ID = 'real-test-merchant';
  shop.MOCK_PAY = false;
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  assert.equal(calls.courierCreate.length, 0);
  assert.equal(calls.create.length, 0);
});

test('同一个包裹同时取消只调用一次平台，不重复扣取消费', async () => {
  await seedOrder('double-cancel');
  const b = await batch(['double-cancel']);
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  const results = await Promise.allSettled([
    fulfillment.cancelShipment('staff', { id: b.shipments[0]._id }),
    fulfillment.cancelShipment('owner', { id: b.shipments[0]._id }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(calls.cancel.length, 1);
});

test('按团查看发货只返回该团的订单、运单和相关批次', async () => {
  await seedOrder('group-a-order');
  await seedOrder('group-b-order', { groupId: 'group-b' });
  const a = await batch(['group-a-order']),
    b = await batch(['group-b-order']);
  const r = await fulfillment.fulfillmentOrders('staff', { groupId: 'group-a' });
  assert.deepEqual(
    r.orders.map((o) => o._id),
    ['group-a-order'],
  );
  assert.deepEqual(
    r.shipments.map((s) => s._id),
    a.shipments.map((s) => s._id),
  );
  assert.deepEqual(
    r.batches.map((x) => x._id),
    [a._id],
  );
  assert.notEqual(a._id, b._id);
});

test('真实快递适配器使用固定业务号、先取号、同设备复打，且签名正确', async () => {
  const posted = [];
  http.postForm = async (url, data) => {
    posted.push({ url, data });
    return { success: true, code: 200, data: { kuaidinum: 'KD123', taskId: 'TASK123' } };
  };
  const c = config().kuaidi100,
    s = {
      ...order('adapter-order'),
      _id: 'S-adapter',
      businessId: 'S-adapter',
      receiver: address(),
      orderIds: ['adapter-order'],
      carrier: 'shunfeng',
      weightKg: 1,
      callbackSalt: 'independent-test-salt',
    };
  const r = await real.kuaidi.create(c, s);
  await real.kuaidi.print(c, { ...s, ...r });
  const p = JSON.parse(posted[0].data.param);
  assert.equal(p.orderId, s.businessId);
  assert.equal(p.reorder, false);
  assert.equal(p.printType, 'ORDERFIRST');
  assert.equal(p.salt, s.callbackSalt);
  assert.equal(posted[0].data.sign, real.kuaidi.md5(posted[0].data.param + posted[0].data.t + c.key + c.secret));
  assert.equal(posted[1].data.method, 'printOld');
  assert.deepEqual(JSON.parse(posted[1].data.param), { taskId: 'TASK123', siid: c.printerId });
});

test('真实达达适配器仅2005视为未找到，未知状态和平台错误不误报不存在', async () => {
  const c = config().dada,
    s = { businessId: 'S-adapter' };
  http.postJSON = async () => ({ status: 'fail', code: 2005, msg: '订单不存在' });
  assert.equal((await real.dada.query(c, s)).exists, false);
  http.postJSON = async () => ({ status: 'fail', code: 500, msg: '平台异常' });
  await assert.rejects(real.dada.query(c, s), /平台异常/);
  http.postJSON = async () => ({ status: 'success', code: 0, result: { orderId: 'S-adapter', statusCode: 'unknown' } });
  await assert.rejects(real.dada.query(c, s), /状态/);
  http.postJSON = async () => ({ status: 'success', code: 0, result: { orderId: 'different', statusCode: 1 } });
  await assert.rejects(real.dada.query(c, s), /不一致/);
});

test('定时worker禁止顾客直接调用，HTTP回调透传原body给签名验证入口', async () => {
  const worker = require('../../cloudfunctions/fulfillmentWorker');
  const callback = require('../../cloudfunctions/logisticsNotify');
  mock.__state.openid = 'customer';
  assert.equal((await worker.main({ Type: 'Timer' })).ok, false);
  assert.equal((await callback.main({ body: '{}' })).statusCode, 403);
  mock.__state.openid = '';
  mock.__state.functionHandler = async (p) => ({ result: { ok: true, data: { result: true, returnCode: '200' } } });
  const raw = 'param=%7B%22status%22%3A200%7D&sign=test';
  assert.equal(
    (await callback.main({ body: raw, headers: { 'content-type': 'application/x-www-form-urlencoded' } })).statusCode,
    200,
  );
  assert.equal(mock.__state.functionCalls.at(-1).data.body, raw);
  await worker.main({ Type: 'Timer' });
  assert.equal(mock.__state.functionCalls.at(-1).data.action, '__fulfillmentWorker');
});
