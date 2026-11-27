// fix/orders7 回归：评审5-订单（docs/审计/评审5-订单.md）P2-1、P3-1～P3-8。
// 评审复现脚本 r5-orders.test.js 断言的是“问题仍存在”，这里逐条改成修好后的正向断言。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./orders6-env');
const orders = E.lib('orders');
const finance = E.lib('finance');
const fulfillment = E.lib('fulfillment');
const admin = E.lib('admin');
const notify = E.lib('notify');
const dada = E.lib('integrations/dada');
const realDada = { ...dada };

const H = 3600e3;
async function seed({ fulfillments = ['express'], pickupStartAt = 0, pickupEndAt = 0, stock = 10 } = {}) {
  await E.put('users', 'alice', { role: 'customer' });
  await E.put('users', 'bob', { role: 'customer' });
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
async function groupOrder(fulfillment, qty, requestId, openid = 'alice') {
  const payload = {
    source: 'group',
    groupId: 'g',
    mode: 'takeout',
    fulfillment,
    ...(fulfillment === 'express' ? { address: E.address } : {}),
    items: [{ productId: 'p', skuId: 's', qty }],
  };
  const q = await orders.checkoutQuote(openid, payload);
  const o = await orders.createOrder(openid, { ...payload, quoteToken: q.quoteToken, requestId });
  await finance.payOrder(openid, { id: o._id });
  return E.read('orders', o._id);
}

test.beforeEach(E.reset);
test.afterEach(() => {
  Object.assign(dada, realDada);
  E.restore();
});

// ---------- P2-1 达达已过期 / 未知状态码 ----------
async function courierSetup() {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
  await E.put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  await E.put('orders', 'c1o', {
    orderNo: 'c1o',
    openid: 'c1',
    source: 'menu',
    fulfillment: 'courier',
    mode: 'takeout',
    status: 'paid',
    total: 2000,
    paidAmount: 2000,
    shippingFee: 500,
    items: [{ productId: 'p', skuId: 's', name: '卷', qty: 1, price: 1500 }],
    address: E.address,
    paidAt: E.env.clock,
    transactionId: 'TX',
    shipmentId: 'D1',
    fulfillmentLocked: true,
    mock: false,
  });
  await E.put('shipments', 'D1', {
    batchId: 'B',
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
}
const errorsOf = async (scope) => E.all('errors').filter((r) => r.scope === scope);

test('P2-1 达达查单返回 7（已过期）：记运单异常、首页告警；店员取消任务不再向平台发取消，订单回待配送可重新发单', async () => {
  await courierSetup();
  let cancelCalls = 0;
  Object.assign(dada, {
    query: async () => ({ exists: true, status: 7, provider: {} }),
    cancel: async () => {
      cancelCalls++;
      return { fee: 0 };
    },
  });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const s = await E.read('shipments', 'D1');
  assert.equal(s.state, 'exception');
  assert.equal(s.providerStatus, 7);
  assert.ok(s.unknownStatusAt > 0);
  assert.match(s.error, /已过期/);
  assert.equal(s.pollFailures, 0, '不再按查单失败无限退避');
  const o = await E.read('orders', 'c1o');
  assert.ok(o.logisticsExceptionAt > 0, '订单记运单异常');
  const ex = await fulfillment.transportExceptionAlert();
  assert.equal(ex.transportException, 1, '首页“运单异常”告警');
  assert.equal(ex.transportExceptionOrders[0].orderNo, 'c1o');
  assert.equal((await errorsOf('dada-status')).length, 0, '7 是已知含义（已过期），不当未知码写 errors');
  // 仍按较长间隔继续轮询
  assert.ok(s.nextCheckAt - E.env.clock >= 10 * 60e3 - 1);
  // 店员（非店主）直接取消任务：已过期不再调平台取消，订单回到待配送
  const r = await fulfillment.cancelShipment('staff', { id: 'D1' });
  assert.equal(r.shipment.state, 'cancelled');
  assert.equal(cancelCalls, 0);
  const after = await E.read('orders', 'c1o');
  assert.equal(after.shipmentId, '');
  assert.equal(after.fulfillmentLocked, false);
  assert.equal(after.logisticsExceptionAt, 0);
  assert.equal((await fulfillment.transportExceptionAlert()).transportException, 0);
});

test('P2-1 达达返回未知状态码：记运单异常、写 errors（同一状态只写一次），平台恢复已知状态后自动回到正常流程', async () => {
  await courierSetup();
  let status = 42;
  Object.assign(dada, { query: async () => ({ exists: true, status, provider: {}, riderName: '骑手' }) });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  let s = await E.read('shipments', 'D1');
  assert.equal(s.state, 'exception');
  assert.match(s.error, /无法识别的状态（42）/);
  assert.ok((await E.read('orders', 'c1o')).logisticsExceptionAt > 0);
  assert.equal((await fulfillment.transportExceptionAlert()).transportException, 1);
  const errs = await errorsOf('dada-status');
  assert.equal(errs.length, 1);
  assert.match(errs[0].msg, /42/);
  E.env.clock += 11 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  assert.equal((await errorsOf('dada-status')).length, 1, '同一未知状态不重复写 errors');
  // 平台恢复为“待取货”：回到等待骑手，清掉订单异常标记
  status = 2;
  E.env.clock += 11 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  s = await E.read('shipments', 'D1');
  assert.equal(s.state, 'courier_waiting');
  assert.equal(s.unknownStatusAt, 0);
  assert.equal(s.error, '');
  assert.equal((await E.read('orders', 'c1o')).logisticsExceptionAt, 0);
  // 之后骑手取货：照常发货
  status = 3;
  E.env.clock += 3 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  assert.equal((await E.read('orders', 'c1o')).status, 'shipped');
});

test('P2-1 未知状态码的运单店员取消任务：仍向平台发正式取消（不确定平台状态）', async () => {
  await courierSetup();
  let cancelCalls = 0;
  Object.assign(dada, {
    query: async () => ({ exists: true, status: 42, provider: {} }),
    cancel: async () => {
      cancelCalls++;
      return { fee: 0 };
    },
  });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const r = await fulfillment.cancelShipment('staff', { id: 'D1' });
  assert.equal(r.shipment.state, 'cancelled');
  assert.equal(cancelCalls, 1);
  assert.equal((await E.read('orders', 'c1o')).shipmentId, '');
});

// ---------- P3-1 参团人数按退款前后是否整单退判断 ----------
test('P3-1 已制作团购单部分退款后手工返库：订单仍有效，参团人数不变', async () => {
  await seed();
  const o = await groupOrder('express', 2, 'j1');
  assert.equal((await E.read('groups', 'g')).joined, 1);
  await fulfillment.startPreparation('boss', { id: o._id });
  const line = (await E.read('orders', o._id)).items[0];
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: '少做一个',
    requestId: 'rf1',
  });
  assert.equal(r.status, 'success');
  assert.equal(r.requiresReturn, true);
  assert.equal((await E.read('groups', 'g')).joined, 1, '部分退款不算退团');
  await finance.returnRefundStock('boss', { refundId: r._id });
  assert.equal((await E.read('orders', o._id)).status, 'paid');
  assert.equal((await E.read('groups', 'g')).items[0].sold, 1, '库存照常返还');
  assert.equal((await E.read('groups', 'g')).joined, 1, '仍有效的订单不算退团');
});

test('P3-1 已制作团购单整单退款：退款落账即减参团人数，之后手工返库不再重复减', async () => {
  await seed();
  await groupOrder('express', 1, 'other', 'bob');
  const o = await groupOrder('express', 2, 'j2');
  assert.equal((await E.read('groups', 'g')).joined, 2);
  await fulfillment.startPreparation('boss', { id: o._id });
  const r = await finance.refundOrder('boss', { id: o._id, reason: '整单退', requestId: 'rf2' });
  assert.equal(r.status, 'success');
  assert.equal((await E.read('orders', o._id)).status, 'refunded');
  assert.equal((await E.read('groups', 'g')).joined, 1, '整单退完减 1');
  assert.equal((await E.read('groups', 'g')).items[0].sold, 3, '已制作待验收，库存先不返');
  await finance.returnRefundStock('boss', { refundId: r._id });
  assert.equal((await E.read('groups', 'g')).joined, 1, '返库不重复减');
  assert.equal((await E.read('groups', 'g')).items[0].sold, 1);
});

test('P3-1 已制作团购单分两次退完：第二次退款（退完剩余）才减参团人数', async () => {
  await seed();
  const o = await groupOrder('express', 2, 'j3');
  await fulfillment.startPreparation('boss', { id: o._id });
  const line = (await E.read('orders', o._id)).items[0];
  const r1 = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: '一',
    requestId: 'rf3a',
  });
  await finance.returnRefundStock('boss', { refundId: r1._id });
  assert.equal((await E.read('groups', 'g')).joined, 1);
  await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: '二',
    requestId: 'rf3b',
  });
  assert.equal((await E.read('orders', o._id)).status, 'refunded');
  assert.equal((await E.read('groups', 'g')).joined, 0);
});

