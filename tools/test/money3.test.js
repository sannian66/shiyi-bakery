// fix/money3 回归：评审2（资金，docs/审计/评审2-资金.md）P2-1～P2-3、P3-1～P3-10。
// 复现脚本 docs/审计/repro/*.js 的场景都转成了这里的用例（修复前失败、修复后通过）。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const load = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './fulfillment' && parent && /lib\/orders\.js$/.test(parent.filename))
    return { providerReady: async () => ({ ready: true }) };
  return load.call(this, req, parent, ...rest);
};
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const { C, cnDayStart, cnDate } = common;
const orders = require(path.join(API_DIR, 'lib/orders.js'));
// fix/eng4：未付款取消返库在 lib/stock.js（orders 原样转出同一函数），资金模块直接调用它
const stock = require(path.join(API_DIR, 'lib/stock.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const changes = require(path.join(API_DIR, 'lib/changes.js'));
const admin = require(path.join(API_DIR, 'lib/admin.js'));
// 改单必须先预览取报价凭证（fix/orders3）：用例里按店员流程先预览再确认
const createChange = async (op, p) =>
  changes.createOrderChange(op, { ...p, quoteToken: (await changes.previewOrderChange(op, p)).quoteToken });
const pricing = require(path.join(API_DIR, 'lib/pricing.js'));

const wxPay = mock.cloudPay;
const original = { ...wxPay };
const store = () => mock.__store();
async function put(coll, id, data) {
  await C(coll).doc(id).set({ data });
}
const saved = { limit: shop.STAFF_REFUND_LIMIT, daily: shop.STAFF_DAILY_REFUND_LIMIT };
const realNow = Date.now;
async function setup() {
  Date.now = realNow;
  mock.__reset();
  common.resetSecretCache();
  Object.assign(wxPay, original);
  delete wxPay.downloadBill;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  shop.STAFF_REFUND_LIMIT = saved.limit;
  shop.STAFF_DAILY_REFUND_LIMIT = saved.daily;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', {
    rechargeOpen: true,
    topupTiers: [10000],
    memberLevels: [],
    latitude: 30,
    longitude: 120,
    deliveryTiers: [{ maxM: 5000, fee: 500 }],
    deliveryMaxM: 5000,
  });
}
test.beforeEach(setup);
test.afterEach(() => {
  Date.now = realNow;
});

const live = () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
};
async function createOrder(openid, p) {
  const q = await orders.checkoutQuote(openid, p);
  return orders.createOrder(openid, { ...p, quoteToken: q.quoteToken });
}
const create = (qty = 1) =>
  createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
  });
async function livePaid(qty = 1) {
  live();
  mock.__state.openid = 'alice';
  const o = await create(qty);
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  return store().orders[o._id];
}

// ---------- P3-5：满减分摊封顶（复现：docs/审计/repro/discount-negative-line.js） ----------
test('P3-5 满减接近全额时，每行分摊不超过行金额，行实付不为负，合计不变', () => {
  const lines = [
    { price: 5000, qty: 1 },
    { price: 4998, qty: 1 },
    { price: 2, qty: 1 },
  ];
  const b = orders.bill(
    lines.map((l, i) => ({ ...l, productId: 'p' + i, skuId: 's' })),
    { fullReduceTiers: [{ over: 10000, off: 9999 }] },
    { fulfillment: 'pickup' },
    null,
  );
  assert.ok(
    b.items.every((l) => l.netAmount >= 0 && l.discountAmount <= l.goodsAmount),
    JSON.stringify(b.items),
  );
  assert.equal(
    b.items.reduce((s, l) => s + l.discountAmount, 0),
    9999,
  );
  assert.equal(b.total, 1);
  for (let k = 0; k < 200; k++) {
    const ls = Array.from({ length: 1 + (k % 5) }, (_, i) => ({
      price: 1 + ((k * 37 + i * 101) % 3000),
      qty: 1 + ((k + i) % 3),
    }));
    const total = ls.reduce((s, l) => s + l.price * l.qty, 0);
    const d = (k * 7919) % (total + 1);
    const shares = pricing.splitDiscount(ls, d);
    assert.equal(
      shares.reduce((s, x) => s + x, 0),
      d,
    );
    shares.forEach((x, i) => assert.ok(x >= 0 && x <= ls[i].price * ls[i].qty));
  }
});

