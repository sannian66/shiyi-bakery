// 评审6-订单 回归：原复现（docs/审计/评审6-订单-复现/r6-orders.test.js）改为正向断言。
// 只用内存 SDK 与虚拟时钟（orders6-env.js），不产生真实支付或物流费用。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./orders6-env');
const orders = E.lib('orders');
const finance = E.lib('finance');
const fulfillment = E.lib('fulfillment');
const admin = E.lib('admin');

const H = 3600e3;
test.beforeEach(E.reset);
test.afterEach(() => E.restore());

async function seedGroup({ fulfillments, pickupStartAt = 0, pickupEndAt = 0, stock = 10 } = {}) {
  await E.put('users', 'alice', { role: 'customer' });
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  await E.put('settings', 'shop', { shopName: '十一', shippingFee: 0, freeShippingOver: 0 });
  await E.put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1000, stock: 300 }],
  });
  await E.put('groups', 'g', {
    title: '团',
    startAt: E.env.clock - 1000,
    endAt: E.env.clock + 72 * H,
    allowedFulfillments: fulfillments,
    pickupStartAt,
    pickupEndAt,
    joined: 0,
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock, sold: 0 }],
  });
}
async function groupOrder(fulfillment, qty = 1, requestId = 'r1', groupId = 'g') {
  const payload = {
    source: 'group',
    groupId,
    mode: fulfillment === 'dinein' ? 'dinein' : 'takeout',
    fulfillment,
    ...(['express', 'courier'].includes(fulfillment) ? { address: E.address } : {}),
    items: [{ productId: 'p', skuId: 's', qty }],
  };
  const q = await orders.checkoutQuote('alice', payload);
  const o = await orders.createOrder('alice', { ...payload, quoteToken: q.quoteToken, requestId });
  await finance.payOrder('alice', { id: o._id });
  return E.read('orders', o._id);
}

// ---------- P1-1 团购堂食：窗口内核销、窗口过后出餐 ----------
test('P1-1 团购堂食在领取窗口内核销，出餐时窗口已过：出餐与完成都能结案', async () => {
  const start = E.env.clock - H,
    end = E.env.clock + 10 * 60e3;
  await seedGroup({ fulfillments: ['dinein'], pickupStartAt: start, pickupEndAt: end });
  const o = await groupOrder('dinein');
  await fulfillment.verifyOrder('staff', { code: o.verificationCode });
  await fulfillment.readyOrder('staff', { id: o._id });
  E.env.clock = end + 5 * 60e3;
  await admin.serveOrder({ id: o._id }, 'staff');
  const after = await E.read('orders', o._id);
  assert.equal(after.status, 'completed');
  assert.ok(after.verificationAt < end); // 核销时间保持原样，不被出餐改写
  assert.equal((await admin.dashboard('boss')).pendingDinein, 0);
});
test('P1-1 completeOrder 同样放行已核销的团购堂食；未核销的单过窗仍要求先延长或退款', async () => {
  const start = E.env.clock - H,
    end = E.env.clock + 10 * 60e3;
  await seedGroup({ fulfillments: ['dinein'], pickupStartAt: start, pickupEndAt: end });
  const a = await groupOrder('dinein', 1, 'ra');
  const b = await groupOrder('dinein', 1, 'rb');
  await fulfillment.verifyOrder('staff', { code: a.verificationCode });
  E.env.clock = end + 5 * 60e3;
  await admin.completeOrder({ id: a._id }, 'staff');
  assert.equal((await E.read('orders', a._id)).status, 'completed');
  // 未核销：过窗后仍不能核销、不能手工出餐，只能延长或退款
  await assert.rejects(fulfillment.verifyOrder('staff', { code: b.verificationCode }), /超过约定时间/);
  await assert.rejects(admin.serveOrder({ id: b._id }, 'staff'), /预约堂食请先到店核销/);
  await fulfillment.extendPickup('staff', { id: b._id, until: E.env.clock + H });
  await fulfillment.verifyOrder('staff', { code: b.verificationCode });
  await admin.serveOrder({ id: b._id }, 'staff');
  assert.equal((await E.read('orders', b._id)).status, 'completed');
});
test('P1-1 团购自取：未核销的单过窗手工取走仍被拒（窗口约束不放松）', async () => {
  const start = E.env.clock - H,
    end = E.env.clock + 10 * 60e3;
  await seedGroup({ fulfillments: ['pickup'], pickupStartAt: start, pickupEndAt: end });
  const o = await groupOrder('pickup');
  await fulfillment.readyOrder('staff', { id: o._id });
  E.env.clock = end + 60e3;
  await assert.rejects(admin.serveOrder({ id: o._id }, 'staff'), /超过约定的领取时间/);
});

