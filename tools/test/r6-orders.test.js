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
