// 评审5-订单 复现用例（只读业务代码，不改实现）。运行：
//   node --test docs/审计/评审5-订单-复现/r5-orders.test.js
// 约定：每条用例断言的是「当前（有问题的）行为」——用例通过 = 问题仍存在。
// 修复后对应用例会变红：届时把断言改成正向（期望行为）并移入 tools/test/ 正式回归。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '../../..');
const E = require(path.join(ROOT, 'tools/test/orders6-env'));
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

// ---------- R5-P3-1 参团人数漂移 ----------
test('R5-P3-1a 已制作团购单部分退款后手工返库：参团人数被减 1（订单仍有效）', async () => {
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
  await finance.returnRefundStock('boss', { refundId: r._id });
  assert.equal((await E.read('orders', o._id)).status, 'paid', '订单仍有 1 件未退、仍有效');
  assert.equal((await E.read('groups', 'g')).items[0].sold, 1);
  assert.equal((await E.read('groups', 'g')).joined, 0, '问题：仍有效的订单被算作退团');
});

test('R5-P3-1b 已制作团购单整单退款后返库：参团人数没有减（与未制作整单退款不一致）', async () => {
  await seed();
  const o = await groupOrder('express', 2, 'j2');
  await fulfillment.startPreparation('boss', { id: o._id });
  const r = await finance.refundOrder('boss', { id: o._id, reason: '整单退', requestId: 'rf2' });
  assert.equal(r.status, 'success');
  await finance.returnRefundStock('boss', { refundId: r._id });
  assert.equal((await E.read('orders', o._id)).status, 'refunded');
  assert.equal((await E.read('groups', 'g')).joined, 1, '问题：整单退完仍计 1 人参团');
});

// ---------- R5-P3-2 手工取走越过领取开始时间 ----------
test('R5-P3-2 团购自取：扫码核销在领取开始前被拒，店员手工“取走”却成功', async () => {
  await seed({ fulfillments: ['pickup'], pickupStartAt: E.env.clock + 5 * H, pickupEndAt: E.env.clock + 8 * H });
  const o = await groupOrder('pickup', 1, 'w1');
  await fulfillment.readyOrder('boss', { id: o._id });
  const { code } = await fulfillment.verificationQrcode('alice', { id: o._id }).catch(() => ({}));
  const cur = await E.read('orders', o._id);
  const pv = await fulfillment.verificationPreview('boss', { code: code || cur.verificationCode });
  assert.equal(pv.canVerify, false);
  assert.match(pv.reason, /还没到约定的到店时间/);
  await admin.serveOrder({ id: o._id }, 'boss');
  assert.equal((await E.read('orders', o._id)).status, 'completed', '问题：手工取走没按领取开始时间拒绝');
});

// ---------- R5-P3-3 首页“到店单超时未核销”只看最早 100 单 ----------
test('R5-P3-3 先付款、领取窗口在后天的 100 张团购自取单会把真正已超时的到店单挤出首页提醒', async () => {
  const t0 = E.env.clock;
  await E.put('settings', 'shop', { shopName: '十一' });
  // 100 张：3 天前付款，领取窗口在后天（未超时）
  for (let i = 0; i < 100; i++)
    await E.put('orders', 'G' + String(i).padStart(3, '0'), {
      orderNo: 'G' + i,
      openid: 'c',
      source: 'group',
      groupId: 'g',
      fulfillment: 'pickup',
      mode: 'takeout',
      status: 'paid',
      paidAt: t0 - 72 * H + i,
      pickupStartAt: t0 + 40 * H,
      pickupEndAt: t0 + 48 * H,
      items: [{ productId: 'p', skuId: 's', qty: 1, price: 100 }],
      mock: false,
      transactionId: 'TX',
    });
  // 1 张普通自取：昨天付款、预约 20 小时前，早已超时未取
  await E.put('orders', 'M1', {
    orderNo: 'M1',
    openid: 'c',
    source: 'menu',
    fulfillment: 'pickup',
    mode: 'takeout',
    status: 'paid',
    paidAt: t0 - 24 * H,
    pickupAt: t0 - 20 * H,
    items: [{ productId: 'p', skuId: 's', qty: 1, price: 100 }],
    mock: false,
    transactionId: 'TX',
  });
  assert.ok(admin.inStoreDeadline(await E.read('orders', 'M1')) < t0, 'M1 确已超时');
  const d = await admin.dashboard();
  assert.equal(d.overdueInStore, 0, '问题：已超时的 M1 没有被提醒');
});

// ---------- R5-P3-4 取餐号按付款日编号，团购跨日付款在同一领取日撞号 ----------
test('R5-P3-4 两张同团自取单分两天付款，领取当天取餐号相同', async () => {
  await seed({ fulfillments: ['pickup'], pickupStartAt: E.env.clock + 50 * H, pickupEndAt: E.env.clock + 54 * H });
  const a = await groupOrder('pickup', 1, 'n1', 'alice');
  E.env.clock += 24 * H; // 第二天
  const b = await groupOrder('pickup', 1, 'n2', 'bob');
  assert.equal(a.pickupStartAt, b.pickupStartAt, '同一领取窗口');
  assert.equal(a.pickupNo, '001');
  assert.equal(b.pickupNo, a.pickupNo, '问题：同一天来取的两单取餐号都是 001');
});