// ---------- P2-2 达达查单：接口层不再按白名单拒绝 7/6/未知码（经 http.postJSON 打桩的端到端用例） ----------
const http = E.lib('integrations/http');
const realPost = http.postJSON;
async function courierOnDada(statusCode) {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  const dadaCfg = {
    enabled: true,
    appKey: 'k',
    appSecret: 's',
    sourceId: '1',
    shopNo: 'shop',
    environment: 'production',
    callbackUrl: 'https://x.test/dada',
    defaultWeightKg: 1,
  };
  await E.put('settings', 'iv1', { ...E.integ(), dada: dadaCfg });
  await E.put('settings', 'integrations', { ...E.integ(), dada: dadaCfg });
  await E.put('orders', 'c1o', {
    orderNo: 'c1o',
    openid: 'c1',
    schemaVersion: 3,
    source: 'menu',
    fulfillment: 'courier',
    mode: 'takeout',
    status: 'paid',
    total: 2000,
    paidAmount: 2000,
    shippingFee: 500,
    items: [{ lineId: 'p:s', productId: 'p', skuId: 's', name: '卷', qty: 1, price: 1500, netAmount: 1500 }],
    address: E.address,
    paidAt: E.env.clock,
    readyAt: E.env.clock,
    transactionId: 'TX',
    shipmentId: 'D1',
    fulfillmentLocked: true,
    logisticsStatus: 'courier_waiting',
    mock: false,
  });
  await E.put('shipments', 'D1', {
    batchId: 'B',
    businessId: 'D1',
    fulfillment: 'courier',
    carrier: 'dada',
    orderIds: ['c1o'],
    state: 'courier_waiting',
    submittedAt: E.env.clock - 120e3,
    quoteId: 'Q',
    quotedFee: 600,
    totalShipping: 500,
    leaseUntil: 0,
    attempts: 1,
    integrationVersion: 'iv1',
    nextCheckAt: 0,
  });
  const calls = [];
  http.postJSON = async (url) => {
    calls.push(url);
    if (/status\/query/.test(url))
      return { status: 'success', code: 0, result: { orderId: 'D1', statusCode, actualFee: 6 } };
    return { status: 'success', code: 0, result: { deduct_fee: 0 } };
  };
  return calls;
}
test('P2-2 达达真实查单返回 7（已过期）：运单记异常、订单打异常标记、首页“运单异常”告警，不写未知码 errors', async () => {
  try {
    const calls = await courierOnDada(7);
    await fulfillment.maintenance({ budgetMs: 45e3 });
    assert.ok(calls.some((u) => /status\/query/.test(u)));
    const s = await E.read('shipments', 'D1');
    assert.equal(s.state, 'exception');
    assert.equal(s.providerStatus, 7);
    assert.match(s.error, /已过期/);
    assert.ok(!s.pollFailures);
    assert.ok((await E.read('orders', 'c1o')).logisticsExceptionAt > 0);
    const d = await admin.dashboard('boss');
    assert.equal(d.transportException, 1);
    assert.equal(E.all('errors').filter((r) => r.scope === 'dada-status').length, 0);
  } finally {
    http.postJSON = realPost;
  }
});
test('P2-2 已过期（7）的跑腿单店员点取消：不再向平台发取消，按无取消费释放，订单回到待配送可重新发单', async () => {
  try {
    const calls = await courierOnDada(7);
    const r = await fulfillment.cancelShipment('staff', { id: 'D1' });
    assert.equal(r.shipment.state, 'cancelled');
    assert.ok(!calls.some((u) => /formalCancel/.test(u)));
    const o = await E.read('orders', 'c1o');
    assert.ok(!o.shipmentId && !o.fulfillmentLocked);
    assert.equal(o.status, 'paid');
  } finally {
    http.postJSON = realPost;
  }
});
test('P2-2 达达状态 6 按完成处理；未知码（42）记运单异常并写 errors（scope=dada-status）', async () => {
  try {
    await courierOnDada(6);
    await fulfillment.maintenance({ budgetMs: 45e3 });
    assert.equal((await E.read('shipments', 'D1')).state, 'completed');
    await E.reset();
    await courierOnDada(42);
    await fulfillment.maintenance({ budgetMs: 45e3 });
    const s = await E.read('shipments', 'D1');
    assert.equal(s.state, 'exception');
    assert.match(s.error, /无法识别的状态（42）/);
    assert.ok((await E.read('orders', 'c1o')).logisticsExceptionAt > 0);
    assert.equal(E.all('errors').filter((r) => r.scope === 'dada-status').length, 1);
    // 非整数状态码仍按查单失败退避，不当作已知状态
    await E.reset();
    await courierOnDada('abc');
    await fulfillment.maintenance({ budgetMs: 45e3 });
    const s2 = await E.read('shipments', 'D1');
    assert.equal(s2.state, 'courier_waiting');
    assert.equal(s2.pollFailures, 1);
  } finally {
    http.postJSON = realPost;
  }
});