// ---------- P3-2 手工出餐/取走检查领取开始时间 ----------
test('P3-2 团购自取：领取开始前扫码与手工“取走”都拒绝；到了领取时间手工取走照常', async () => {
  await seed({ fulfillments: ['pickup'], pickupStartAt: E.env.clock + 5 * H, pickupEndAt: E.env.clock + 8 * H });
  const o = await groupOrder('pickup', 1, 'w1');
  await fulfillment.readyOrder('boss', { id: o._id });
  const cur = await E.read('orders', o._id);
  const pv = await fulfillment.verificationPreview('boss', { code: cur.verificationCode });
  assert.equal(pv.canVerify, false);
  assert.match(pv.reason, /还没到约定的到店时间/);
  await assert.rejects(admin.serveOrder({ id: o._id }, 'boss'), /还没到约定的领取时间（\d+月\d+日 \d{2}:\d{2} 起）/);
  const still = await E.read('orders', o._id);
  assert.equal(still.status, 'paid');
  assert.equal(E.all('verifications').length, 0, '没有写手工核销记录');
  E.env.clock += 5 * H + 1;
  await admin.serveOrder({ id: o._id }, 'boss');
  assert.equal((await E.read('orders', o._id)).status, 'completed');
});

test('P3-2 旧单没有领取时间快照时按团上的领取开始时间判断', async () => {
  await seed({ fulfillments: ['pickup'], pickupStartAt: E.env.clock + 5 * H, pickupEndAt: E.env.clock + 8 * H });
  const o = await groupOrder('pickup', 1, 'w2');
  await fulfillment.readyOrder('boss', { id: o._id });
  await E.C('orders')
    .doc(o._id)
    .update({ data: { pickupStartAt: 0 } });
  await assert.rejects(admin.serveOrder({ id: o._id }, 'boss'), /还没到约定的领取时间/);
});