// ---------- R5-P2-1 达达“已过期”状态无法识别 ----------
test('R5-P2-1 达达查单返回 7（已过期）：运单停在等待骑手、只记错误，订单一直锁在配送中，首页无告警', async () => {
  E.shop.MCH_ID = '1900000000';
  E.shop.MOCK_PAY = false;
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
  Object.assign(dada, { query: async () => ({ exists: true, status: 7, provider: {} }) });
  for (let i = 0; i < 3; i++) {
    await fulfillment.maintenance({ budgetMs: 45e3 });
    E.env.clock += 31 * 60e3;
  }
  const s = await E.read('shipments', 'D1');
  assert.equal(s.state, 'courier_waiting', '问题：已过期的跑腿单仍显示等待骑手');
  assert.match(s.error, /无法识别/);
  assert.ok(s.pollFailures >= 3);
  assert.equal((await E.read('orders', 'c1o')).fulfillmentLocked, true, '订单仍锁在配送中');
  const alert = await fulfillment.courierCancelAlert();
  assert.equal(alert.courierCancelled, 0, '问题：首页没有任何告警');
  const ex = await fulfillment.transportExceptionAlert();
  assert.equal(ex.transportException, 0);
});

// ---------- R5-P3-6 归档不检查资金锁 ----------
test('R5-P3-6 已完成但退款仍在进行中（带资金锁）的订单可以被归档，从待处理列表消失', async () => {
  await E.put('orders', 'L1', {
    orderNo: 'L1',
    openid: 'c',
    source: 'menu',
    fulfillment: 'pickup',
    mode: 'takeout',
    status: 'completed',
    paidAt: E.env.clock - H,
    pendingRefundId: 'Fx',
    financialLock: true,
    items: [{ productId: 'p', skuId: 's', qty: 1, price: 100 }],
  });
  await admin.deleteOrder({ id: 'L1' }, 'boss');
  assert.equal((await E.read('orders', 'L1')).archived, true, '问题：带资金锁的订单被归档');
});

// ---------- R5-P3-7 团购自取“已备好”通知不带领取时间 ----------
test('R5-P3-7 领取开始前标记备好即推送“请到店出示核销码领取”，文案不含领取时间', async () => {
  await seed({ fulfillments: ['pickup'], pickupStartAt: E.env.clock + 20 * H, pickupEndAt: E.env.clock + 24 * H });
  const o = await groupOrder('pickup', 1, 'r1');
  const r = await fulfillment.readyOrder('boss', { id: o._id });
  assert.equal(r.ok, true, '领取开始前 20 小时即可标记备好');
  const v = notify.valuesOf('ready', await E.read('orders', o._id), { shopName: '十一', address: '店' });
  assert.match(v.tip, /请到店出示核销码领取/);
  assert.doesNotMatch(v.tip, /\d{1,2}:\d{2}|月|日/, '问题：顾客按通知提前到店会被核销拒绝');
});

// ---------- R5-P3-8 同一请求号换了自取时间重提，静默返回旧单 ----------
test('R5-P3-8 下单超时后顾客改了自取时间再提交（同一请求号）：返回原单、不报错，自取时间仍是旧的', async () => {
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
  const first = await orders.createOrder('alice', {
    ...payload,
    quoteToken: q.quoteToken,
    requestId: 'same',
    pickupTime: '18:00',
  });
  const again = await orders.createOrder('alice', {
    ...payload,
    quoteToken: q.quoteToken,
    requestId: 'same',
    pickupTime: '19:30',
  });
  assert.equal(again._id, first._id);
  assert.equal(again.pickupTime, '18:00', '问题：顾客以为改成了 19:30，实际仍是 18:00，且没有任何提示');
});

// ---------- G-1 门禁：money4 用例依赖墙钟 ----------
test('G-1 money4 “当天失败3次后不再试”在北京时间约 21:00 后运行必失败（依赖墙钟）', () => {
  const preload = path.join(__dirname, 'fake-clock.cjs');
  const { NODE_TEST_CONTEXT, ...base } = process.env; // 去掉父进程的 test runner 上下文，子进程按普通 TAP 输出
  const run = (at) =>
    spawnSync(process.execPath, ['-r', preload, '--test', path.join(ROOT, 'tools/test/money4.test.js')], {
      env: { ...base, FAKE_AT: at },
      encoding: 'utf8',
      timeout: 90e3,
    });
  const noon = run('2026-11-26T12:00:00+08:00');
  const night = run('2026-11-26T22:30:00+08:00');
  assert.match(noon.stdout, /# fail 0/, '中午运行全部通过');
  assert.match(night.stdout, /# fail 1/, '问题：晚上运行失败 1 条');
  assert.match(night.stdout, /当天失败 3 次后不再试/);
});