// ---------- P3-2：退款预留不占用晚到待退付款（复现：docs/审计/repro/refund-uses-late-payment.js） ----------
test('P3-2 订单 paymentIds 里有晚到待退付款时，普通退款只用当前付款，晚到付款随后照常自动全额退回', async () => {
  const o = await livePaid();
  const late = 'Plate0001';
  await put('payments', late, {
    paymentNo: late,
    amount: 1200,
    openid: 'alice',
    purpose: 'order',
    targetId: o._id,
    orderId: o._id,
    method: 'wechat',
    status: 'paid',
    environment: 'live',
    mock: false,
    paidAt: Date.now() + 1000,
    transactionId: 'TXlate',
    automaticRefundRequired: true,
    refundedAmount: 0,
    reservedRefundAmount: 0,
    createdAt: Date.now(),
  });
  const ord = store().orders[o._id];
  const { _id, ...rest } = ord;
  await put('orders', _id, { ...rest, paymentIds: [...ord.paymentIds, late] });
  const r = await finance.refundOrder('staff', {
    id: o._id,
    items: [{ lineId: ord.items[0].lineId, qty: 1 }],
    requestId: 'x',
  });
  assert.equal(r.status, 'success');
  assert.deepEqual(
    r.allocations.map((a) => a.paymentId),
    [o._id],
  );
  await finance.maintenance({ deadline: Date.now() + 50e3 });
  assert.equal(store().payments[late].refundedAmount, 1200, '晚到付款全额退回');
  assert.equal(store().payments[o._id].refundedAmount, 1200);
  const L = Object.values(store().refunds).find((x) => x.purpose === 'late');
  assert.equal(L && L.status, 'success');
});

// ---------- P3-3：单笔上限为 0 时当日累计仍生效 ----------
test('P3-3 STAFF_REFUND_LIMIT=0（单笔不限）时 STAFF_DAILY_REFUND_LIMIT 仍封顶店员当日累计；两者都为 0 才完全不限', async () => {
  shop.STAFF_REFUND_LIMIT = 0;
  shop.STAFF_DAILY_REFUND_LIMIT = 2000;
  const a = await livePaid(1);
  const r1 = await finance.refundOrder('staff', {
    id: a._id,
    items: [{ lineId: a.items[0].lineId, qty: 1 }],
    requestId: 'd1',
  });
  assert.equal(r1.status, 'success', '单笔 1200 不受单笔上限限制');
  const b = await livePaid(1);
  await assert.rejects(
    finance.refundOrder('staff', { id: b._id, items: [{ lineId: b.items[0].lineId, qty: 1 }], requestId: 'd2' }),
    (e) => e.code === 'NEED_OWNER',
  );
  assert.equal(store().orders[b._id].pendingRefundId || '', '', '被拦下的退款不留锁');
  const ok = await finance.refundOrder('boss', {
    id: b._id,
    items: [{ lineId: b.items[0].lineId, qty: 1 }],
    requestId: 'd3',
  });
  assert.equal(ok.status, 'success', '店主不受限');
  shop.STAFF_DAILY_REFUND_LIMIT = 0;
  const c = await livePaid(2);
  const r3 = await finance.refundOrder('staff', {
    id: c._id,
    items: [{ lineId: c.items[0].lineId, qty: 2 }],
    requestId: 'd4',
  });
  assert.equal(r3.status, 'success', '两项都为 0 时不限');
});

// ---------- P3-7：正式付款强制校验付款人 ----------
// 评审3 P2-4 调整：付款人缺失或只有 openid 对不上时改为「入账 + 待人工核实」（见 money4.test.js），明确的 sub_openid 不一致仍拒绝入账。
test('P3-7 微信查单的小程序付款人（sub_openid）与下单人不一致时不入账，落库 verifyError 并进首页告警；sub_openid 一致则正常入账', async () => {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  mock.__state.payerOf = () => ({ sub_openid: 'mallory', openid: 'alice' });
  await assert.rejects(finance.verifyPayment(o._id), /不一致/);
  assert.match(store().payments[o._id].verifyError, /付款人与下单人不一致/);
  const alerts = await finance.fundsAlerts();
  assert.equal(alerts.verifyErrors, 1);
  mock.__state.payerOf = () => ({ sub_openid: 'alice', openid: 'service-provider-openid' });
  assert.deepEqual(await finance.verifyPayment(o._id), { ok: true });
  assert.equal(store().orders[o._id].status, 'paid');
});