// ---------- P2-1 运单在后台失败/卡住、fulfillmentWorker 停摆：后台首页提醒 ----------
const kuaidi = E.lib('integrations/kuaidi100');
const realKuaidi = { ...kuaidi };
async function liveExpressOrder(id, openid) {
  await E.put('orders', id, {
    orderNo: id,
    openid,
    schemaVersion: 3,
    source: 'group',
    groupId: 'g',
    fulfillment: 'express',
    mode: 'takeout',
    status: 'paid',
    total: 1000,
    paidAmount: 1000,
    shippingFee: 0,
    items: [{ lineId: 'p:s', productId: 'p', skuId: 's', name: '卷', qty: 1, price: 1000, netAmount: 1000 }],
    address: { ...E.address, name: '顾客' + openid },
    paidAt: E.env.clock,
    transactionId: 'TX' + id,
    mock: false,
  });
}
test('P2-1 快递取号结果未确认（exception）与平台拒绝取号（failed）：首页“运单需处理”逐条列出，取消运单后消失', async () => {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  await liveExpressOrder('x1', 'u1');
  await liveExpressOrder('x2', 'u2');
  let n = 0;
  kuaidi.create = async () => {
    n++;
    throw n === 1
      ? Object.assign(new Error('配送平台请求未确认，请查单确认'), { uncertain: true })
      : new Error('账户余额不足');
  };
  try {
    const b = await fulfillment.createShipmentBatch('staff', {
      orderIds: ['x1', 'x2'],
      carrier: 'shunfeng',
      requestId: 'b1',
      kind: 'express',
    });
    await fulfillment.runShipmentBatch('staff', { id: b._id });
    await fulfillment.maintenance({});
    const d = await admin.dashboard('staff'); // 店员也能看到（运单由店员处理）
    assert.equal(d.shipmentAttention, 2);
    const reasons = d.shipmentAttentionList.map((r) => r.reason).sort();
    assert.deepEqual(reasons, ['失败', '异常']);
    const failed = d.shipmentAttentionList.find((r) => r.reason === '失败');
    assert.match(failed.error, /余额不足/);
    assert.equal(failed.fulfillment, 'express');
    assert.ok(['x1', 'x2'].includes(failed.orderNo));
    assert.equal(d.fulfillmentWorkerOk, null); // 部署级心跳只给店主
    // 店员取消平台拒绝的运单（未出单）：订单解锁，告警少一条
    const failedShipment = (await Promise.all(b.shipmentIds.map((id) => E.read('shipments', id)))).find(
      (s) => s.state === 'failed',
    );
    await fulfillment.cancelShipment('staff', { id: failedShipment._id });
    const d2 = await admin.dashboard('boss');
    assert.equal(d2.shipmentAttention, 1);
    assert.equal(d2.shipmentAttentionList[0].reason, '异常');
  } finally {
    Object.assign(kuaidi, realKuaidi);
  }
});
test('P2-1 fulfillmentWorker 停摆：排队运单超过10分钟进“运单需处理”，店主首页 fulfillmentWorkerOk=false（与 timerOk 并列）', async () => {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  // 还没用过配送：没有心跳也不报
  assert.equal((await admin.dashboard('boss')).fulfillmentWorkerOk, true);
  await liveExpressOrder('x1', 'u1');
  const b = await fulfillment.createShipmentBatch('staff', {
    orderIds: ['x1'],
    carrier: 'shunfeng',
    requestId: 'b2',
    kind: 'express',
  });
  // 刚建批次、未到10分钟：worker 没心跳但有待推进运单 → 报停摆；运单本身还不算卡住
  let d = await admin.dashboard('boss');
  assert.equal(d.fulfillmentWorkerOk, false);
  assert.equal(d.shipmentAttention, 0);
  E.env.clock += 3 * H;
  await E.put('counters', 'timer', { at: E.env.clock });
  d = await admin.dashboard('boss');
  assert.equal(d.timerOk, true);
  assert.equal(d.fulfillmentWorkerOk, false);
  assert.equal(d.shipmentAttention, 1);
  assert.equal(d.shipmentAttentionList[0].reason, '排队超过10分钟');
  assert.equal(d.shipmentAttentionList[0]._id, b.shipmentIds[0]);
  // worker 恢复心跳后不再报
  await E.put('counters', 'fulfillment-worker', { at: E.env.clock });
  assert.equal((await admin.dashboard('boss')).fulfillmentWorkerOk, true);
});
test('P2-1 已记“运单异常”的订单（退签、跑腿已过期）只在运单异常告警里出现，不在“运单需处理”重复', async () => {
  try {
    await courierOnDada(7);
    await fulfillment.maintenance({ budgetMs: 45e3 });
    const d = await admin.dashboard('boss');
    assert.equal(d.transportException, 1);
    assert.equal(d.shipmentAttention, 0);
  } finally {
    http.postJSON = realPost;
  }
});

