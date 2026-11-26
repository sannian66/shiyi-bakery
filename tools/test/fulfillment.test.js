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
const put = async (collection, id, data) => db.collection(collection).doc(id).set({ data });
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
  assert.match(r.image, /^data:image\/png;base64,/);
  await assert.rejects(fulfillment.verificationQrcode('other', { id: o._id }), /权限/);
  await assert.rejects(fulfillment.verificationPreview('customer', { code: o.verificationCode }), /权限/);
  await put('orders', 'duplicate', order('duplicate', { verificationCode: o.verificationCode }));
  await assert.rejects(fulfillment.verificationPreview('staff', { code: o.verificationCode }), /唯一/);
});

test('P3-5：核销小程序码按核销码+版本缓存，重复请求不再调用 getUnlimited；换版本才重新生成（评审4 P3-4 起不再上传云存储）', async () => {
  const o = await seedOrder('qr-cache', { fulfillment: 'pickup', readyAt: clock - 1000 });
  const raw = mock.openapi.wxacode.getUnlimited,
    rawUp = mock.uploadFile;
  let gen = 0,
    ups = 0;
  mock.openapi.wxacode.getUnlimited = async (...a) => {
    gen++;
    return raw(...a);
  };
  mock.uploadFile = async (...a) => {
    ups++;
    return rawUp(...a);
  };
  const savedEnv = shop.QRCODE_ENV;
  try {
    const a = await fulfillment.verificationQrcode('customer', { id: o._id });
    const b = await fulfillment.verificationQrcode('customer', { id: o._id });
    const c = await fulfillment.verificationQrcode('staff', { id: o._id });
    assert.equal(gen, 1);
    assert.equal(ups, 0, '核销码不进公开云存储');
    assert.equal(b.image, a.image);
    assert.equal(c.image, a.image);
    assert.equal(b.code, a.code);
    shop.QRCODE_ENV = shop.QRCODE_ENV === 'trial' ? 'release' : 'trial';
    await fulfillment.verificationQrcode('customer', { id: o._id });
    assert.equal(gen, 2, '换版本重新生成');
    await assert.rejects(fulfillment.verificationQrcode('other', { id: o._id }), /权限/, '缓存不绕过归属检查');
  } finally {
    mock.openapi.wxacode.getUnlimited = raw;
    mock.uploadFile = rawUp;
    shop.QRCODE_ENV = savedEnv;
  }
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

test('评审3 P3-4：快递100 回调只按签名覆盖的 param 判断类型与去重，改 pushType 不能绕过去重或改变处理分支', async () => {
  await seedOrder('push-a');
  const b = await batch(['push-a']);
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  let s = await read('shipments', b.shipments[0]._id);
  // 打印失败回调被改成 pushType=exception：仍按打印结果处理，不当成监控异常
  const failed = printCallback(s, 500);
  failed.body.pushType = 'exception';
  await fulfillment.handleCallback(failed);
  s = await read('shipments', s._id);
  assert.equal(s.state, 'print_failed');
  assert.ok(!s.monitoringError, '没有被当成监控异常');
  // 同一段已签名 param 换个 pushType 重放：按已处理去重，不新增事件
  const count = Object.keys(mock.__store().integration_events).length;
  const again = printCallback(s, 500);
  again.body.pushType = 'printStatus';
  assert.equal((await fulfillment.handleCallback(again)).message, '已处理');
  assert.equal(Object.keys(mock.__store().integration_events).length, count);
});

test('RO4 快递未知结果不再同号复取，转人工核对；明确拒绝可重试', async () => {
  await seedOrder('unknown-express');
  const b = await batch(['unknown-express']);
  kuaidi.create = async (c, s) => {
    calls.create.push({ c, s });
    throw Object.assign(new Error('响应丢失'), { uncertain: true });
  };
  await fulfillment.runShipmentBatch('owner', { id: b._id });
  const s = await read('shipments', b.shipments[0]._id);
  assert.equal(s.state, 'exception');
  assert.match(s.error, /快递100后台/);
  clock += 60001;
  await fulfillment.maintenance();
  await fulfillment.retryShipmentBatch('owner', { id: b._id });
  assert.equal(calls.create.length, 1, '不确定后不自动重复取号');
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
  clock += 31e3;
  dada.query = async (c, s) => {
    calls.query.push({ c, s });
    return { exists: true, status: 4, riderName: '测试骑手', riderPhone: '13800000001', actualFee: 1200, provider: {} };
  };
  await fulfillment.handleCallback(dadaCallback(s, 1));
  assert.equal((await read('orders', 'courier-order')).status, 'completed');
  assert.equal((await read('orders', 'courier-order')).deliveryCostIncurred, true);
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

test('P3-1 取消待确认/异常的运单：迟到的打印成功回调只记打印时间，不改回待揽收，也不能点交寄', async () => {
  for (const held of ['cancellation_check', 'exception']) {
    await seedOrder('late-' + held, { address: { ...address(), detail: '地址' + held } });
    const b = await batch(['late-' + held], { requestId: 'late-' + held });
    await fulfillment.runShipmentBatch('staff', { id: b._id });
    const id = b.shipments[0]._id;
    await db
      .collection('shipments')
      .doc(id)
      .update({ data: { state: held, printedAt: 0, error: '人工核对中' } });
    await fulfillment.handleCallback(printCallback(await read('shipments', id)));
    const after = await read('shipments', id);
    assert.equal(after.state, held);
    assert.ok(after.printedAt > 0);
    assert.equal(after.error, '人工核对中');
    await assert.rejects(fulfillment.markShipmentHandover('staff', { id }), /不能确认交寄/);
  }
});

test('P3-6 核销小程序码按订单复用：重复调用只生成一次（评审4 P3-4：存 verification_qrcodes，不上传）', async () => {
  const o = await seedOrder('qr-reuse', { fulfillment: 'pickup', readyAt: clock - 1000 });
  const cloud = require('../../cloudfunctions/api/lib/common').cloud;
  const realGen = cloud.openapi.wxacode.getUnlimited,
    realUp = cloud.uploadFile;
  let gens = 0,
    ups = 0;
  cloud.openapi.wxacode.getUnlimited = async (p) => {
    gens++;
    return realGen(p);
  };
  cloud.uploadFile = async (p) => {
    ups++;
    return realUp(p);
  };
  try {
    const a = await fulfillment.verificationQrcode('customer', { id: o._id });
    const b = await fulfillment.verificationQrcode('customer', { id: o._id });
    assert.equal(a.image, b.image);
    assert.equal(gens, 1);
    assert.equal(ups, 0);
    assert.equal(a.image, 'data:image/png;base64,' + (await read('verification_qrcodes', o._id)).png);
  } finally {
    cloud.openapi.wxacode.getUnlimited = realGen;
    cloud.uploadFile = realUp;
  }
});

test('P3-5 店员“取走”受领取窗口约束，核销记录与扫码核销同用订单 id 作键', async () => {
  const admin = require('../../cloudfunctions/api/lib/admin');
  await seedOrder('serve-late', {
    fulfillment: 'pickup',
    readyAt: clock - 1000,
    pickupStartAt: clock - 7200e3,
    pickupEndAt: clock - 60e3,
  });
  await assert.rejects(admin.serveOrder({ id: 'serve-late' }, 'staff'), /超过约定的领取时间/);
  const o = await seedOrder('serve-ok', { fulfillment: 'pickup', readyAt: clock - 1000 });
  await admin.serveOrder({ id: 'serve-ok' }, 'staff');
  const v = await read('verifications', 'serve-ok');
  assert.equal(v.orderId, 'serve-ok');
  assert.equal(v.code, o.verificationCode || '');
  assert.equal(v.via, 'serve');
  assert.equal(v.manual, true);
  assert.equal(v.reason, '店员手工确认出餐/取走', 'O15 手工确认记默认原因');
  assert.equal((await read('orders', 'serve-ok')).status, 'completed');
});

test('O15 手工出餐带原因写入核销记录；扫码核销标 via=scan；已扫码核销的单不再写第二条记录', async () => {
  const admin = require('../../cloudfunctions/api/lib/admin');
  await seedOrder('serve-why', { fulfillment: 'pickup', readyAt: clock - 1000 });
  await admin.completeOrder({ id: 'serve-why', reason: '顾客手机没电，核对手机号后取走' }, 'staff');
  assert.equal((await read('verifications', 'serve-why')).reason, '顾客手机没电，核对手机号后取走');
  const scanned = await seedOrder('scan-1', { fulfillment: 'pickup', readyAt: clock - 1000 });
  await fulfillment.verifyOrder('staff', { code: scanned.verificationCode });
  const v = await read('verifications', 'scan-1');
  assert.equal(v.via, 'scan');
  assert.equal(v.orderId, 'scan-1');
  const keys = Object.keys(mock.__store().verifications || {}).filter((k) => k === scanned.verificationCode);
  assert.equal(keys.length, 0, '不再以核销码作键');
});