// ---------- P3-4：退款成功时核对微信实际退款金额 ----------
test('P3-4 微信查退款 SUCCESS 但 refund_fee 与分配金额不同：不落账、进入 failed（AMOUNT_MISMATCH）并告警，只能线下已退结案', async () => {
  const o = await livePaid();
  const realRefund = mock.cloudPay.refund;
  mock.cloudPay.refund = async (p) => {
    const r = await realRefund.call(mock.cloudPay, p);
    mock.__state.refundFees.set(p.outRefundNo, p.refundFee - 100); // 微信实际少退 1 元
    return r;
  };
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'm1',
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.lastError.code, 'AMOUNT_MISMATCH');
  assert.equal(store().payments[o._id].refundedAmount, 0, '金额不符不记成功');
  assert.equal(store().orders[o._id].pendingRefundId, r._id, '订单保持资金锁');
  assert.equal((await finance.fundsAlerts()).failedRefunds, 1);
  await assert.rejects(finance.resolveRefund('boss', { id: r._id, resolution: 'retry' }), /不一致/);
  await assert.rejects(finance.resolveRefund('boss', { id: r._id, resolution: 'cancel', note: '撤销试试' }), /不一致/);
  const done = await finance.resolveRefund('boss', {
    id: r._id,
    resolution: 'offline',
    note: '商户平台核对后补退 1 元',
  });
  assert.equal(done.status, 'success');
  assert.equal(done.resolution, 'offline');
  // 金额一致时记录微信成功时间与实际退款金额（供微信对账单核对）
  mock.cloudPay.refund = realRefund;
  const b = await livePaid();
  const ok = await finance.refundOrder('boss', {
    id: b._id,
    items: [{ lineId: b.items[0].lineId, qty: 1 }],
    requestId: 'm2',
  });
  assert.equal(ok.status, 'success');
  assert.equal(ok.allocations[0].wxRefundFee, 1200);
  assert.ok(ok.allocations[0].wxSuccessAt > 0);
});

// ---------- P3-1：取消与发起付款并发 ----------
test('P3-1 顾客取消时付款单在事务外读取后才被发起微信支付：拒绝取消；再次取消先关单再取消', async () => {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  assert.equal(orders.cancelUnpaid, stock.cancelUnpaid, 'orders 转出的就是 stock 的同一函数');
  const raw = stock.cancelUnpaid;
  stock.cancelUnpaid = async (...args) => {
    // 模拟同一顾客的 payRecord 在取消事务之前完成统一下单并写入 initiatedAt
    await C('payments')
      .doc(o._id)
      .update({ data: { method: 'wechat', initiatingAt: Date.now(), initiatedAt: Date.now() } });
    stock.cancelUnpaid = raw;
    return raw(...args);
  };
  try {
    await assert.rejects(orders.cancelOrder('alice', { id: o._id }), /付款处理中/);
  } finally {
    stock.cancelUnpaid = raw;
  }
  assert.equal(store().orders[o._id].status, 'unpaid', '没有在未关单时取消');
  assert.equal(mock.__state.closeCalls.length, 0);
  assert.deepEqual(await orders.cancelOrder('alice', { id: o._id }), { ok: true });
  assert.ok(mock.__state.closeCalls.includes(o._id), '第二次先向微信关单');
  assert.equal(store().orders[o._id].status, 'cancelled');
});

test('P3-1 撤销改单补款时补款单在事务外读取后才被发起微信支付：拒绝撤销，保留补款单与暂占库存', async () => {
  const o = await livePaid(1);
  const c = await createChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
    requestId: 'chg',
  });
  assert.equal(c.status, 'awaiting_payment');
  const raw = finance.closeWechatPayment;
  finance.closeWechatPayment = async (p) => {
    const r = await raw(p);
    await C('payments')
      .doc(c.paymentId)
      .update({ data: { method: 'wechat', initiatingAt: Date.now(), initiatedAt: Date.now() } });
    return r;
  };
  try {
    await assert.rejects(changes.cancelOrderChange('boss', { id: c._id }), /处理中/);
  } finally {
    finance.closeWechatPayment = raw;
  }
  assert.equal(store().order_changes[c._id].status, 'awaiting_payment');
  assert.equal(store().payments[c.paymentId].status, 'unpaid');
  await changes.cancelOrderChange('boss', { id: c._id });
  assert.ok(mock.__state.closeCalls.includes(c.paymentId));
  assert.equal(store().order_changes[c._id].status, 'cancelled');
});

// ---------- P3-6：退款租约续租、超时取消按最坏耗时预留 ----------
test('P3-6 一笔退款分到多笔付款且每次微信调用很慢：每笔分配前续租，处理中租约始终有效', async () => {
  const o = await livePaid(1);
  const c = await createChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
    requestId: 'chg2',
  });
  await changes.payChange('alice', { id: c._id });
  mock.__state.paidOrders.add(c.paymentId);
  await changes.confirmChange('alice', { id: c._id });
  const ord = store().orders[o._id];
  assert.equal(ord.paidAmount, 2400);
  const realRefund = mock.cloudPay.refund;
  const leaseOk = [];
  mock.cloudPay.refund = async (p) => {
    const r = Object.values(store().refunds).find((x) => x.purpose === 'order');
    leaseOk.push(r.processingUntil > Date.now());
    const base = Date.now();
    Date.now = () => base + 50e3; // 每次微信调用「花掉」50 秒
    return realRefund.call(mock.cloudPay, p);
  };
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: ord.items[0].lineId, qty: 2 }],
    requestId: 'slow',
  });
  assert.equal(r.allocations.length, 2);
  assert.equal(r.status, 'success');
  assert.deepEqual(leaseOk, [true, true], '第二笔提交时租约已续上');
});

