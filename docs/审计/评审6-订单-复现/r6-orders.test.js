// 评审6-订单 复现用例：用例通过 = 问题仍存在。运行：node --test "docs/审计/评审6-订单-复现/*.test.js"
// 只用现有测试工具（tools/test/orders6-env.js → mock-sdk 内存数据库、虚拟时钟），不产生真实支付或物流费用。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const E = require(path.resolve(__dirname, '../../../tools/test/orders6-env'));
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
async function groupOrder(fulfillment, qty = 1, requestId = 'r1') {
  const payload = {
    source: 'group',
    groupId: 'g',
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

module.exports = { E, H, seedGroup, groupOrder, orders, finance, fulfillment, admin };

// ---------- P1-1 团购堂食：领取窗口内核销，窗口结束后出餐即永久无法完成 ----------
test('P1-1 团购堂食在领取窗口内到店核销，制作完成时窗口已过：出餐/完成被拒且无法延长，订单永久停在进行中', async () => {
  const start = E.env.clock - H,
    end = E.env.clock + 10 * 60e3; // 领取窗口还剩 10 分钟
  await seedGroup({ fulfillments: ['dinein'], pickupStartAt: start, pickupEndAt: end });
  const o = await groupOrder('dinein');
  // 顾客按时到店，店员扫码核销（团购堂食先核销再制作）
  await fulfillment.verifyOrder('staff', { code: o.verificationCode });
  await fulfillment.readyOrder('staff', { id: o._id });
  E.env.clock = end + 5 * 60e3; // 出餐时窗口刚过 5 分钟
  await assert.rejects(admin.serveOrder({ id: o._id }, 'staff'), /超过约定的领取时间/);
  await assert.rejects(admin.completeOrder({ id: o._id }, 'staff'), /超过约定的领取时间/);
  // 提示让“先延长领取时间”，但已核销的单不能延长
  await assert.rejects(fulfillment.extendPickup('staff', { id: o._id, until: E.env.clock + H }), /不能延长/);
  const after = await E.read('orders', o._id);
  assert.equal(after.status, 'paid'); // 永远是“进行中”
  // 已核销，所以首页“到店单超时未核销”提醒也不包含它：没有任何入口能把它结案
  const d = await admin.dashboard('boss');
  assert.equal(d.overdueInStore, 0);
  assert.ok(d.pendingDinein >= 1); // 但一直计在“待处理堂食”里
  // 自动确认收货只处理 shipped，10 天后依旧 paid
  E.env.clock += 11 * 24 * H;
  await orders.expireJob({});
  assert.equal((await E.read('orders', o._id)).status, 'paid');
});

// ---------- P2-1 运单在后台失败/待核对，后台首页没有任何提醒 ----------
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
test('P2-1 快递取号结果未确认（exception）与平台拒绝取号（failed）：订单仍锁在运单上，后台首页无任何告警', async () => {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  await liveExpressOrder('x1', 'u1');
  await liveExpressOrder('x2', 'u2');
  let n = 0;
  kuaidi.create = async () => {
    n++;
    // 第一单：网络超时（结果不确定）；第二单：平台明确拒绝（如余额不足）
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
    await fulfillment.runShipmentBatch('staff', { id: b._id }); // 店员点“开始”：只同步处理一单
    await fulfillment.maintenance({}); // 第二单由 fulfillmentWorker 在后台处理
    const states = (await Promise.all(b.shipmentIds.map((id) => E.read('shipments', id)))).map((s) => s.state).sort();
    assert.deepEqual(states, ['exception', 'failed']);
    for (const id of ['x1', 'x2']) {
      const o = await E.read('orders', id);
      assert.equal(o.status, 'paid');
      assert.ok(o.fulfillmentLocked && o.shipmentId); // 仍锁在失败的运单上，不能改单/退商品/重新安排
      assert.ok(!o.logisticsExceptionAt); // 订单上没有异常标记
    }
    const d = await admin.dashboard('boss');
    assert.equal(d.transportException, 0);
    assert.equal(d.courierCancelled, 0);
    // 首页返回里没有任何与运单失败/待核对相关的字段
    assert.ok(!Object.keys(d).some((k) => /shipment|worker|waybill/i.test(k)));
  } finally {
    Object.assign(kuaidi, realKuaidi);
  }
});

test('P2-1 fulfillmentWorker 触发器停摆：排队运单不处理，api 心跳正常时后台首页 timerOk 仍为 true', async () => {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  await liveExpressOrder('x1', 'u1');
  await liveExpressOrder('x2', 'u2');
  const b = await fulfillment.createShipmentBatch('staff', {
    orderIds: ['x1', 'x2'],
    carrier: 'shunfeng',
    requestId: 'b2',
    kind: 'express',
  });
  // 不跑 runShipmentBatch / worker：模拟 fulfillmentWorker 没上传触发器
  E.env.clock += 3 * H;
  await E.put('counters', 'timer', { at: E.env.clock }); // api 定时器正常
  const d = await admin.dashboard('boss');
  assert.equal(d.timerOk, true);
  assert.ok(!Object.keys(d).some((k) => /shipment|worker/i.test(k)));
  // 发货页才有 worker 警告
  const page = await fulfillment.fulfillmentOrders('staff', {});
  assert.match(page.worker.warning, /fulfillmentWorker|排队/);
  assert.equal((await E.read('shipments', b.shipmentIds[0])).state, 'queued');
});

// ---------- P3-1 改团领取日后，已付款单的团购取餐号与新领取日的号重复 ----------
const catalog = E.lib('catalog');
test('P3-1 团A领取日从D1改到D2后，已付款单保留D1序列的T001；团B在D2领取的新单也拿到T001，同一天两张T001', async () => {
  const D = 24 * H;
  const d1 = E.env.clock + D,
    d2 = E.env.clock + 2 * D;
  await seedGroup({ fulfillments: ['pickup'], pickupStartAt: d1, pickupEndAt: d1 + 4 * H });
  const a = await groupOrder('pickup', 1, 'ra');
  assert.equal(a.pickupNo, 'T001');
  // 店员把团A的领取时间改到 D2（syncGroupOrderTimes 会把已付款单的 pickupStartAt 同步过去）
  const g = await E.read('groups', 'g');
  await catalog.saveGroup({ group: { ...g, _id: 'g', pickupStartAt: d2, pickupEndAt: d2 + 4 * H } });
  assert.equal((await E.read('orders', a._id)).pickupStartAt, d2);
  // 团B本来就在 D2 领取
  await E.put('groups', 'g2', {
    ...(await E.read('groups', 'g')),
    title: '团B',
    pickupStartAt: d2,
    pickupEndAt: d2 + 4 * H,
  });
  const payload = {
    source: 'group',
    groupId: 'g2',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const q = await orders.checkoutQuote('alice', payload);
  const b = await orders.createOrder('alice', { ...payload, quoteToken: q.quoteToken, requestId: 'rb' });
  await finance.payOrder('alice', { id: b._id });
  const bo = await E.read('orders', b._id);
  assert.equal(bo.pickupNo, 'T001');
  assert.equal((await E.read('orders', a._id)).pickupStartAt, bo.pickupStartAt); // 同一领取日、同一个取餐号
});

// ---------- P2-2 达达查单白名单不含 7（已过期）与 6：评审5 的“已过期/未知状态”处理在真实接口路径上走不到 ----------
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
  http.postJSON = async (url, data) => {
    calls.push(url);
    if (/status\/query/.test(url))
      return { status: 'success', code: 0, result: { orderId: 'D1', statusCode, actualFee: 6 } };
    return { status: 'success', code: 0, result: { deduct_fee: 0 } };
  };
  return calls;
}
test('P2-2 达达真实查单返回 7（已过期）：被当“状态无法识别”的查单失败，只按退避重试，不记运单异常、首页不告警', async () => {
  try {
    await courierOnDada(7);
    await fulfillment.maintenance({ budgetMs: 45e3 });
    const s = await E.read('shipments', 'D1');
    assert.equal(s.state, 'courier_waiting'); // 评审5 预期是 exception
    assert.match(s.error, /无法识别/);
    assert.equal(s.pollFailures, 1); // 进入查单失败退避（最长30分钟），永远到不了 applyUnknownDadaStatus
    assert.ok(!(await E.read('orders', 'c1o')).logisticsExceptionAt);
    assert.equal((await fulfillment.transportExceptionAlert()).transportException, 0);
    // 再跑几轮也一样：顾客的跑腿单停在“等待骑手”，没人知道平台早已作废
    for (let i = 0; i < 5; i++) {
      E.env.clock += 31 * 60e3;
      await fulfillment.maintenance({ budgetMs: 45e3 });
    }
    assert.equal((await E.read('shipments', 'D1')).state, 'courier_waiting');
    assert.equal((await fulfillment.transportExceptionAlert()).transportException, 0);
  } finally {
    http.postJSON = realPost;
  }
});
test('P2-2 已过期（7）的跑腿单店员点取消：查单抛“无法识别”，运单卡进“取消待确认”，只能店主人工确认', async () => {
  try {
    await courierOnDada(7);
    await assert.rejects(fulfillment.cancelShipment('staff', { id: 'D1' }), /无法识别/);
    const s = await E.read('shipments', 'D1');
    assert.equal(s.state, 'cancellation_check');
    const o = await E.read('orders', 'c1o');
    assert.equal(o.shipmentId, 'D1'); // 订单仍锁定，不能重新发单
    await assert.rejects(fulfillment.confirmShipmentCancellation('staff', { id: 'D1', reason: 'x' })); // 店员无权
  } finally {
    http.postJSON = realPost;
  }
});
test('P2-2 达达未在白名单的其它状态码（如 6、42）同样在查单层被拒，评审5 的未知码告警/errors 也走不到', async () => {
  for (const code of [6, 42]) {
    await E.reset();
    try {
      await courierOnDada(code);
      await fulfillment.maintenance({ budgetMs: 45e3 });
      const s = await E.read('shipments', 'D1');
      assert.equal(s.state, 'courier_waiting');
      assert.equal(s.pollFailures, 1);
      assert.equal(E.all('errors').filter((r) => r.scope === 'dada-status').length, 0);
    } finally {
      http.postJSON = realPost;
    }
  }
});

// ---------- P2-3 快递100物流订阅一次失败就永不重试 ----------
test('P2-3 取号打印成功但物流订阅遇到一次网络错误：之后 worker 不再重试订阅，退签/拒签收不到，10 天后照常自动确认收货', async () => {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  const cfg = { ...E.integ(), kuaidi100: { ...E.integ().kuaidi100, trackingEnabled: true } };
  await E.put('settings', 'integrations', cfg);
  await E.put('settings', 'iv1', cfg);
  await liveExpressOrder('x1', 'u1');
  await E.put('orders', 'x1', { ...(await E.read('orders', 'x1')), readyAt: E.env.clock });
  let subscribeCalls = 0;
  Object.assign(kuaidi, {
    create: async () => ({ waybill: 'SF1', taskId: 'T1', labelUrl: '', carrierOrderId: '' }),
    print: async () => ({ accepted: true }),
    subscribe: async () => {
      subscribeCalls++;
      throw new Error('物流订阅：网络超时');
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
    assert.ok(!s.subscribedAt);
    // 之后很多轮 worker：运单已离开工作队列，订阅不再重试
    for (let i = 0; i < 10; i++) {
      E.env.clock += 10 * 60e3;
      await fulfillment.maintenance({});
    }
    assert.equal(subscribeCalls, 1);
    // 店员按提示点“已交给快递”，之后包裹被拒签退回——没有订阅就没有回调，系统毫不知情
    await fulfillment.markShipmentHandover('staff', { id: sid });
    s = await E.read('shipments', sid);
    assert.equal(s.state, 'in_transit');
    E.env.clock += 11 * 24 * H;
    await orders.expireJob({});
    const o = await E.read('orders', 'x1');
    assert.equal(o.status, 'completed');
    assert.equal(o.autoCompleted, true);
    assert.equal((await admin.dashboard('boss')).transportException, 0);
  } finally {
    Object.assign(kuaidi, realKuaidi);
  }
});

// ---------- P3-2 超时改单撤销连续失败：没有失败计数与首页告警（超时取消订单有 expireCheckFails≥3 告警） ----------
const changes = E.lib('changes');
test('P3-2 待补款改单到期后撤销一直失败（查单/关单出错）：订单资金锁与暂占库存一直保留，资金告警与首页都不提示', async () => {
  await E.put('users', 'alice', { role: 'customer' });
  await E.put('settings', 'shop', { shopName: '十一' });
  await E.put('products', 'p', {
    name: '卷',
    onSale: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1000, stock: 10 }],
  });
  const payload = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const q = await orders.checkoutQuote('alice', payload);
  const o = await orders.createOrder('alice', { ...payload, quoteToken: q.quoteToken, requestId: 'r' });
  await finance.payOrder('alice', { id: o._id });
  const p = { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 3 }] };
  const pv = await changes.previewOrderChange('boss', p);
  const c = await changes.createOrderChange('boss', { ...p, quoteToken: pv.quoteToken, requestId: 'c1' });
  assert.equal(c.status, 'awaiting_payment');
  const realClose = finance.closeWechatPayment;
  finance.closeWechatPayment = async () => {
    throw new Error('微信查单失败');
  };
  try {
    for (let i = 0; i < 12; i++) {
      E.env.clock += 20 * 60e3;
      await changes.maintenance({});
    }
    const cur = await E.read('order_changes', c._id);
    assert.equal(cur.status, 'awaiting_payment');
    assert.match(cur.cancelError, /查单失败/);
    assert.equal(cur.cancelFails, undefined); // 没有连续失败计数
    const order = await E.read('orders', o._id);
    assert.ok(order.financialLock && order.pendingChangeId); // 4 小时后订单仍锁，不能制作/核销/配送
    assert.equal((await E.read('products', 'p')).skus[0].stock, 7); // 暂占的 2 份一直不返还
    const alerts = await finance.fundsAlerts();
    assert.equal(alerts.stuckChanges, 0);
    const d = await admin.dashboard('boss');
    assert.deepEqual(d.awaitingChangePayments, []); // 只列未到期的
    assert.deepEqual(d.maintenanceAlerts, []); // changes 子任务吞掉了单笔失败，不计维护失败
  } finally {
    finance.closeWechatPayment = realClose;
  }
});