// ---------- P3-6 归档检查资金锁/待返库 ----------
async function endedOrder(id, extra = {}) {
  await E.put('orders', id, {
    orderNo: id,
    openid: 'c',
    source: 'menu',
    fulfillment: 'pickup',
    mode: 'takeout',
    status: 'completed',
    paidAt: E.env.clock - H,
    items: [{ productId: 'p', skuId: 's', qty: 1, price: 100 }],
    ...extra,
  });
}
test('P3-6 带资金锁、取消后到账、已退款待返库的订单不能归档；处理完后可以归档', async () => {
  await endedOrder('L1', { pendingRefundId: 'Fx', financialLock: true });
  await assert.rejects(admin.deleteOrder({ id: 'L1' }, 'boss'), /退款或改单在处理/);
  assert.notEqual((await E.read('orders', 'L1')).archived, true);
  await endedOrder('L2', { status: 'cancelled', paidAfterCancel: true });
  await assert.rejects(admin.deleteOrder({ id: 'L2' }, 'boss'), /取消后又收到付款/);
  await endedOrder('L3', { status: 'refunded' });
  await E.put('refunds', 'R3', { orderId: 'L3', status: 'success', requiresReturn: true, items: [{ qty: 1 }] });
  await assert.rejects(admin.deleteOrder({ id: 'L3' }, 'boss'), /还没返库存/);
  await E.C('refunds')
    .doc('R3')
    .update({ data: { stockReturned: true } });
  await admin.deleteOrder({ id: 'L3' }, 'boss');
  assert.equal((await E.read('orders', 'L3')).archived, true);
  await endedOrder('L4');
  await admin.deleteOrder({ id: 'L4' }, 'boss');
  assert.equal((await E.read('orders', 'L4')).archived, true, '普通已完成单照常归档');
});

