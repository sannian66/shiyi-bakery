// 第二轮订单评审（RO1/RO4/RO5/RO9/RO11/RO21/RO22）：内存数据库与假物流适配器，不向平台创建真实运单。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const fulfillment = require('../../cloudfunctions/api/lib/fulfillment');
const kuaidi = require('../../cloudfunctions/api/lib/integrations/kuaidi100');
const dada = require('../../cloudfunctions/api/lib/integrations/dada');
const http = require('../../cloudfunctions/api/lib/integrations/http');
const real = { kuaidi: { ...kuaidi }, dada: { ...dada }, http: { ...http }, now: Date.now };
const db = mock.database();
let clock, calls;
const put = (c, id, data) => db.collection(c).doc(id).set({ data });
const read = async (c, id) => (await db.collection(c).doc(id).get()).data;
const bytes = (x) => Buffer.byteLength(JSON.stringify(x));
const config = () => ({
  version: 'iv1',
  kuaidi100: {
    enabled: true,
    key: 'k',
    secret: 's',
    printerId: 'p',
    callbackUrl: 'https://x.test/cb',
    defaultWeightKg: 1,
    sender: { name: '店', phone: '1', address: '寄件地址' },
    carriers: [{ code: 'shunfeng', name: '顺丰', partnerId: 'x', tempId: 't' }],
  },
  dada: {
    enabled: true,
    appKey: 'k',
    appSecret: 's',
    sourceId: '1',
    shopNo: '1',
    environment: 'sandbox',
    callbackUrl: 'https://x.test/cb',
    defaultWeightKg: 1,
  },
});
const item = {
  productId: 'p',
  skuId: 's',
  name: '海盐黄油卷（6只装）',
  skuName: '原味',
  image: 'cloud://env-xxxx.6465-env-xxxx-1300000000/products/very-long-file-name-0001.jpg',
  price: 3800,
  qty: 2,
  lineId: 'p:s',
  categoryId: 'c',
  categoryName: '面包',
  inventorySource: 'group',
  refundedQty: 0,
  refundedAmount: 0,
  goodsAmount: 7600,
  discountAmount: 0,
  netAmount: 7600,
};
/** 与评审复现脚本 r6/r7 相同的真实订单结构：2 行商品、完整地址、价格快照。 */
function bigOrder(i, patch = {}) {
  return {
    orderNo: 'O' + i,
    openid: 'u' + i,
    groupId: 'g',
    groupTitle: '周末团',
    source: 'group',
    mode: 'takeout',
    fulfillment: 'express',
    status: 'paid',
    paidAt: clock + i,
    createdAt: clock + i,
    items: [item, { ...item, skuId: 's2', lineId: 'p:s2' }],
    total: 16400,
    paidAmount: 16400,
    shippingFee: 1200,
    address: {
      name: '张三',
      phone: '13800000000',
      province: '浙江省',
      city: '杭州市',
      district: '西湖区',
      detail: '文三路100号1幢2单元301室' + i,
      lat: 0,
      lng: 0,
      poiName: '',
    },
    pricingPolicy: {
      fullReduceTiers: [],
      shippingFee: 1200,
      freeShippingOver: 12800,
      latitude: 30.1,
      longitude: 120.1,
      deliveryTiers: [],
      deliveryMaxM: 5000,
      deliveryFreeOver: 0,
      groupFreeShipping: false,
    },
    remark: '',
    schemaVersion: 3,
    requestSignature: 'x'.repeat(300),
    ...patch,
  };
}

test.beforeEach(async () => {
  mock.__reset();
  clock = 1800000000000;
  Date.now = () => clock;
  mock.__state.openid = '';
  calls = { create: [], print: [], query: [] };
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  const c = config();
  await put('settings', 'integrations', c);
  await put('settings', c.version, c);
  Object.assign(kuaidi, {
    create: async (cfg, s) => {
      calls.create.push(s.businessId);
      return { waybill: 'SF' + calls.create.length, taskId: 'T' + calls.create.length };
    },
    print: async (cfg, s) => {
      calls.print.push(s._id);
      return { accepted: true };
    },
  });
  dada.query = async (cfg, s) => {
    calls.query.push(s._id);
    return { exists: true, status: 2, riderName: '骑手', riderPhone: '1', actualFee: null, provider: {} };
  };
  http.postJSON = async () => {
    throw new Error('测试禁止真实网络');
  };
  http.postForm = async () => {
    throw new Error('测试禁止真实网络');
  };
});
test.afterEach(() => {
  Object.assign(kuaidi, real.kuaidi);
  Object.assign(dada, real.dada);
  Object.assign(http, real.http);
  Date.now = real.now;
});