test('P3-6 超时取消：会调用微信的单剩余时间不足两次微信调用就留给下一轮；不调用微信的单照常处理', async () => {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  await finance.payOrder('alice', { id: o._id }); // 已发起微信支付
  await C('orders')
    .doc(o._id)
    .update({ data: { expireAt: Date.now() - 1000 } });
  const r = await finance.expireUnpaidOrders({ deadline: Date.now() + 10e3 });
  assert.equal(r.cancelled, 0);
  assert.equal(mock.__state.queryCalls.length, 0, '没有在时间不足时开始查单');
  const r2 = await finance.expireUnpaidOrders({ deadline: Date.now() + 30e3 });
  assert.equal(r2.cancelled, 1);
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  const m = await create();
  await C('orders')
    .doc(m._id)
    .update({ data: { expireAt: Date.now() - 1000 } });
  assert.equal((await finance.expireUnpaidOrders({ deadline: Date.now() + 10e3 })).cancelled, 1);
});

// ---------- P3-10：满减与运费规则仅店主可改 ----------
test('P3-10 店员不能改满减/邮费/配送费规则（403），原值照传可以保存其他设置；店主可以改', async () => {
  await assert.rejects(
    admin.saveSettings({ settings: { fullReduceTiers: [{ over: 10000, off: 9999 }] } }, 'staff'),
    (e) => e.code === 403,
  );
  for (const patch of [
    { shippingFee: 1 },
    { freeShippingOver: 100 },
    { deliveryTiers: [{ maxM: 5000, fee: 1 }] },
    { deliveryFreeOver: 100 },
  ]) {
    await assert.rejects(
      admin.saveSettings({ settings: patch }, 'staff'),
      (e) => e.code === 403,
      JSON.stringify(patch),
    );
  }
  const cur = await common.getSettings();
  const s = await admin.saveSettings(
    {
      settings: {
        notice: '本周四店休',
        deliveryTiers: cur.deliveryTiers,
        fullReduceTiers: cur.fullReduceTiers,
        shippingFee: cur.shippingFee,
      },
    },
    'staff',
  );
  assert.equal(s.notice, '本周四店休');
  const o = await admin.saveSettings(
    { settings: { fullReduceTiers: [{ over: 10000, off: 1000 }], shippingFee: 800 } },
    'boss',
  );
  assert.deepEqual(
    o.fullReduceTiers.map((t) => [t.over, t.off]),
    [[10000, 1000]],
  );
  assert.equal(o.shippingFee, 800);
});

// ---------- P2-1：充值回调全部丢失（复现：docs/审计/repro/topup-notify-lost.js） ----------
test('P2-1 充值付款后回调全部丢失、顾客也没回来确认：定时维护查单入账，余额到账', async () => {
  live();
  mock.__state.openid = 'alice';
  const t = await finance.createTopup('alice', { amount: 10000, requestId: 'r1' });
  await finance.payTopup('alice', { id: t._id }, {});
  mock.__state.paidOrders.add(t._id);
  const base = Date.now();
  // 过期 30 分钟后、查单一直失败前：首页告警能看到这笔
  const realQuery = mock.cloudPay.queryOrder;
  mock.cloudPay.queryOrder = async () => ({ returnCode: 'FAIL', returnMsg: 'SYSTEMERROR' });
  Date.now = () => base + 50 * 60e3;
  await finance.maintenance({ deadline: Date.now() + 50e3 });
  const a = await finance.fundsAlerts();
  assert.equal(a.unsettledPayments, 1);
  assert.match(a.text, /超时未核对/);
  mock.cloudPay.queryOrder = realQuery;
  for (let h = 1; h <= 48; h += 6) {
    Date.now = () => base + h * 3600e3;
    await finance.maintenance({ deadline: Date.now() + 50e3 });
  }
  const pay = store().payments[t._id];
  assert.equal(pay.status, 'paid');
  assert.equal(store().topups[t._id].status, 'paid');
  assert.equal(store().users.alice.balance, 10000);
  assert.ok(mock.__state.queryCalls.includes(t._id), '维护查过这笔单');
  assert.equal((await finance.fundsAlerts()).unsettledPayments, 0);
});