// ---------- P3-7 团购到店单领取开始前备好：通知文案带领取时间 ----------
test('P3-7 领取开始前标记备好：通知文案写明领取开始时间（不超过模板 20 字）；领取开始后照旧', async () => {
  const start = Date.parse('2027-01-28T10:00:00+08:00');
  E.env.clock = start - 20 * H;
  await seed({ fulfillments: ['pickup'], pickupStartAt: start, pickupEndAt: start + 4 * H });
  const o = await groupOrder('pickup', 1, 'r1');
  const r = await fulfillment.readyOrder('boss', { id: o._id });
  assert.equal(r.ok, true);
  const order = await E.read('orders', o._id);
  const v = notify.valuesOf('ready', order, { shopName: '十一', address: '店' });
  assert.equal(v.tip, '请于1月28日10:00后到店领取');
  assert.ok(v.tip.length <= 20);
  E.env.clock = start + 60e3;
  assert.match(notify.valuesOf('ready', order, { shopName: '十一' }).tip, /团购面包备好啦/);
  // 普通自取不受影响
  assert.match(
    notify.valuesOf('ready', { ...order, source: 'menu', groupId: '' }, { shopName: '十一' }).tip,
    /面包备好啦/,
  );
});

// ---------- P3-3 首页“到店单超时未核销”按领取截止时间筛选 ----------
function inStoreOrder(id, extra) {
  return E.put('orders', id, {
    orderNo: id,
    openid: 'c',
    source: 'menu',
    fulfillment: 'pickup',
    mode: 'takeout',
    status: 'paid',
    items: [{ productId: 'p', skuId: 's', qty: 1, price: 100 }],
    mock: false,
    transactionId: 'TX',
    ...extra,
  });
}
test('P3-3 先付款、领取窗口在后天的 100 多张团购单不会挤掉真正超时的到店单；三种截止依据都计入且总数不封顶 100', async () => {
  const t0 = E.env.clock;
  await E.put('settings', 'shop', { shopName: '十一' });
  for (let i = 0; i < 120; i++)
    await inStoreOrder('G' + String(i).padStart(3, '0'), {
      source: 'group',
      groupId: 'g',
      paidAt: t0 - 72 * H + i,
      pickupStartAt: t0 + 40 * H,
      pickupEndAt: t0 + 48 * H,
    });
  await inStoreOrder('M1', { paidAt: t0 - 24 * H, pickupAt: t0 - 20 * H }); // 预约自取，已超时
  await inStoreOrder('M2', { paidAt: t0 - 13 * H, fulfillment: 'dinein' }); // 未预约，付款超过 12 小时
  await inStoreOrder('M3', { paidAt: t0 - 3 * H, pickupAt: t0 + H }); // 预约还没到，未超时
  await inStoreOrder('G-old', {
    source: 'group',
    groupId: 'g',
    paidAt: t0 - 96 * H,
    pickupEndAt: t0 - H,
  }); // 团购领取窗口已过
  await inStoreOrder('G-ext', {
    source: 'group',
    groupId: 'g',
    paidAt: t0 - 96 * H,
    pickupEndAt: t0 - H,
    pickupExtendedUntil: t0 + H,
  }); // 已延长，未超时
  await inStoreOrder('G-ver', {
    source: 'group',
    groupId: 'g',
    fulfillment: 'dinein',
    paidAt: t0 - 96 * H,
    pickupEndAt: t0 - H,
    verificationAt: t0 - 2 * H,
  }); // 已核销待出餐，不算未核销
  const d = await admin.dashboard();
  assert.equal(d.overdueInStore, 3);
  assert.deepEqual(d.overdueInStoreOrders.map((o) => o.orderNo).sort(), ['G-old', 'M1', 'M2']);
  // 超过 100 单时计数不封顶
  for (let i = 0; i < 105; i++) await inStoreOrder('X' + i, { paidAt: t0 - 13 * H - i });
  const d2 = await admin.dashboard();
  assert.equal(d2.overdueInStore, 108);
  assert.equal(d2.overdueInStoreOrders.length, 10);
  assert.equal(d2.overdueInStoreOrders[0].orderNo, 'M1', '按截止时间最早的排前');
});