test('RO1 1000 单待发货：发货页回包 <1MB，订单与合包分组均可按游标翻完且不重不漏', async () => {
  for (let i = 0; i < 1000; i++) await put('orders', 'O' + String(i).padStart(4, '0'), bigOrder(i));
  for (let i = 0; i < 100; i++) {
    await put('shipments', 'S' + i, {
      fulfillment: 'express',
      state: 'in_transit',
      orderIds: ['x' + i],
      createdAt: clock + i,
      receiver: { name: '张三', phone: '1', detail: '很长的地址'.repeat(20) },
      tracking: Array.from({ length: 20 }, () => ({ time: '2027-01-01 10:00', context: '快件到达'.repeat(60) })),
      callbackSalt: 'secret',
    });
  }
  const r = await fulfillment.fulfillmentOrders('boss', {});
  assert.ok(bytes(r) < 1024 * 1024, '回包 ' + bytes(r));
  assert.equal(r.groupTotal, 1000);
  assert.ok(r.nextGroupCursor);
  assert.ok(r.nextCursor);
  assert.equal(r.orders[0].openid, undefined);
  assert.equal(r.orders[0].pricingPolicy, undefined);
  assert.equal(r.orders[0].requestSignature, undefined);
  assert.equal(r.shipments[0].tracking, undefined, '运单列表不带物流轨迹');
  assert.equal(r.shipments[0].callbackSalt, undefined);
  const seenOrders = new Set(),
    seenGroups = new Set();
  for (let cursor = '', n = 0; n < 50; n++) {
    const page = await fulfillment.fulfillmentOrders('boss', { scope: 'delivery', cursor, limit: 100 });
    assert.ok(bytes(page) < 1024 * 1024);
    page.orders.forEach((o) => {
      assert.ok(!seenOrders.has(o._id));
      seenOrders.add(o._id);
    });
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  for (let cursor = '', n = 0; n < 50; n++) {
    const page = await fulfillment.fulfillmentOrders('boss', { groupCursor: cursor, groupLimit: 200, limit: 1 });
    page.groups.forEach((g) => {
      assert.ok(!seenGroups.has(g.id));
      seenGroups.add(g.id);
    });
    cursor = page.nextGroupCursor;
    if (!cursor) break;
  }
  assert.equal(seenOrders.size, 1000);
  assert.equal(seenGroups.size, 1000);
});

test('RO1 超大订单行也受 800KB 预算保护，自动减页并给出游标', async () => {
  const huge = Array.from({ length: 50 }, (_, k) => ({
    ...item,
    skuId: 's' + k,
    lineId: 'p:s' + k,
    name: '名字很长的商品'.repeat(20),
  }));
  for (let i = 0; i < 200; i++) await put('orders', 'H' + String(i).padStart(3, '0'), bigOrder(i, { items: huge }));
  const r = await fulfillment.fulfillmentOrders('boss', { limit: 100, groupLimit: 200 });
  assert.ok(bytes(r) <= 800 * 1024);
  assert.ok(r.orders.length < 100);
  assert.ok(r.nextCursor);
});

test('RO1 核销页只取未核销的到店单并分页，核销后从列表消失', async () => {
  for (let i = 0; i < 120; i++) {
    await put(
      'orders',
      'P' + String(i).padStart(3, '0'),
      bigOrder(i, {
        source: 'menu',
        fulfillment: i % 2 ? 'pickup' : 'express',
        address: null,
        readyAt: clock - 1,
        verificationCode: 'code' + String(i).padStart(6, '0'),
      }),
    );
  }
  await put(
    'orders',
    'V',
    bigOrder(500, { source: 'group', fulfillment: 'dinein', verificationAt: clock - 1, address: null }),
  );
  const first = await fulfillment.fulfillmentOrders('boss', { scope: 'instore', awaiting: 'verification', limit: 50 });
  assert.equal(first.orders.length, 50);
  assert.equal(first.groups.length, 0);
  assert.ok(first.orders.every((o) => o.fulfillment === 'pickup' && !o.verificationAt));
  const second = await fulfillment.fulfillmentOrders('boss', {
    scope: 'instore',
    awaiting: 'verification',
    limit: 50,
    cursor: first.nextCursor,
  });
  assert.equal(second.orders.length, 10);
  assert.equal(second.nextCursor, '');
  const pv = await fulfillment.verificationPreview('boss', { code: first.orders[0].verificationCode });
  assert.equal(pv.canVerify, true, '核销页按核销码查单');
  await fulfillment.verifyOrder('boss', { code: first.orders[0].verificationCode });
  const after = await fulfillment.fulfillmentOrders('boss', { scope: 'instore', awaiting: 'verification', limit: 100 });
  assert.equal(after.orders.length, 59);
});

async function queuedExpress() {
  await put('orders', 'o1', bigOrder(1, { shipmentId: 'S1', fulfillmentLocked: true, readyAt: clock - 1 }));
  await put('shipments', 'S1', {
    fulfillment: 'express',
    carrier: 'shunfeng',
    carrierName: '顺丰',
    businessId: 'S1',
    state: 'queued',
    orderIds: ['o1'],
    integrationVersion: 'iv1',
    attempts: 0,
    printAttempts: 0,
    items: [{ name: 'x', qty: 1 }],
    receiver: { name: 'a', phone: '1', detail: 'd' },
    callbackSalt: 'salt',
    createdAt: clock,
    updatedAt: clock,
  });
}

test('RO4 复现脚本：快递100取号超时后不再用同一业务号重下，转人工；店主核对后确认取消解锁', async () => {
  await queuedExpress();
  kuaidi.create = async (cfg, s) => {
    calls.create.push(s.businessId);
    throw Object.assign(new Error('配送平台请求超时，请查单确认'), { uncertain: true });
  };
  await fulfillment.maintenance();
  let s = await read('shipments', 'S1');
  assert.equal(s.state, 'exception');
  assert.match(s.error, /不会自动重复取号/);
  for (let i = 0; i < 3; i++) {
    clock += 61e3;
    await fulfillment.maintenance();
  }
  assert.deepEqual(calls.create, ['S1'], '同一业务号只调用一次');
  await fulfillment.confirmShipmentCancellation('boss', { id: 'S1', reason: '快递100后台核对未出单' });
  s = await read('shipments', 'S1');
  assert.equal(s.state, 'cancelled');
  assert.equal((await read('orders', 'o1')).fulfillmentLocked, false);
});

test('RO4 快递100明确拒绝取号（非超时）可重试；旧数据停在“待查单”的也不会重下', async () => {
  await queuedExpress();
  let n = 0;
  kuaidi.create = async (cfg, s) => {
    calls.create.push(s.businessId);
    if (++n === 1) throw Object.assign(new Error('模板不存在'), { providerCode: 500 });
    return { waybill: 'SF9', taskId: 'T9' };
  };
  await fulfillment.maintenance();
  let s = await read('shipments', 'S1');
  assert.equal(s.state, 'failed');
  assert.equal(s.submittedAt, 0);
  await put('shipment_batches', 'B1', { shipmentIds: ['S1'], orderIds: ['o1'] });
  await db
    .collection('shipments')
    .doc('S1')
    .update({ data: { batchId: 'B1' } });
  await fulfillment.retryShipmentBatch('boss', { id: 'B1' });
  s = await read('shipments', 'S1');
  assert.equal(s.waybill, 'SF9');
  assert.equal(calls.create.length, 2);
  await put('shipments', 'S2', {
    ...s,
    _id: undefined,
    businessId: 'S2',
    state: 'reconcile',
    waybill: '',
    taskId: '',
    phase: 'taking_number',
    submittedAt: clock - 1000,
    printRequestedAt: 0,
    nextCheckAt: 0,
  });
  await db
    .collection('orders')
    .doc('o1')
    .update({ data: { shipmentId: 'S2' } });
  await fulfillment.maintenance();
  assert.equal((await read('shipments', 'S2')).state, 'exception');
  assert.equal(calls.create.length, 2);
});

test('RO9 持租约写入会续租；租约被接手后取号结果仍留痕并补写到运单', async () => {
  await queuedExpress();
  kuaidi.create = async (cfg, s) => {
    calls.create.push(s.businessId);
    assert.ok((await read('shipments', 'S1')).leaseUntil >= clock + 60e3 - 1, '外部调用前已续租');
    await db
      .collection('shipments')
      .doc('S1')
      .update({ data: { leaseToken: 'someone-else' } }); // 模拟租约被他人接手
    return { waybill: 'SF-LATE', taskId: 'T-LATE' };
  };
  await fulfillment.maintenance();
  const s = await read('shipments', 'S1');
  assert.equal(s.waybill, 'SF-LATE', '结果不丢');
  const events = Object.values(mock.__store ? mock.__store().integration_events || {} : {});
  if (events.length) assert.ok(events.some((e) => e.waybill === 'SF-LATE'));
  assert.equal((await read('orders', 'o1')).expressNo, 'SF-LATE');
});

test('RO5 复现脚本：跑腿“取消待确认”不被轮询覆盖，店主仍可人工确认取消；查到已取消则自动释放', async () => {
  await put('orders', 'o1', { status: 'paid', shipmentId: 'S1', fulfillmentLocked: true, items: [{ qty: 1 }] });
  await put('shipments', 'S1', {
    fulfillment: 'courier',
    state: 'cancellation_check',
    orderIds: ['o1'],
    submittedAt: clock - 60e3,
    totalShipping: 500,
    quotedFee: 500,
    integrationVersion: 'iv1',
    updatedAt: clock - 60e3,
    leaseUntil: 0,
    error: '取消结果未确认，请先在平台核对；原订单继续锁定',
  });
  await fulfillment.maintenance();
  let s = await read('shipments', 'S1');
  assert.equal(s.state, 'cancellation_check');
  assert.equal(s.providerStatus, 2);
  const r = await fulfillment.confirmShipmentCancellation('boss', { id: 'S1', reason: '平台已核对取消' });
  assert.equal(r.shipment.state, 'cancelled');
  assert.equal((await read('orders', 'o1')).shipmentId, '');
  await put('orders', 'o2', { status: 'paid', shipmentId: 'S2', fulfillmentLocked: true, items: [{ qty: 1 }] });
  await put('shipments', 'S2', {
    fulfillment: 'courier',
    state: 'cancellation_check',
    orderIds: ['o2'],
    submittedAt: clock,
    integrationVersion: 'iv1',
    updatedAt: clock,
    totalShipping: 0,
  });
  dada.query = async () => ({ exists: true, status: 5, provider: { deductFee: 0 } });
  await fulfillment.maintenance();
  s = await read('shipments', 'S2');
  assert.equal(s.state, 'cancelled');
  await put('shipments', 'S3', {
    fulfillment: 'courier',
    state: 'cancellation_check',
    orderIds: [],
    submittedAt: clock,
    integrationVersion: 'iv1',
    updatedAt: clock,
    totalShipping: 0,
  });
  dada.query = async () => ({ exists: true, status: 3, riderName: '骑手', provider: {} });
  await fulfillment.maintenance();
  assert.equal((await read('shipments', 'S3')).state, 'in_transit', '骑手已取货则如实推进');
});

test('RO11 伪造/重复达达回调 30 秒内对同一运单只认证查单一次', async () => {
  await put('orders', 'o1', { status: 'paid', shipmentId: 'S1', fulfillmentLocked: true, items: [{ qty: 1 }] });
  await put('shipments', 'S1', {
    fulfillment: 'courier',
    businessId: 'S1',
    state: 'courier_waiting',
    orderIds: ['o1'],
    submittedAt: clock,
    integrationVersion: 'iv1',
    updatedAt: clock,
    totalShipping: 0,
  });
  const cb = (t) => {
    const data = { client_id: 'c', order_id: 'S1', update_time: String(Math.floor(t / 1000)), order_status: 4 };
    data.signature = crypto
      .createHash('md5')
      .update([data.client_id, data.order_id, data.update_time].sort().join(''))
      .digest('hex');
    return { body: data };
  };
  for (let i = 0; i < 5; i++) {
    clock += 2000;
    await fulfillment.handleCallback(cb(clock));
  }
  assert.equal(calls.query.length, 1);
  assert.ok((await read('shipments', 'S1')).nextCheckAt <= clock + 30e3, '被节流的回调交给 worker 尽快复查');
  clock += 31e3;
  await fulfillment.handleCallback(cb(clock));
  assert.equal(calls.query.length, 2);
});

test('RO21/RO22 发货页带 worker 心跳与积压提示；打印/揽收回调迟迟不到时提醒手动确认交寄', async () => {
  let r = await fulfillment.fulfillmentOrders('boss', {});
  assert.equal(r.worker.ok, false);
  assert.match(r.worker.warning, /fulfillmentWorker/);
  await put('counters', 'fulfillment-worker', { at: clock - 60e3 });
  await put('shipments', 'Q', {
    fulfillment: 'express',
    state: 'queued',
    orderIds: [],
    createdAt: clock,
    updatedAt: clock - 20 * 60e3,
  });
  await put('shipments', 'P1', {
    fulfillment: 'express',
    state: 'printing',
    waybill: 'SF1',
    orderIds: [],
    createdAt: clock,
    printRequestedAt: clock - 31 * 60e3,
  });
  await put('shipments', 'P2', {
    fulfillment: 'express',
    state: 'awaiting_pickup',
    waybill: 'SF2',
    orderIds: [],
    createdAt: clock,
    printedAt: clock - 25 * 3600e3,
  });
  await put('shipments', 'P3', {
    fulfillment: 'express',
    state: 'awaiting_pickup',
    waybill: 'SF3',
    orderIds: [],
    createdAt: clock,
    printedAt: clock - 3600e3,
  });
  r = await fulfillment.fulfillmentOrders('boss', {});
  assert.equal(r.worker.ok, true);
  assert.equal(r.worker.staleQueued, 1);
  assert.match(r.worker.warning, /1个运单排队/);
  const by = Object.fromEntries(r.shipments.map((s) => [s._id, s.attention]));
  assert.match(by.P1, /未收到打印结果/);
  assert.match(by.P2, /已交给快递/);
  assert.equal(by.P3, '');
});

test('P3-10 订单翻页（带 cursor）只按游标往后读一页，不再每页重读全部待处理单；结果与首页口径一致、不重不漏', async () => {
  for (let i = 0; i < 1200; i++) await put('orders', 'O' + String(i).padStart(4, '0'), bigOrder(i));
  const cdb = require('../../cloudfunctions/api/lib/common').db,
    realCollection = cdb.collection;
  let docsRead = 0;
  cdb.collection = (name) => {
    const wrap = (q) =>
      new Proxy(q, {
        get(target, k) {
          const v = target[k];
          if (k === 'get' && name === 'orders')
            return async (...a) => {
              const r = await v(...a);
              docsRead += r.data.length;
              return r;
            };
          return typeof v === 'function' && ['where', 'orderBy', 'skip', 'limit'].includes(k)
            ? (...a) => wrap(v(...a))
            : v;
        },
      });
    return wrap(realCollection.call(cdb, name));
  };
  try {
    const first = await fulfillment.fulfillmentOrders('boss', { scope: 'delivery', limit: 100 });
    assert.ok(first.nextCursor);
    assert.ok(first.groupTotal > 0, '首页照常给合包分组');
    const seen = new Set(first.orders.map((o) => o._id));
    let pages = 0,
      maxRead = 0,
      cursor = first.nextCursor;
    while (cursor) {
      docsRead = 0;
      const page = await fulfillment.fulfillmentOrders('boss', { scope: 'delivery', limit: 100, cursor });
      maxRead = Math.max(maxRead, docsRead);
      pages++;
      assert.equal(page.groupsOmitted, true);
      assert.deepEqual(page.groups, []);
      page.orders.forEach((o) => {
        assert.ok(!seen.has(o._id), '不重复 ' + o._id);
        seen.add(o._id);
      });
      cursor = page.nextCursor;
    }
    assert.equal(seen.size, 1200, '不漏');
    assert.ok(pages >= 11);
    assert.ok(maxRead > 0 && maxRead <= 500, '每页最多读一批 500 条，实际 ' + maxRead);
  } finally {
    cdb.collection = realCollection;
  }
});