test('P2-1 充值发起后没付款：过期后维护向微信关单，充值单标记 closed；没发起过的直接关闭', async () => {
  live();
  mock.__state.openid = 'alice';
  const t = await finance.createTopup('alice', { amount: 10000, requestId: 'r2' });
  await finance.payTopup('alice', { id: t._id }, {});
  const t2 = await finance.createTopup('alice', { amount: 10000, requestId: 'r3' });
  const base = Date.now();
  Date.now = () => base + 30 * 60e3;
  const r = await finance.maintenance({ deadline: Date.now() + 50e3 });
  assert.equal(r.sweptClosed, 2);
  assert.ok(mock.__state.closeCalls.includes(t._id));
  assert.ok(!mock.__state.closeCalls.includes(t2._id), '没发起微信支付的不用关单');
  assert.equal(store().topups[t._id].status, 'closed');
  assert.equal(store().payments[t._id].status, 'closed');
  assert.equal(store().topups[t2._id].status, 'closed');
  // 关单后微信不可能再收款；万一回调晚到也按充值晚到自动退回
  mock.__state.paidOrders.add(t._id);
  await C('payments')
    .doc(t._id)
    .update({ data: { status: 'unpaid' } }); // 模拟极端：关单前一瞬已付款、回调晚到
  await finance.verifyPayment(t._id);
  assert.equal(store().payments[t._id].automaticRefundRequired, false, '充值单已关闭，晚到付款自动退回');
  assert.equal(store().users.alice.balance || 0, 0);
});

// ---------- P2-3：「已收钱但卡住」进首页告警 ----------
test('P2-3 改单补款已付但生效一直失败：落库 commitError，超过 30 分钟进首页告警', async () => {
  const o = await livePaid(1);
  const c = await createChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
    requestId: 'stuck',
  });
  await C('orders')
    .doc(o._id)
    .update({ data: { version: 99 } }); // 让生效时版本校验失败
  await changes.payChange('alice', { id: c._id });
  mock.__state.paidOrders.add(c.paymentId);
  // 评审4 P3-3：钱已入账后生效失败不再抛给顾客，改为立即落 commitError 并退避（原断言 rejects /版本/ 即该问题的旧行为）
  await changes.confirmChange('alice', { id: c._id });
  assert.equal(store().order_changes[c._id].status, 'paid');
  assert.match(store().order_changes[c._id].commitError, /版本/);
  await changes.maintenance({ deadline: Date.now() + 30e3 });
  assert.match(store().order_changes[c._id].commitError, /版本/);
  assert.equal((await finance.fundsAlerts()).stuckChanges, 0, '刚付款不立刻告警');
  const base = Date.now();
  Date.now = () => base + 31 * 60e3;
  const a = await finance.fundsAlerts();
  assert.equal(a.stuckChanges, 1);
  assert.match(a.text, /改单补款已付但改单未生效/);
});

test('P2-3 余额已扣 10 分钟未落账、超时订单取消连续失败 3 次：都进首页告警', async () => {
  const t = Date.now();
  await put('payments', 'Pheld', {
    amount: 500,
    openid: 'alice',
    purpose: 'order',
    status: 'balance_reserved',
    method: 'balance',
    reservedAt: t - 11 * 60e3,
    createdAt: t - 20 * 60e3,
  });
  await put('payments', 'Pfresh', {
    amount: 500,
    openid: 'alice',
    purpose: 'order',
    status: 'balance_reserved',
    method: 'balance',
    reservedAt: t - 60e3,
    createdAt: t - 20 * 60e3,
  });
  await put('payments', 'Pold', {
    amount: 500,
    openid: 'alice',
    purpose: 'order',
    status: 'balance_reserved',
    method: 'balance',
    createdAt: t - 20 * 60e3,
  });
  await put('orders', 'Ostuck', {
    openid: 'alice',
    status: 'unpaid',
    expireAt: t - 3600e3,
    expireCheckFails: 3,
    items: [],
  });
  await put('orders', 'Oonce', {
    openid: 'alice',
    status: 'unpaid',
    expireAt: t - 3600e3,
    expireCheckFails: 1,
    items: [],
  });
  const a = await finance.fundsAlerts();
  assert.equal(a.balanceHeld, 2, '旧记录没有 reservedAt 时按 createdAt');
  assert.equal(a.expireStuck, 1);
  assert.match(a.text, /余额已扣但订单未落账/);
  assert.match(a.text, /多次取消失败/);
});