// ---------- P3-4 取餐号按领取日/团维度编号 ----------
test('P3-4 同团自取单分两天付款、同一天来取：取餐号按领取日连续编号（T001/T002），不与当天普通点单撞号', async () => {
  await seed({ fulfillments: ['pickup'], pickupStartAt: E.env.clock + 50 * H, pickupEndAt: E.env.clock + 54 * H });
  const a = await groupOrder('pickup', 1, 'n1', 'alice');
  E.env.clock += 24 * H; // 第二天
  const b = await groupOrder('pickup', 1, 'n2', 'bob');
  assert.equal(a.pickupStartAt, b.pickupStartAt, '同一领取窗口');
  assert.equal(a.pickupNo, 'T001');
  assert.equal(b.pickupNo, 'T002');
  // 当天普通点单照旧从 001 起
  const payload = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const q = await orders.checkoutQuote('alice', payload);
  const m = await orders.createOrder('alice', { ...payload, quoteToken: q.quoteToken, requestId: 'm1' });
  await finance.payOrder('alice', { id: m._id });
  assert.equal((await E.read('orders', m._id)).pickupNo, '001');
});

// ---------- P3-8 同一请求号比对自取时间与电话 ----------
async function menuPickupSetup() {
  await E.put('users', 'alice', { role: 'customer' });
  await E.put('settings', 'shop', { shopName: '十一', address: '店' });
  await E.put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1000, stock: 30 }],
  });
  const payload = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const q = await orders.checkoutQuote('alice', payload);
  return { ...payload, quoteToken: q.quoteToken };
}
test('P3-8 同一请求号改了自取时间或电话再提交：返回明确错误 REQUEST_CHANGED，不静默返回旧单；内容一致仍返回原单', async () => {
  const p = await menuPickupSetup();
  const first = await orders.createOrder('alice', { ...p, requestId: 'same', pickupTime: '18:00', pickupPhone: '139' });
  const again = await orders.createOrder('alice', { ...p, requestId: 'same', pickupTime: '18:00', pickupPhone: '139' });
  assert.equal(again._id, first._id, '网络超时重试内容一致：返回原单');
  await assert.rejects(
    orders.createOrder('alice', { ...p, requestId: 'same', pickupTime: '19:30', pickupPhone: '139' }),
    (e) => e.code === 'REQUEST_CHANGED' && /自取时间或电话/.test(e.message),
  );
  await assert.rejects(
    orders.createOrder('alice', { ...p, requestId: 'same', pickupTime: '18:00', pickupPhone: '138' }),
    (e) => e.code === 'REQUEST_CHANGED',
  );
  assert.equal((await E.read('orders', first._id)).pickupTime, '18:00');
  assert.equal(E.all('orders').length, 1, '没有多建订单');
});

test('P3-8 上线前按旧签名建的单：同号重提且自取时间一致仍返回原单，不一致报 REQUEST_CHANGED', async () => {
  const p = await menuPickupSetup();
  const first = await orders.createOrder('alice', { ...p, requestId: 'old', pickupTime: '18:00' });
  const doc = await E.read('orders', first._id);
  const legacy = JSON.parse(doc.requestSignature).sig;
  await E.C('orders')
    .doc(first._id)
    .update({ data: { requestSignature: legacy } });
  const again = await orders.createOrder('alice', { ...p, requestId: 'old', pickupTime: '18:00' });
  assert.equal(again._id, first._id);
  await assert.rejects(
    orders.createOrder('alice', { ...p, requestId: 'old', pickupTime: '19:30' }),
    (e) => e.code === 'REQUEST_CHANGED',
  );
});