// ---------- P2-3 快递100物流订阅：独立重试队列、连续失败告警、订阅成功前不自动确认收货 ----------
async function trackedExpress() {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  const cfg = { ...E.integ(), kuaidi100: { ...E.integ().kuaidi100, trackingEnabled: true } };
  await E.put('settings', 'integrations', cfg);
  await E.put('settings', 'iv1', cfg);
  await liveExpressOrder('x1', 'u1');
  await E.put('orders', 'x1', { ...(await E.read('orders', 'x1')), readyAt: E.env.clock });
}
test('P2-3 订阅失败后 worker 按退避重试；连续失败≥3次进首页“运单需处理”；订阅成功前不自动确认收货，补上后恢复', async () => {
  await trackedExpress();
  let subscribeCalls = 0,
    subscribeOk = false;
  Object.assign(kuaidi, {
    create: async () => ({ waybill: 'SF1', taskId: 'T1', labelUrl: '', carrierOrderId: '' }),
    print: async () => ({ accepted: true }),
    subscribe: async () => {
      subscribeCalls++;
      if (!subscribeOk) throw new Error('物流订阅：网络超时');
    },
  });
  try {
    const b = await fulfillment.createShipmentBatch('staff', {
      orderIds: ['x1'],
      carrier: 'shunfeng',
      requestId: 'b3',
      kind: 'express',
    });
    await fulfillment.runShipmentBatch('staff', { id: b._id });
    const sid = b.shipmentIds[0];
    let s = await E.read('shipments', sid);
    assert.equal(subscribeCalls, 1);
    assert.match(s.monitoringError, /网络超时/);
    assert.equal(s.subscribeFails, 1);
    assert.ok(s.subscribePendingAt > 0 && s.subscribeRetryAt > E.env.clock);
    assert.equal((await admin.dashboard('boss')).shipmentAttention, 0); // 一两次失败不打扰
    // 未到重试时间不重试
    await fulfillment.maintenance({});
    assert.equal(subscribeCalls, 1);
    for (let i = 0; i < 4; i++) {
      E.env.clock += 10 * 60e3;
      await fulfillment.maintenance({});
    }
    s = await E.read('shipments', sid);
    assert.ok(subscribeCalls >= 3, '应已重试');
    assert.ok(s.subscribeFails >= 3);
    let d = await admin.dashboard('boss');
    assert.equal(d.shipmentAttention, 1);
    assert.equal(d.shipmentAttentionList[0].reason, '物流订阅失败');
    assert.match(d.shipmentAttentionList[0].error, /网络超时/);
    assert.equal(E.all('errors').filter((r) => r.scope === 'kuaidi-subscribe').length, 1);
    // 交寄后 10 天：订阅仍未成功，不自动确认收货
    await fulfillment.markShipmentHandover('staff', { id: sid });
    E.env.clock += 11 * 24 * H;
    await orders.expireJob({});
    let o = await E.read('orders', 'x1');
    assert.equal(o.status, 'shipped');
    assert.ok(!o.autoCompleted);
    // 订阅恢复：下一次重试成功，告警消失；之后到期照常自动确认收货
    subscribeOk = true;
    await fulfillment.maintenance({});
    s = await E.read('shipments', sid);
    assert.ok(s.subscribedAt > 0);
    assert.equal(s.subscribeRetryAt, 0);
    assert.equal(s.monitoringError, '');
    d = await admin.dashboard('boss');
    assert.equal(d.shipmentAttention, 0);
    E.env.clock += 24 * H;
    await orders.expireJob({});
    o = await E.read('orders', 'x1');
    assert.equal(o.status, 'completed');
    assert.equal(o.autoCompleted, true);
  } finally {
    Object.assign(kuaidi, realKuaidi);
  }
});
test('P2-3 打印失败走不到订阅这一步：worker 仍按队列补订阅；运单取消后停止重试；关掉物流订阅也停止', async () => {
  await trackedExpress();
  let subscribeCalls = 0;
  Object.assign(kuaidi, {
    create: async () => ({ waybill: 'SF2', taskId: 'T2', labelUrl: '', carrierOrderId: '' }),
    print: async () => {
      throw new Error('打印机离线');
    },
    subscribe: async () => {
      subscribeCalls++;
    },
    cancel: async () => ({ cancelled: true }),
  });
  try {
    const b = await fulfillment.createShipmentBatch('staff', {
      orderIds: ['x1'],
      carrier: 'shunfeng',
      requestId: 'b4',
      kind: 'express',
    });
    await fulfillment.runShipmentBatch('staff', { id: b._id });
    const sid = b.shipmentIds[0];
    assert.equal((await E.read('shipments', sid)).state, 'print_failed');
    assert.equal(subscribeCalls, 0);
    E.env.clock += 3 * 60e3;
    await fulfillment.maintenance({});
    assert.equal(subscribeCalls, 1);
    assert.ok((await E.read('shipments', sid)).subscribedAt > 0);

    // 另一单：订阅一直失败，运单取消后队列清掉
    await E.reset();
    await trackedExpress();
    kuaidi.print = async () => ({ accepted: true });
    kuaidi.subscribe = async () => {
      subscribeCalls++;
      throw new Error('超时');
    };
    const b2 = await fulfillment.createShipmentBatch('staff', {
      orderIds: ['x1'],
      carrier: 'shunfeng',
      requestId: 'b5',
      kind: 'express',
    });
    await fulfillment.runShipmentBatch('staff', { id: b2._id });
    const sid2 = b2.shipmentIds[0];
    await fulfillment.cancelShipment('staff', { id: sid2 });
    E.env.clock += H;
    const before = subscribeCalls;
    await fulfillment.maintenance({});
    assert.equal(subscribeCalls, before);
    assert.equal((await E.read('shipments', sid2)).subscribeRetryAt, 0);
  } finally {
    Object.assign(kuaidi, realKuaidi);
  }
});
test('P2-3 没开物流订阅的快递单不登记待订阅，到期照常自动确认收货', async () => {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  await liveExpressOrder('x1', 'u1');
  await E.put('orders', 'x1', { ...(await E.read('orders', 'x1')), readyAt: E.env.clock });
  let subscribeCalls = 0;
  Object.assign(kuaidi, {
    create: async () => ({ waybill: 'SF3', taskId: 'T3', labelUrl: '', carrierOrderId: '' }),
    print: async () => ({ accepted: true }),
    subscribe: async () => {
      subscribeCalls++;
    },
  });
  try {
    const b = await fulfillment.createShipmentBatch('staff', {
      orderIds: ['x1'],
      carrier: 'shunfeng',
      requestId: 'b6',
      kind: 'express',
    });
    await fulfillment.runShipmentBatch('staff', { id: b._id });
    const s = await E.read('shipments', b.shipmentIds[0]);
    assert.ok(!s.subscribePendingAt && !s.subscribeRetryAt);
    assert.equal(subscribeCalls, 0);
    await fulfillment.markShipmentHandover('staff', { id: s._id });
    E.env.clock += 11 * 24 * H;
    await orders.expireJob({});
    assert.equal((await E.read('orders', 'x1')).status, 'completed');
  } finally {
    Object.assign(kuaidi, realKuaidi);
  }
});