// ---------- P3-8：对账补跑、余额对账截断、订单累计核对 ----------
test('P3-8 定时器停了几天：维护从上次完成的下一天补跑到昨天，每天的异常都保留在告警里', async () => {
  const DAY = 86400e3;
  const y = cnDayStart() - DAY;
  await put('counters', 'funds-reconcile', {
    day: cnDate(y - 3 * DAY),
    from: y - 3 * DAY,
    lastDoneFrom: y - 3 * DAY,
    anomalyCount: 0,
    recent: {},
  });
  await put('ledger', 'orphan-a', { createdAt: y - 2 * DAY + 3600e3, cashDelta: 300, paymentId: 'nope', mock: false });
  await put('ledger', 'orphan-b', { createdAt: y - DAY + 3600e3, cashDelta: 200, paymentId: 'nope2', mock: false });
  await finance.maintenance({ deadline: Date.now() + 50e3 });
  const f = store().counters['funds-reconcile'];
  assert.equal(f.day, cnDate(y));
  assert.equal(f.lastDoneFrom, y);
  assert.deepEqual(f.recent, { [cnDate(y - 2 * DAY)]: 1, [cnDate(y - DAY)]: 1 });
  const a = await finance.fundsAlerts();
  assert.equal(a.reconcileAnomalies, 2, '补跑的前几天异常不被最后一天的 0 覆盖');
  assert.match(a.reconcileDay, /至/);
  const again = await finance.maintenance({ deadline: Date.now() + 50e3 });
  assert.equal(again.funds, undefined, '已补齐不再重复');
});

test('P3-8 逐笔核对订单累计：paidAmount / refundAmount 与付款、退款记录合计不符时报出', async () => {
  const o = await livePaid(2);
  await finance.refundOrder('boss', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }], requestId: 'p38' });
  const day = cnDayStart();
  const clean = await finance.fundsReconcile('boss', { day });
  assert.equal(clean.anomalyCount, 0, JSON.stringify(clean.anomalies));
  assert.equal(clean.checked.orders, 1);
  await C('orders')
    .doc(o._id)
    .update({ data: { paidAmount: 9999, refundAmount: 1 } });
  const bad = await finance.fundsReconcile('boss', { day });
  const kinds = bad.anomalies.map((x) => x.kind);
  assert.ok(kinds.includes('order_paid_mismatch') && kinds.includes('order_refund_mismatch'), kinds.join());
});

test('P3-8 余额对账一批流水超过读取上限（截断）时逐人汇总，不报误判差异；单人仍截断则标为未能核对', async () => {
  const store_ = store();
  store_.ledger = store_.ledger || {};
  for (const [who, n] of [
    ['bob', 2600],
    ['carol', 2600],
  ]) {
    await put('users', who, { role: 'customer', balance: n, walletLots: [{ topupId: '', available: n, mock: true }] });
    for (let i = 0; i < n; i++)
      store_.ledger[who + i] = { _id: who + i, openid: who, createdAt: i + 1, walletDelta: 1 };
  }
  const r = await finance.walletReconcile('boss', {});
  assert.equal(r.done, true);
  assert.equal(r.differences.length, 0, JSON.stringify(r.differences));
  for (let i = 2600; i < 5100; i++)
    store_.ledger['bob' + i] = { _id: 'bob' + i, openid: 'bob', createdAt: i + 1, walletDelta: 1 };
  await C('users')
    .doc('bob')
    .update({ data: { balance: 5100 } });
  delete store_.counters['wallet-reconcile'];
  const r2 = await finance.walletReconcile('boss', {});
  assert.deepEqual(
    r2.differences.map((d) => [d.openid, !!d.unchecked]),
    [['bob', true]],
  );
});

// ---------- P3-9：正式环境误进模拟白名单 ----------
test('P3-9 环境 ID 不像测试环境却在 MOCK_ENVS：模拟付款被拒并进首页告警；店主在 settings/secret 确认 mockPayEnv 后才可模拟', async () => {
  const env = 'shiyi-1g2h3j';
  shop.MOCK_ENVS.push(env);
  mock.__state.env = env;
  mock.__state.openid = 'alice';
  try {
    const o = await create();
    await assert.rejects(finance.payOrder('alice', { id: o._id }), /模拟收款未确认/);
    assert.equal(store().orders[o._id].status, 'unpaid');
    const a = await finance.fundsAlerts();
    assert.equal(a.mockSuspicious, true);
    assert.match(a.text, /模拟收款/);
    const sec = (store().settings && store().settings.secret) || {};
    await put('settings', 'secret', { ...sec, _id: undefined, mockPayEnv: env });
    common.resetSecretCache();
    assert.deepEqual(await finance.payOrder('alice', { id: o._id }), { mock: true, paid: true });
  } finally {
    shop.MOCK_ENVS.splice(shop.MOCK_ENVS.indexOf(env), 1);
  }
  mock.__state.env = 'test-env';
  assert.equal((await finance.fundsAlerts()).mockSuspicious, false, '测试环境名不告警');
});

// ---------- P2-2：与微信对账单逐笔核对（下载接口在测试里 mock） ----------
const wxbill = require(path.join(API_DIR, 'lib/wxbill.js'));
const yuanOf = (fen) => '`' + (fen / 100).toFixed(2);
const TRADE_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,' +
  '应结订单金额,代金券金额,商品名称,商户数据包,手续费,费率,订单金额,费率备注';
const REFUND_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,' +
  '应结订单金额,代金券金额,退款申请时间,退款成功时间,微信退款单号,商户退款单号,退款金额,充值券退款金额,退款类型,退款状态,商品名称,商户数据包,手续费,费率,订单金额,申请退款金额,费率备注';
function tradeBill(rows) {
  const body = rows.map((r) =>
    [
      '`2026-11-26 10:00:00',
      '`wxapp',
      '`1',
      '`merchant',
      '`',
      '`TX' + r.no,
      '`' + r.no,
      '`openid',
      '`JSAPI',
      '`SUCCESS',
      '`CFT',
      '`CNY',
      yuanOf(r.amount),
      '`0.00',
      '`十一的面包',
      '`',
      yuanOf(Math.round(r.amount * 0.006)),
      '`0.60%',
      yuanOf(r.amount),
      '`',
    ].join(','),
  );
  return (
    '\uFEFF' +
    TRADE_HEAD +
    '\r\n' +
    body.join('\r\n') +
    '\r\n总交易单数,应结订单总金额,退款总金额,充值券退款总金额,手续费总金额,订单总金额,申请退款总金额\r\n`' +
    rows.length +
    ',`0,`0,`0,`0,`0,`0\r\n'
  );
}
function refundBill(rows) {
  const body = rows.map((r) =>
    [
      '`2026-11-26 10:00:00',
      '`wxapp',
      '`1',
      '`merchant',
      '`',
      '`TX' + r.payNo,
      '`' + r.payNo,
      '`openid',
      '`JSAPI',
      '`REFUND',
      '`CFT',
      '`CNY',
      '`0.00',
      '`0.00',
      '`2026-11-26 11:00:00',
      '`2026-11-26 11:00:05',
      '`WR' + r.no,
      '`' + r.no,
      yuanOf(r.amount),
      '`0.00',
      '`ORIGINAL',
      '`SUCCESS',
      '`十一的面包',
      '`',
      '`0.00',
      '`0.60%',
      '`0.00',
      yuanOf(r.amount),
      '`',
    ].join(','),
  );
  return REFUND_HEAD + '\n' + body.join('\n') + '\n';
}
function installBill(bills) {
  const calls = [];
  mock.cloudPay.downloadBill = async (p) => {
    calls.push(p);
    const b = typeof bills === 'function' ? bills(p) : bills;
    if (b instanceof Error) throw b;
    if (b && b.raw) return b.raw;
    return {
      returnCode: 'SUCCESS',
      data: p.billType === 'SUCCESS' ? tradeBill(b.trade || []) : refundBill(b.refund || []),
    };
  };
  return calls;
}

test('P2-2 对账单解析：BOM、反引号、元转分、汇总行；没有账单视为空', async () => {
  assert.equal(wxbill.toFen('`12.34'), 1234);
  assert.equal(wxbill.toFen('0.1'), 10);
  assert.equal(wxbill.toFen('`-1.00'), -100);
  assert.equal(wxbill.toFen('x'), null);
  const b = wxbill.parseBill(tradeBill([{ no: 'P1', amount: 1200 }]));
  assert.equal(b.rows.length, 1);
  assert.equal(b.rows[0]['商户订单号'], 'P1');
  assert.equal(wxbill.toFen(b.rows[0]['订单金额']), 1200);
  assert.equal(b.summary['总交易单数'], '1');
  live();
  installBill(() => ({ raw: { returnCode: 'FAIL', returnMsg: 'No Bill Exist' } }));
  const r = await finance.wechatBillReconcile('boss', { day: Date.now() });
  assert.equal(r.status, 'done');
  assert.equal(r.anomalyCount, 0);
});

test('P2-2 微信对账单与本地逐笔一致：无差异；店员不能调用', async () => {
  const o = await livePaid(2);
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'b1',
  });
  const calls = installBill({
    trade: [{ no: o._id, amount: 2400 }],
    refund: [{ no: r.allocations[0].refundNo, payNo: o._id, amount: 1200 }],
  });
  const out = await finance.wechatBillReconcile('boss', { day: Date.now() });
  assert.equal(out.status, 'done');
  assert.equal(out.anomalyCount, 0, JSON.stringify(out.anomalies));
  assert.deepEqual(
    calls.map((c) => c.billType),
    ['SUCCESS', 'REFUND'],
  );
  assert.equal(calls[0].billDate, cnDate());
  assert.equal(out.totals.wxPaid, 2400);
  assert.equal(out.totals.localRefund, 1200);
  await assert.rejects(finance.wechatBillReconcile('staff', {}), /店主/);
});

test('P2-2 逐笔差异：微信有本地没入账（回调丢失）、本地没有的单、金额不符、未知退款号、退款金额不符、本地有微信两天都没有', async () => {
  const o = await livePaid(1);
  const t = await finance.createTopup('alice', { amount: 10000, requestId: 'lost' });
  await finance.payTopup('alice', { id: t._id }, {}); // 微信已收款，本地回调丢失仍 unpaid
  const ghost = await livePaid(1); // 本地已收，但不在微信账单里
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'b2',
  });
  installBill({
    trade: [
      { no: o._id, amount: 1300 },
      { no: t._id, amount: 10000 },
      { no: 'Pstranger', amount: 500 },
    ],
    refund: [
      { no: r.allocations[0].refundNo, payNo: o._id, amount: 1100 },
      { no: 'Runknown', payNo: o._id, amount: 100 },
    ],
  });
  const out = await finance.wechatBillReconcile('boss', { day: Date.now() });
  const kinds = out.anomalies.map((a) => a.kind).sort();
  assert.deepEqual(
    kinds,
    [
      'wx_paid_local_unpaid',
      'wx_payment_amount_mismatch',
      'wx_payment_missing_local',
      'wx_refund_amount_mismatch',
      'wx_refund_missing_local',
    ].sort(),
  );
  assert.ok(
    out.carry.some((c) => c.no === ghost._id),
    '本地有、当天账单没有：先留到次日账单复查',
  );
  const a = await finance.fundsAlerts();
  assert.equal(a.wechatBillAnomalies, 5);
  assert.match(a.text, /微信对账单核对 5 项差异/);
  // 次日账单里仍然没有 → 报出
  installBill({ trade: [], refund: [] });
  const base = Date.now();
  Date.now = () => base + 86400e3;
  const next = await finance.wechatBillReconcile('boss', { day: Date.now() });
  assert.deepEqual(
    next.anomalies.map((x) => [x.kind, x.ref]),
    [['local_payment_missing_in_wx', ghost._id]],
  );
});

test('P2-2 下载不可用时降级：记录原因、退避重试、首页告警；维护每天 10 点后自动核对昨天、补跑', async () => {
  live();
  const noon = cnDayStart() + 12 * 3600e3;
  Date.now = () => noon;
  // 1）云支付没有下载接口
  const m1 = await finance.maintenance({ deadline: Date.now() + 50e3 });
  assert.equal(m1.wechatBill.status, 'unavailable');
  let a = await finance.fundsAlerts();
  // 评审3 P2-4：接口不存在属于环境能力缺失，降级为首页提示（notices），不再作为待处理告警一直挂着
  assert.ok(!/对账单/.test(a.text), a.text);
  assert.equal(a.wechatBillUnsupported, true);
  assert.match(a.notices.join(''), /商户平台下载对账单/);
  assert.equal((await finance.maintenance({ deadline: Date.now() + 50e3 })).wechatBill, undefined, '退避期内不重试');
  // 2）接口报错
  Date.now = () => noon + 3600e3;
  installBill(new Error('微信支付downloadBill超时'));
  const m2 = await finance.maintenance({ deadline: Date.now() + 50e3 });
  assert.equal(m2.wechatBill.status, 'error');
  // 3）恢复后核对昨天，告警消失；当天不再重复
  Date.now = () => noon + 6 * 3600e3;
  installBill({ trade: [], refund: [] });
  const m3 = await finance.maintenance({ deadline: Date.now() + 50e3 });
  assert.deepEqual(m3.wechatBill, { day: cnDate(cnDayStart() - 86400e3), status: 'done', anomalies: 0 });
  a = await finance.fundsAlerts();
  assert.ok(!/对账单/.test(a.text), a.text);
  assert.equal((await finance.maintenance({ deadline: Date.now() + 50e3 })).wechatBill, undefined);
  // 4）模拟收款环境不核对
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  assert.equal((await finance.wechatBillReconcile('boss', {})).status, 'skipped');
});
