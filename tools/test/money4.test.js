// fix/money4 回归：评审3（资金，docs/审计/评审3-资金.md）P2-1～P2-4、P3-1/P3-2/P3-3/P3-5。
// 评审复现脚本 midnight.test.js（跨零点误报）已改写为下面 P2-1 的正式用例。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { mock, stubProviderReady } = require('./helpers');
stubProviderReady(); // orders 下单只用到 fulfillment.providerReady：用例里一律视为已配置
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const { C, cnDayStart, cnDate } = common;
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const wxbill = require(path.join(API_DIR, 'lib/wxbill.js'));
const api = require(API_DIR);

const wxPay = mock.cloudPay;
const original = { ...wxPay };
const store = () => mock.__store();
async function put(coll, id, data) {
  await C(coll).doc(id).set({ data });
}
const realNow = Date.now;
const DAY = 86400e3;
async function setup() {
  Date.now = realNow;
  mock.__reset();
  common.resetSecretCache();
  Object.assign(wxPay, original);
  delete wxPay.downloadBill;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  process.env.INTERNAL_KEY = 'test-internal-key-0123456789abcdefXYZ';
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
  delete process.env.INTERNAL_KEY;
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
// 微信 V2 交易对账单（字段以 ` 开头）
const yuanOf = (f) => '`' + (f / 100).toFixed(2);
const HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,应结订单金额,代金券金额,商品名称,商户数据包,手续费,费率,订单金额,费率备注';
const bill = (rows) =>
  HEAD +
  '\n' +
  rows
    .map((r) =>
      [
        '`x',
        '`a',
        '`1',
        '`m',
        '`',
        '`TX' + r.no,
        '`' + r.no,
        '`o',
        '`JSAPI',
        '`SUCCESS',
        '`CFT',
        '`CNY',
        yuanOf(r.amount),
        '`0.00',
        '`b',
        '`',
        '`0.00',
        '`0.60%',
        yuanOf(r.amount),
        '`',
      ].join(','),
    )
    .join('\n') +
  '\n';
const wxTimeOf = (ts) => new Date(ts + 8 * 3600e3).toISOString().replace(/\D/g, '').slice(0, 14);

// ---------- P2-1：微信付款时间落库，对账单按微信时间归日 ----------
async function midnightPayment({ queryHasTimeEnd }) {
  live();
  mock.__state.openid = 'alice';
  const dayX = cnDayStart() - 3 * DAY;
  Date.now = () => dayX + DAY - 5 * 60e3; // X 日 23:55 下单并发起微信支付
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  const wxPaidAt = dayX + DAY - 10e3; // 顾客 X 日 23:59:50 付款成功（微信 time_end）
  mock.__state.paidOrders.add(o._id);
  if (queryHasTimeEnd) mock.__state.paidTimes.set(o._id, wxTimeOf(wxPaidAt));
  Date.now = () => dayX + DAY + 5 * 60e3; // 次日 00:05 才核实入账
  return { o, dayX, wxPaidAt };
}
async function reconcileThreeDays(o, dayX) {
  wxPay.downloadBill = async (q) => ({
    returnCode: 'SUCCESS',
    data: q.billType === 'SUCCESS' && q.billDate === cnDate(dayX) ? bill([{ no: o._id, amount: 1200 }]) : HEAD + '\n',
  });
  Date.now = () => dayX + 4 * DAY;
  const out = [];
  for (let d = 0; d < 3; d++)
    out.push(await wxbill.wechatBillReconcile({ day: dayX + d * DAY + 3600e3, scheduled: true }));
  return out;
}
test('P2-1 跨零点付款、回调丢失、次日查单入账：wxPaidAt 落库为微信 time_end，X/X+1/X+2 三天对账单都没有差异', async () => {
  const { o, dayX, wxPaidAt } = await midnightPayment({ queryHasTimeEnd: true });
  await finance.verifyPayment(o._id);
  const p = store().payments[o._id];
  assert.equal(p.status, 'paid');
  assert.equal(p.wxPaidAt, wxPaidAt, '微信付款时间落库');
  assert.ok(p.paidAt > dayX + DAY, '本地入账时间在次日');
  const [x, x1, x2] = await reconcileThreeDays(o, dayX);
  assert.deepEqual(
    [x.anomalyCount, x1.anomalyCount, x2.anomalyCount],
    [0, 0, 0],
    JSON.stringify([x.anomalies, x1.anomalies, x2.anomalies]),
  );
  assert.equal(x.totals.localPaid, 1200, '按微信时间归到 X 日');
  assert.equal(x1.totals.localPaid, 0);
  assert.deepEqual(x1.carry, []);
});

test('P2-1 查单不带 time_end 时，回调转发的 time_end 写入 wxPaidAt（api 内部入口与 payNotify 都转发）', async () => {
  const { o, dayX, wxPaidAt } = await midnightPayment({ queryHasTimeEnd: false });
  // payNotify 把微信回调里的 time_end 一并转给 api
  const payNotify = require('../../cloudfunctions/payNotify');
  mock.__state.openid = '';
  mock.__state.source = 'wx_paycallback'; // 评审5 P3-2：只有真实支付回调链的 time_end 才会被采用
  mock.__state.functionHandler = (p) => api.main(p.data, {}).then((result) => ({ result }));
  const r = await payNotify.main({ outTradeNo: o._id, time_end: wxTimeOf(wxPaidAt) });
  assert.equal(r.errcode, 0);
  assert.equal(mock.__state.functionCalls[0].data.timeEnd, wxTimeOf(wxPaidAt));
  assert.equal(store().payments[o._id].wxPaidAt, wxPaidAt);
  const [x, x1, x2] = await reconcileThreeDays(o, dayX);
  assert.deepEqual([x.anomalyCount, x1.anomalyCount, x2.anomalyCount], [0, 0, 0]);
});

test('P2-1 已入账但缺微信时间的付款，后到的回调补写 wxPaidAt；已有的不覆盖', async () => {
  const { o, wxPaidAt } = await midnightPayment({ queryHasTimeEnd: false });
  await finance.verifyPayment(o._id);
  assert.equal(store().payments[o._id].wxPaidAt, undefined, '查单和回调都没有时间就不写');
  await finance.verifyPayment(o._id, { timeEnd: wxTimeOf(wxPaidAt) });
  assert.equal(store().payments[o._id].wxPaidAt, wxPaidAt);
  await finance.verifyPayment(o._id, { timeEnd: wxTimeOf(wxPaidAt + 3600e3) });
  assert.equal(store().payments[o._id].wxPaidAt, wxPaidAt, '不覆盖');
});

test('P2-1 对照：没有微信时间时仍按本地时间归日（跨零点只在 X+2 报一次，等同修复前行为）', async () => {
  const { o, dayX } = await midnightPayment({ queryHasTimeEnd: false });
  await finance.verifyPayment(o._id);
  const [x, x1, x2] = await reconcileThreeDays(o, dayX);
  assert.deepEqual([x.anomalyCount, x1.anomalyCount, x2.anomalyCount], [0, 0, 1]);
  assert.equal(x2.anomalies[0].kind, 'local_payment_missing_in_wx');
});

// ---------- P2-3：店主结案卡住的付款 ----------
const ledgerOf = (paymentId) =>
  Object.entries(store().ledger || {})
    .filter(([, l]) => l.paymentId === paymentId)
    .map(([id, l]) => ({ id, ...l }));
const cashOf = (paymentId) => ledgerOf(paymentId).reduce((s, l) => s + (l.cashDelta || 0), 0);
const stock = () => store().products.p.skus[0].stock;
const issues = () => require(path.join(API_DIR, 'lib/payment-issues.js'));
async function mismatchedPayment(payer = { sub_openid: 'mallory' }) {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  mock.__state.payerOf = () => payer;
  await assert.rejects(finance.verifyPayment(o._id), /不一致/);
  return o;
}
const callAs = (openid, action, p = {}) => {
  mock.__state.openid = openid;
  return api.main({ action, ...p }, {});
};

test('P2-3 付款人不一致：列表可见；店员不能结案；店主「确认入账」必须填说明，确认后订单入账、写结案流水、告警消失', async () => {
  const o = await mismatchedPayment();
  assert.equal(stock(), 29);
  const list = await callAs('boss', 'paymentIssues');
  assert.equal(list.ok, true);
  assert.deepEqual(
    list.data.issues.map((x) => [x.id, x.kind]),
    [[o._id, 'verify']],
  );
  assert.equal(
    (await callAs('staff', 'resolvePaymentIssue', { id: o._id, resolution: 'confirm', note: '核对过' })).code,
    403,
  );
  const noNote = await callAs('boss', 'resolvePaymentIssue', { id: o._id, resolution: 'confirm' });
  assert.match(noNote.msg, /说明/);
  const r = await callAs('boss', 'resolvePaymentIssue', {
    id: o._id,
    resolution: 'confirm',
    note: '顾客家人代付，已电话核实',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.result, 'confirmed');
  assert.equal(store().orders[o._id].status, 'paid');
  assert.equal(store().payments[o._id].resolution, 'confirm');
  assert.equal(store().payments[o._id].resolvedBy, 'boss');
  assert.equal(cashOf(o._id), 1200, '入账现金流一次');
  assert.ok(
    ledgerOf(o._id).some(
      (l) => l.type === 'payment_resolution' && /家人代付/.test(l.internalNote) && l.operator === 'boss',
    ),
  );
  assert.equal((await finance.fundsAlerts()).verifyErrors, 0);
  assert.deepEqual((await issues().paymentIssues('boss')).issues, []);
  const again = await issues().resolvePaymentIssue('boss', { id: o._id, resolution: 'confirm', note: '再点一次' });
  assert.equal(again.result, 'already', '幂等');
  assert.equal(cashOf(o._id), 1200);
});

test('P2-3 付款人不一致：「原路退回」取消订单返库，按晚到付款原路退给付款人，逐笔核对无差异', async () => {
  const o = await mismatchedPayment();
  const done = await issues().resolvePaymentIssue('boss', { id: o._id, resolution: 'refund' });
  assert.equal(done.result, 'refunding');
  assert.equal(store().orders[o._id].status, 'cancelled');
  assert.equal(stock(), 30, '返库');
  const p = store().payments[o._id];
  assert.equal(p.status, 'paid');
  assert.equal(p.refundedAmount, 1200);
  assert.equal(p.automaticRefundRequired, false);
  assert.ok(
    mock.__state.payCalls.some((c) => c.refund && c.refund.outTradeNo === o._id),
    '向微信原路退款',
  );
  assert.equal(cashOf(o._id), 0, '收 1200、退 1200');
  const recon = await finance.fundsReconcile('boss', { day: Date.now() });
  assert.equal(recon.anomalyCount, 0, JSON.stringify(recon.anomalies));
});

async function refundedInPlatform() {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  // 店主已在商户平台手工退款：查单 REFUND（未付款状态），关单返回 ORDERPAID，超时取消反复失败
  mock.__state.payHooks.queryOrder = (q) => ({
    returnCode: 'SUCCESS',
    result_code: 'SUCCESS',
    trade_state: 'REFUND',
    out_trade_no: q.outTradeNo,
    total_fee: 1200,
    transaction_id: 'TX' + q.outTradeNo,
  });
  mock.__state.payHooks.closeOrder = () => ({ returnCode: 'SUCCESS', result_code: 'FAIL', err_code: 'ORDERPAID' });
  const base = Date.now();
  for (let k = 0; k < 3; k++) {
    Date.now = () => base + 20 * 60e3 + k * 6 * 60e3;
    const r = await finance.expireUnpaidOrders({});
    assert.equal(r.deferred, 1);
  }
  return o;
}
test('P2-3 商户平台已手工退款导致超时取消一直失败：只能「线下已处理」，补记收款与线下退款、取消返库，不再向微信退款', async () => {
  const o = await refundedInPlatform();
  assert.equal(store().orders[o._id].expireCheckFails, 3);
  assert.equal((await finance.fundsAlerts()).expireStuck, 1);
  const list = await issues().paymentIssues('boss');
  assert.deepEqual(
    list.issues.map((x) => [x.orderId, x.kind]),
    [[o._id, 'expire']],
  );
  await assert.rejects(issues().resolvePaymentIssue('boss', { id: o._id, resolution: 'refund' }), /线下已处理/);
  await assert.rejects(
    issues().resolvePaymentIssue('boss', { id: o._id, resolution: 'confirm', note: '想入账' }),
    /线下已处理/,
  );
  const done = await issues().resolvePaymentIssue('boss', {
    id: o._id,
    resolution: 'offline',
    note: '11/26 商户平台已全额退款',
  });
  assert.equal(done.result, 'offline');
  assert.equal(store().orders[o._id].status, 'cancelled');
  assert.equal(stock(), 30);
  assert.ok(!mock.__state.payCalls.some((c) => c.refund), '没有向微信再退款');
  const L = Object.values(store().refunds).find((r) => r.purpose === 'late');
  assert.equal(L.status, 'success');
  assert.equal(L.resolution, 'offline');
  assert.equal(L.allocations[0].status, 'offline');
  assert.equal(cashOf(o._id), 0);
  assert.ok(ledgerOf(o._id).some((l) => l.offline && l.operator === 'boss'));
  const alerts = await finance.fundsAlerts();
  assert.equal(alerts.expireStuck, 0);
  assert.equal(alerts.stuckRefunds + alerts.attentionRefunds + alerts.lateRefunds, 0);
  const recon = await finance.fundsReconcile('boss', { day: Date.now() });
  assert.equal(recon.anomalyCount, 0, JSON.stringify(recon.anomalies));
  // 维护任务不会再动这笔
  await finance.maintenance({ deadline: Date.now() + 50e3 });
  assert.ok(!mock.__state.payCalls.some((c) => c.refund));
});

test('P2-3 微信未收款但关单一直失败：「线下已处理」关单后取消返库；微信收款金额不符只能线下处理', async () => {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  await assert.rejects(issues().resolvePaymentIssue('boss', { id: o._id, resolution: 'refund' }), /没有付款/);
  const r = await issues().resolvePaymentIssue('boss', { id: o._id, resolution: 'offline', note: '顾客放弃付款' });
  assert.equal(r.result, 'closed');
  assert.equal(store().orders[o._id].status, 'cancelled');
  assert.ok(mock.__state.closeCalls.includes(o._id));
  assert.equal(stock(), 30);
  // 金额不符
  const b = await create();
  await finance.payOrder('alice', { id: b._id });
  mock.__state.paidOrders.add(b._id);
  mock.__state.paidAmounts.set(b._id, 1100);
  await assert.rejects(finance.verifyPayment(b._id), /不一致/);
  await assert.rejects(
    issues().resolvePaymentIssue('boss', { id: b._id, resolution: 'confirm', note: '确认' }),
    /线下已处理/,
  );
  await assert.rejects(issues().resolvePaymentIssue('boss', { id: b._id, resolution: 'refund' }), /线下已处理/);
  const off = await issues().resolvePaymentIssue('boss', {
    id: b._id,
    resolution: 'offline',
    note: '商户平台核对后退回 11 元',
  });
  assert.equal(off.result, 'offline');
  assert.equal(store().orders[b._id].status, 'cancelled');
  await assert.rejects(
    issues().resolvePaymentIssue('boss', { id: 'nope', resolution: 'offline', note: '不存在' }),
    /不存在/,
  );
  await assert.rejects(issues().resolvePaymentIssue('boss', { id: b._id, resolution: 'bogus' }), /请选择/);
});

test('P2-3 查单现在一致（之前字段缺失）：结案直接按正常入账；模拟付款不能在这里结案', async () => {
  const o = await mismatchedPayment();
  mock.__state.payerOf = () => ({ sub_openid: 'alice' });
  const r = await issues().resolvePaymentIssue('boss', { id: o._id, resolution: 'refund' });
  assert.equal(r.result, 'verified');
  assert.equal(store().orders[o._id].status, 'paid');
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  mock.__state.openid = 'alice';
  const m = await create();
  await assert.rejects(
    issues().resolvePaymentIssue('boss', { id: m._id, resolution: 'offline', note: '测试单' }),
    /正式微信付款/,
  );
});

test('P2-3 充值付款人不一致：「原路退回」关闭充值单、不加余额，原路退回', async () => {
  live();
  mock.__state.openid = 'alice';
  const t = await finance.createTopup('alice', { amount: 10000, requestId: 't1' });
  await finance.payTopup('alice', { id: t.id });
  mock.__state.paidOrders.add(t.paymentId);
  mock.__state.payerOf = () => ({ sub_openid: 'mallory' });
  await assert.rejects(finance.verifyPayment(t.paymentId), /不一致/);
  const r = await issues().resolvePaymentIssue('boss', { id: t.paymentId, resolution: 'refund' });
  assert.equal(r.result, 'refunding');
  assert.equal(store().topups[t.id].status, 'closed');
  assert.equal(store().users.alice.balance || 0, 0);
  assert.equal(store().payments[t.paymentId].refundedAmount, 10000);
  assert.equal(cashOf(t.paymentId), 0);
});

// ---------- P2-4：真实云支付字段形态未验证时的稳健处理 ----------
const pay = require(path.join(API_DIR, 'lib/pay.js'));
async function paidWithPayer(payer) {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  mock.__state.payerOf = () => payer;
  await finance.verifyPayment(o._id);
  return o;
}
test('P2-4 查单缺少付款人：金额单号一致即入账（不会全部拒单），进入待人工核实队列并告警；店主确认后出队', async () => {
  const list = [];
  for (let k = 0; k < 3; k++) list.push(await paidWithPayer({}));
  for (const o of list) {
    assert.equal(store().orders[o._id].status, 'paid', '正式订单照常接单');
    assert.equal(store().payments[o._id].reviewRequired, true);
    assert.match(store().payments[o._id].reviewReason, /缺少付款人/);
  }
  const a = await finance.fundsAlerts();
  assert.equal(a.payerReview, 3);
  assert.match(a.text, /付款人待核实/);
  assert.equal(a.verifyErrors, 0);
  assert.ok(
    Object.values(store().errors || {}).some((e) => e.scope === 'payment-review'),
    '写入失败记录供排查',
  );
  const issues2 = await issues().paymentIssues('boss');
  assert.deepEqual(
    issues2.issues.map((x) => x.kind),
    ['review', 'review', 'review'],
  );
  await assert.rejects(issues().resolvePaymentIssue('boss', { id: list[0]._id, resolution: 'refund' }), /确认入账/);
  const r = await issues().resolvePaymentIssue('boss', {
    id: list[0]._id,
    resolution: 'confirm',
    note: '商户平台看到是本人付款',
  });
  assert.equal(r.result, 'reviewed');
  assert.equal(store().payments[list[0]._id].reviewRequired, false);
  assert.equal(cashOf(list[0]._id), 1200, '只入账一次');
  assert.equal((await finance.fundsAlerts()).payerReview, 2);
});

test('P2-4 付款人字段多种形态：sub_openid / payer 对象 / 普通 openid 一致都直接入账；只有 openid 对不上（可能是服务商 openid）入账待核实；sub_openid 不一致拒绝', async () => {
  for (const payer of [
    { sub_openid: 'alice', openid: 'sp' },
    { subOpenid: 'alice' },
    { payer: { sub_openid: 'alice' } },
    { payer: { openid: 'alice' } },
    { openid: 'alice' },
  ]) {
    const o = await paidWithPayer(payer);
    assert.equal(store().orders[o._id].status, 'paid', JSON.stringify(payer));
    assert.ok(!store().payments[o._id].reviewRequired, JSON.stringify(payer));
  }
  const sp = await paidWithPayer({ openid: 'service-provider-openid' });
  assert.equal(store().orders[sp._id].status, 'paid');
  assert.match(store().payments[sp._id].reviewReason, /服务商/);
  live();
  mock.__state.openid = 'alice';
  const bad = await create();
  await finance.payOrder('alice', { id: bad._id });
  mock.__state.paidOrders.add(bad._id);
  mock.__state.payerOf = () => ({ payer: { sub_openid: 'mallory' } });
  await assert.rejects(finance.verifyPayment(bad._id), /不一致/);
  assert.equal(store().orders[bad._id].status, 'unpaid');
  assert.deepEqual(pay.payerOf({}), { openid: '', payerField: '' });
});

test('P2-4 微信时间多种格式都能解析：V2 紧凑/带分隔、RFC3339 带时区、毫秒与秒时间戳；无法解析返回 0', () => {
  const t = Date.UTC(2026, 10, 26, 15, 59, 50); // 北京时间 2026-11-26 23:59:50
  for (const v of [
    '20261126235950',
    '2026-11-26 23:59:50',
    '2026-11-26T23:59:50+08:00',
    '2026-11-26T15:59:50Z',
    '2026-11-26T23:59:50+0800',
    t,
    String(t),
    String(t / 1000),
    t / 1000,
  ]) {
    assert.equal(pay.wxTimeMs(v), t, String(v));
  }
  for (const v of ['', null, undefined, 'abc', '2026-11-26', -1, NaN, '2026-11-26TXX'])
    assert.equal(pay.wxTimeMs(v), 0, String(v));
});

test('P2-4 对账单接口名兼容 downloadbill；两个都没有时降级为首页提示，不作为待处理告警', async () => {
  live();
  mock.cloudPay.downloadbill = async () => ({ returnCode: 'SUCCESS', data: HEAD + '\n' });
  const r = await wxbill.wechatBillReconcile({ day: Date.now() - DAY, scheduled: true });
  assert.equal(r.status, 'done');
  delete mock.cloudPay.downloadbill;
  const u = await wxbill.wechatBillReconcile({ day: Date.now() - DAY, scheduled: true });
  assert.equal(u.status, 'unavailable');
  const a = await finance.fundsAlerts();
  assert.equal(a.count, 0);
  assert.equal(a.wechatBillUnsupported, true);
  assert.equal(a.notices.length, 1);
});

// ---------- P2-2：资金异常主动推送给店主 ----------
const fundsNotify = require(path.join(API_DIR, 'lib/funds-notify.js'));
const savedNotify = shop.NOTIFY.fundsAlert;
const withTemplate = () => {
  shop.NOTIFY.fundsAlert = {
    id: 'TPL-FUNDS',
    fields: { thing1: 'title', thing2: 'summary', number3: 'count', time4: 'time' },
  };
};
const failRefund = (id) =>
  put('refunds', id, {
    status: 'failed',
    failedAt: Date.now(),
    createdAt: Date.now(),
    amount: 100,
    allocations: [],
    error: 'x',
  });
const pushState = () => store().counters[fundsNotify.COUNTER];
test('P2-2 新增资金异常推给店主一次：同一告警不重复推；同类当天至多一次，次日数量仍高于已推水位再提醒；回落后再增加重新提醒', async () => {
  withTemplate();
  try {
    assert.equal(await fundsNotify.maintain(), null, '没有异常不推');
    await failRefund('F1');
    const r1 = await fundsNotify.maintain();
    assert.deepEqual(r1, { status: 'sent', kinds: ['failedRefunds'] });
    assert.equal(mock.__state.msgCalls.length, 1);
    const m = mock.__state.msgCalls[0];
    assert.equal(m.touser, 'boss');
    assert.equal(m.templateId, 'TPL-FUNDS');
    assert.equal(m.page, 'admin/finance/finance');
    assert.match(m.data.thing1.value, /退款失败/);
    assert.equal(m.data.number3.value, '1');
    assert.ok(m.data.thing1.value.length <= 20, '按模板字段长度裁剪');
    assert.equal(await fundsNotify.maintain(), null, '同一告警不重复推');
    await failRefund('F2');
    assert.equal(await fundsNotify.maintain(), null, '同类当天至多一次');
    assert.equal(mock.__state.msgCalls.length, 1);
    const base = Date.now();
    Date.now = () => base + DAY;
    assert.equal((await fundsNotify.maintain()).status, 'sent', '次日数量 2 高于水位 1，再提醒');
    assert.equal(mock.__state.msgCalls.length, 2);
    assert.equal(pushState().kinds.failedRefunds.pushed, 2);
    assert.equal(pushState().history.length, 2);
    // 结案后回落，之后又出现新的失败：次日重新提醒
    await C('refunds')
      .doc('F1')
      .update({ data: { status: 'success' } });
    await C('refunds')
      .doc('F2')
      .update({ data: { status: 'success' } });
    assert.equal(await fundsNotify.maintain(), null);
    assert.equal(pushState().kinds.failedRefunds.pushed, 0);
    await failRefund('F3');
    Date.now = () => base + 2 * DAY;
    assert.equal((await fundsNotify.maintain()).status, 'sent');
    assert.equal(mock.__state.msgCalls.length, 3);
  } finally {
    shop.NOTIFY.fundsAlert = savedNotify;
  }
});

// 评审5-订单 G-1：本用例从基准时刻推进 61/122/183 分钟断言“当天第 4 次不再试”，
// 以前用真实 Date.now() 作基准，北京时间约 21:00 后跨零点、当天失败次数被清零而必失败。
// 现在注入固定时钟：无论实际几点运行，都把基准固定到运行当天北京时间 10:00。
const pinCnClock = (hour) => {
  const base = cnDayStart(Date.now()) + hour * 3600e3;
  Date.now = () => base;
  return base;
};
async function pushRetryScenario() {
  pinCnClock(10);
  await failRefund('F1');
  const r = await fundsNotify.maintain();
  assert.deepEqual(r, { status: 'no_template', kinds: ['failedRefunds'] });
  assert.equal(mock.__state.msgCalls.length, 0);
  assert.equal(pushState().lastPush.status, 'no_template');
  assert.equal(await fundsNotify.maintain(), null, '降级记录后不每轮重复');
  // 配上模板、店主没授权（43101）
  withTemplate();
  try {
    await put('payments', 'Pheld', {
      status: 'balance_reserved',
      reservedAt: Date.now() - 20 * 60e3,
      createdAt: Date.now() - 20 * 60e3,
      amount: 100,
      openid: 'alice',
    });
    mock.__state.msgFail = true;
    const base = Date.now();
    const f1 = await fundsNotify.maintain();
    assert.equal(f1.status, 'failed');
    assert.equal(pushState().lastPush.errCode, 43101);
    assert.ok(Object.values(store().errors || {}).some((e) => e.scope === 'funds-alert-push'));
    assert.deepEqual(await fundsNotify.maintain(), { pending: 1, retryAt: pushState().nextTryAt }, '退避期内不重发');
    Date.now = () => base + 61 * 60e3;
    assert.equal((await fundsNotify.maintain()).status, 'failed');
    Date.now = () => base + 122 * 60e3;
    assert.equal((await fundsNotify.maintain()).status, 'failed');
    Date.now = () => base + 183 * 60e3;
    assert.equal(await fundsNotify.maintain(), null, '当天失败 3 次后不再试');
    const status = await callAs('boss', 'fundsAlerts');
    assert.equal(status.data.push.enabled, true);
    assert.equal(status.data.push.lastPush.status, 'failed');
  } finally {
    shop.NOTIFY.fundsAlert = savedNotify;
  }
}

test('P2-2 没配模板时降级只记录不推送；发送失败记录原因、1 小时后重试，当天失败 3 次就停到次日', pushRetryScenario);

test('G-1 资金告警推送重试用例不依赖运行时刻：模拟在北京时间 22:30、23:59、00:01 运行都通过', async () => {
  const today = cnDayStart(realNow());
  for (const [h, m] of [
    [22, 30],
    [23, 59],
    [24, 1],
  ]) {
    await setup();
    const wall = today + (h * 60 + m) * 60e3;
    Date.now = () => wall; // 模拟“实际运行时刻”，用例内部再固定到当天 10:00
    await pushRetryScenario();
    assert.equal(cnDate(Date.now()), cnDate(wall), `${h}:${m} 运行时基准落在同一天`);
  }
});

test('P2-2 定时维护包含资金提醒子任务；覆盖退款失败、余额已扣未落账、补款已付未生效、核验不一致、对账差异等种类', async () => {
  assert.deepEqual(
    Object.keys(fundsNotify.countsOf({ failedRefunds: 2, wechatBillError: '下载失败', mockSuspicious: false })).length,
    Object.keys(fundsNotify.KINDS).length,
  );
  assert.deepEqual(fundsNotify.countsOf({ failedRefunds: 2, wechatBillError: '下载失败' }).wechatBillError, 1);
  for (const k of [
    'failedRefunds',
    'balanceHeld',
    'stuckChanges',
    'verifyErrors',
    'unsettledPayments',
    'reconcileAnomalies',
    'wechatBillAnomalies',
    'payerReview',
    'expireStuck',
  ]) {
    assert.ok(fundsNotify.KINDS[k], k);
  }
  await failRefund('F1');
  mock.__state.openid = '';
  mock.__state.source = 'wx_trigger';
  const r = await api.main({ Type: 'timer' });
  assert.equal(r.tasks.alerts.ok, true);
  assert.equal(pushState().lastPush.status, 'no_template');
});

// ---------- P3-1：退款租约过期后的二次守卫 ----------
test('P3-1 租约在提交微信退款前被接管（店主已撤销）：不再向微信提交；租约仍是自己的照常提交', async () => {
  const o = await livePaid();
  let taken = false;
  mock.__state.getHook = (coll) => {
    // processAllocation 读付款记录时，模拟原进程超时、店主抢到租约并撤销
    const r = Object.values(store().refunds || {})[0];
    if (coll === 'payments' && r && r.processingToken && !taken) {
      taken = true;
      r.processingToken = 'resolve-other';
      r.processingUntil = Date.now() + 60e3;
      r.status = 'cancelled';
      r.allocations = r.allocations.map((a) => ({ ...a, status: 'cancelled' }));
    }
    return null;
  };
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'lease1',
  });
  mock.__state.getHook = null;
  assert.ok(taken);
  assert.equal(r.status, 'cancelled');
  assert.ok(!mock.__state.payCalls.some((c) => c.refund), '没有向微信提交退款');
  assert.equal(store().payments[o._id].refundedAmount, 0);
  const b = await livePaid();
  const ok = await finance.refundOrder('boss', {
    id: b._id,
    items: [{ lineId: b.items[0].lineId, qty: 1 }],
    requestId: 'lease2',
  });
  assert.equal(ok.status, 'success');
});

// 评审5 P2-2 起：撤销后微信仍成功改为同一事务补记（流水、付款已退额、订单累计退款），退款单保持已撤销并进首页告警待店主结案。
test('P3-1 微信成功回来时退款单已撤销：退款单仍是已撤销，补记流水与已退额，标记并进首页告警', async () => {
  const o = await livePaid();
  mock.__state.refundStatuses = new Map(); // 提交后查询为处理中
  const realRefund = mock.cloudPay.refund;
  mock.cloudPay.refund = async (p) => {
    const res = await realRefund.call(mock.cloudPay, p);
    mock.__state.refundStatuses.set(p.outRefundNo, 'PROCESSING');
    return res;
  };
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'orph',
  });
  mock.cloudPay.refund = realRefund;
  assert.equal(r.status, 'processing');
  // 店主撤销后（模拟：直接改为已撤销），旧进程拿到微信成功结果
  await C('refunds')
    .doc(r._id)
    .update({ data: { status: 'cancelled', allocations: r.allocations.map((a) => ({ ...a, status: 'cancelled' })) } });
  await finance.completeAllocation(r._id, 0, null, { status: 'SUCCESS', amount: 1200, successAt: Date.now() });
  const after = store().refunds[r._id];
  assert.equal(after.status, 'cancelled');
  assert.equal(after.allocations[0].status, 'success');
  assert.equal(after.allocations[0].afterClose, true);
  assert.ok(after.wechatSuccessAfterClose > 0);
  assert.equal(store().payments[o._id].refundedAmount, 1200);
  assert.equal(store().orders[o._id].refundAmount, 1200);
  assert.equal(store().ledger['refund-extra-' + r.allocations[0].refundNo].cashDelta, -1200);
  const a = await finance.fundsAlerts();
  assert.equal(a.orphanRefunds, 1);
  assert.match(a.text, /商户平台核对/);
  assert.ok(
    Object.values(store().errors || {}).some(
      (e) =>
        e.code === 'SUCCESS_AFTER_CLOSE' ||
        (e.error && e.error.code) === 'SUCCESS_AFTER_CLOSE' ||
        JSON.stringify(e).includes('SUCCESS_AFTER_CLOSE'),
    ),
  );
});

// ---------- P3-2：资金类接口强制请求号 ----------
test('P3-2 资金类接口缺请求号在入口直接拒绝（不动资金）；带请求号正常，重复提交同一请求号只执行一次', async () => {
  const o = await livePaid(2);
  const required = api.__routes.REQUEST_ID_REQUIRED;
  assert.deepEqual([...required].sort(), [
    'adjustBalance',
    'createOrderChange',
    'createTopup',
    'refundMergedShipping',
    'refundOrder',
    'refundTopup',
  ]);
  for (const action of required) {
    for (const requestId of [undefined, '', '  ', null, {}]) {
      const r = await callAs(action === 'createTopup' ? 'alice' : 'boss', action, {
        id: o._id,
        openid: 'alice',
        delta: 100,
        reason: '测试',
        amount: 10000,
        requestId,
      });
      assert.equal(r.ok, false, action);
      assert.equal(r.code, 400);
      assert.match(r.msg, /缺少请求号/, action);
    }
  }
  assert.equal(store().payments[o._id].refundedAmount, 0);
  assert.equal(Object.keys(store().refunds || {}).length, 0);
  assert.equal(Object.values(store().ledger || {}).filter((l) => l.type === 'adjustment').length, 0);
  const line = o.items[0].lineId;
  const a = await callAs('boss', 'refundOrder', { id: o._id, items: [{ lineId: line, qty: 1 }], requestId: 'same' });
  const b = await callAs('boss', 'refundOrder', { id: o._id, items: [{ lineId: line, qty: 1 }], requestId: 'same' });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.data._id, b.data._id);
  assert.equal(store().payments[o._id].refundedAmount, 1200, '同一请求号只退一次（单价 1200 退 1 件）');
  const adj = await callAs('boss', 'adjustBalance', { openid: 'alice', delta: 100, reason: '补偿', requestId: 7 });
  assert.equal(adj.ok, true);
});

test('P3-2 前端调用资金类接口都带 requestId（行为测试：在 vm 里点页面按钮，看真正发出去的请求）', async () => {
  // fix/eng4：原先按源码正则找 call('xxx', …) 同一行的 requestId，格式化换行后就失效；改为驱动页面逻辑、检查实际请求参数。
  const { harness, ev } = require('./mp-harness');
  const sent = new Map();
  const drive = async (rel, setup, run, reply = () => ({})) => {
    const h = harness();
    h.wx.showModal = (r) => r.success(h.nextModal ? h.nextModal.shift() || { confirm: true } : { confirm: true });
    h.api(reply);
    const page = h.page(rel);
    page.load = async () => {};
    await setup(page, h);
    await run(page, h);
    await h.advance(0);
    for (const c of h.calls)
      if (api.__routes.REQUEST_ID_REQUIRED.includes(c.action)) {
        assert.ok(c.params.requestId, rel + ' 调用 ' + c.action + ' 没带 requestId');
        sent.set(c.action, (sent.get(c.action) || 0) + 1);
      }
  };
  // 会员充值
  await drive(
    'pages/member/member',
    (p) => p.setData({ wallet: { rechargeOpen: true }, amount: 10000 }),
    (p) => p.recharge(),
    (a) => (a === 'createTopup' ? { _id: 't2' } : {}),
  );
  // 订单退款、改单
  const order = (p) => {
    p.id = 'o1';
    p.setData({
      o: { _id: 'o1', shippingFee: 0, items: [] },
      refundLines: [{ lineId: 'l1', qty: 1, maxQty: 1, selectedQty: 1, price: 100, netAmount: 100 }],
      changePreview: { difference: 0, quoteToken: 'q' },
      changeLines: [{ productId: 'p', skuId: 's', qty: 1 }],
    });
  };
  await drive(
    'admin/order/order',
    order,
    (p) => p.submitRefund(),
    () => ({ status: 'success' }),
  );
  await drive(
    'admin/order/order',
    order,
    (p) => p.submitChange(),
    () => ({ status: 'success', difference: 0 }),
  );
  // 资金页：退充值本金、调余额
  await drive(
    'admin/finance/finance',
    (p, h) => {
      p.setData({ topups: [{ _id: 't1', remaining: 5000 }] });
      h.nextModal = [{ confirm: true, content: '10' }, { confirm: true }];
    },
    (p) => p.refundTopup(ev({ id: 't1' })),
    () => ({ status: 'success' }),
  );
  await drive(
    'admin/finance/finance',
    (p, h) => {
      p.setData({ users: [{ _id: 'U1', name: '小王', label: '小王' }], userIndex: 0 });
      h.nextModal = [{ confirm: true, content: '20' }, { confirm: true, content: '补偿' }, { confirm: true }];
    },
    (p) => p.adjust(),
  );
  // 团购汇总：合包退多收邮费
  await drive(
    'admin/group-summary/group-summary',
    (p) => {
      p.onLoad({ id: 'g' });
      p.setData({
        s: { mergeGroups: [{ id: 'm', totalShipping: 1000, expectedShippingYuan: '5', orderIds: ['O1', 'O2'] }] },
      });
    },
    (p) => p.refundMerged(ev({ i: 0 })),
    (a) => (a === 'refundMergedShipping' ? { id: 'B1', status: 'success', results: [] } : { mergeGroups: [] }),
  );
  assert.deepEqual(
    [...sent.keys()].sort(),
    [...api.__routes.REQUEST_ID_REQUIRED].sort(),
    '每个强制 requestId 的资金接口都有一条页面流程覆盖（新增资金接口时在这里补上）',
  );
});

// ---------- P3-3：手动核对微信对账单不覆盖定时进度 ----------
const emptyBill = () => {
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', data: HEAD + '\n' });
};
test('P3-3 手动核对更早的日期后，定时核对次日仍复查前一天「本地有、账单没见」的付款', async () => {
  const ghost = await livePaid(); // 本地已收，微信账单里没有
  emptyBill();
  const today = Date.now();
  const s1 = await wxbill.wechatBillReconcile({ day: today, scheduled: true });
  assert.ok(s1.carry.some((c) => c.no === ghost._id));
  const m = await finance.wechatBillReconcile('boss', { day: today - 3 * DAY });
  assert.equal(m.status, 'done');
  assert.equal(m.manual, true);
  const c = store().counters[wxbill.COUNTER];
  assert.equal(c.carryDay, cnDate(today), '定时进度的 carryDay 不被手动核对改写');
  assert.ok(c.carry.some((x) => x.no === ghost._id));
  assert.equal(store().counters[wxbill.MANUAL_COUNTER].day, cnDate(today - 3 * DAY), '手动结果另存');
  Date.now = () => today + DAY;
  const s2 = await wxbill.wechatBillReconcile({ day: today + DAY, scheduled: true });
  assert.deepEqual(
    s2.anomalies.map((a) => [a.kind, a.ref]),
    [['local_payment_missing_in_wx', ghost._id]],
  );
});

test('P3-3 定时核对失败时，手动核对成功不盖住失败状态与告警，手动失败也不推迟定时重试', async () => {
  live();
  wxPay.downloadBill = async () => {
    throw new Error('downloadBill 超时');
  };
  const s = await wxbill.wechatBillReconcile({ day: Date.now() - DAY, scheduled: true });
  assert.equal(s.status, 'error');
  const before = { ...store().counters[wxbill.COUNTER] };
  // 手动失败：只记手动结果
  const mf = await finance.wechatBillReconcile('boss', { day: Date.now() - 2 * DAY });
  assert.equal(mf.status, 'error');
  let c = store().counters[wxbill.COUNTER];
  assert.equal(c.fails, before.fails);
  assert.equal(c.nextCheckAt, before.nextCheckAt);
  assert.equal(c.status, 'error');
  // 手动成功：定时失败状态与告警保留
  emptyBill();
  const ms = await finance.wechatBillReconcile('boss', { day: Date.now() - 3 * DAY });
  assert.equal(ms.status, 'done');
  c = store().counters[wxbill.COUNTER];
  assert.equal(c.status, 'error');
  assert.equal(c.fails, before.fails);
  assert.equal(c.nextCheckAt, before.nextCheckAt);
  assert.equal(c.day, before.day);
  const a = await finance.fundsAlerts();
  assert.match(a.wechatBillError, /超时/);
  assert.equal(store().counters[wxbill.MANUAL_COUNTER].status, 'done');
});

test('P3-3 手动核对发现的差异仍计入首页近 7 天告警；手动复核为一致后该天告警清除', async () => {
  const o = await livePaid();
  wxPay.downloadBill = async (q) => ({
    returnCode: 'SUCCESS',
    data: q.billType === 'SUCCESS' ? bill([{ no: o._id, amount: 999 }]) : HEAD + '\n',
  });
  const day = Date.now();
  const m = await finance.wechatBillReconcile('boss', { day });
  assert.equal(m.anomalyCount, 1);
  assert.equal((await finance.fundsAlerts()).wechatBillAnomalies, 1);
  wxPay.downloadBill = async (q) => ({
    returnCode: 'SUCCESS',
    data: q.billType === 'SUCCESS' ? bill([{ no: o._id, amount: 1200 }]) : HEAD + '\n',
  });
  const m2 = await finance.wechatBillReconcile('boss', { day });
  assert.equal(m2.anomalyCount, 0);
  assert.equal((await finance.fundsAlerts()).wechatBillAnomalies, 0);
});

// ---------- P3-5：每日资金核对按批取付款/退款，不再每单 2 次查询 ----------
function countQueries(colls) {
  const db = mock.database();
  const orig = db.collection;
  const counts = {};
  const spy = (q, name) =>
    new Proxy(q, {
      get(t, k) {
        const v = t[k];
        if (typeof v !== 'function' || k === 'doc') return v;
        return (...a) => {
          const r = v(...a);
          if (k === 'get') {
            counts[name] = (counts[name] || 0) + 1;
            return r;
          }
          return r && typeof r === 'object' && typeof r.get === 'function' ? spy(r, name) : r;
        };
      },
    });
  db.collection = (n) => (colls.includes(n) ? spy(orig(n), n) : orig(n));
  return {
    counts,
    restore: () => {
      db.collection = orig;
    },
  };
}
test('P3-5 逐笔核对订单累计：40 单按批查询付款与退款（查询次数不随单量线性增长），异常照样发现', async () => {
  const list = [];
  const prod = store().products.p;
  prod.skus[0].stock = 100;
  for (let i = 0; i < 40; i++) list.push(await livePaid());
  await finance.refundOrder('boss', {
    id: list[0]._id,
    items: [{ lineId: list[0].items[0].lineId, qty: 1 }],
    requestId: 'p35',
  });
  await put('orders', list[1]._id, { ...store().orders[list[1]._id], paidAmount: 1 }); // 订单累计被改坏
  const spy = countQueries(['payments', 'refunds']);
  let r;
  try {
    r = await finance.fundsReconcile('boss', { day: Date.now() });
  } finally {
    spy.restore();
  }
  assert.equal(r.checked.orders, 40);
  assert.deepEqual(
    r.anomalies.filter((a) => a.kind.startsWith('order_')).map((a) => [a.kind, a.ref]),
    [['order_paid_mismatch', list[1]._id]],
  );
  const total = (spy.counts.payments || 0) + (spy.counts.refunds || 0);
  assert.ok(total <= 12, '付款/退款查询 ' + JSON.stringify(spy.counts));
});

// ---------- P3-6：失败退款「重试」换号前的冷却与旧号复查 ----------
async function rejectedRefund() {
  const o = await livePaid(2);
  const accepted = new Set();
  const queried = [];
  wxPay.refund = async (p) => {
    mock.__state.payCalls.push({ refund: p });
    if (!accepted.size && !p.outRefundNo.includes('ok')) {
      accepted.add('rejected-once');
      return {
        returnCode: 'SUCCESS',
        resultCode: 'FAIL',
        errCode: 'USER_ACCOUNT_ABNORMAL',
        errCodeDes: '退款请求失败，用户账户异常',
      };
    }
    accepted.add(p.outRefundNo);
    return { returnCode: 'SUCCESS', resultCode: 'SUCCESS' };
  };
  wxPay.queryRefund = async (p) => {
    queried.push(p.outRefundNo);
    return accepted.has(p.outRefundNo)
      ? { returnCode: 'SUCCESS', resultCode: 'SUCCESS', refund_status_0: 'SUCCESS', refund_fee_0: 1200 }
      : { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'REFUNDNOTEXIST', errCodeDes: '退款不存在' };
  };
  wxPay.refundQuery = (p) => wxPay.queryRefund(p);
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'p36',
  });
  assert.equal(store().refunds[r._id].status, 'failed');
  return { o, r, accepted, queried };
}
test('P3-6 失败退款距上次提交不足 10 分钟不能「重试」换号；过了冷却先复查旧号再换号提交', async () => {
  const { o, r, queried } = await rejectedRefund();
  const oldNo = store().refunds[r._id].allocations[0].refundNo;
  const calls = mock.__state.payCalls.filter((c) => c.refund).length;
  await assert.rejects(finance.resolveRefund('boss', { id: r._id, resolution: 'retry' }), /10 分钟/);
  assert.equal(store().refunds[r._id].allocations[0].refundNo, oldNo, '冷却期内不换号');
  assert.equal(mock.__state.payCalls.filter((c) => c.refund).length, calls, '冷却期内不向微信提交');
  assert.equal(store().refunds[r._id].processingUntil, 0, '租约已交还');
  const base = Date.now();
  Date.now = () => base + 10 * 60e3 + 1;
  queried.length = 0;
  const done = await finance.resolveRefund('boss', { id: r._id, resolution: 'retry' });
  assert.equal(done.status, 'success');
  assert.equal(queried[0], oldNo, '换号前先查旧号');
  assert.notEqual(store().refunds[r._id].allocations[0].refundNo, oldNo);
  assert.equal(store().payments[o._id].refundedAmount, 1200);
});
test('P3-6 冷却后复查发现旧号其实已退款成功：直接按成功落账，不换号、不再提交', async () => {
  const { o, r, accepted } = await rejectedRefund();
  const oldNo = store().refunds[r._id].allocations[0].refundNo;
  accepted.add(oldNo); // 微信侧旧号事后被受理（最终一致性延迟）
  const base = Date.now();
  Date.now = () => base + 11 * 60e3;
  const calls = mock.__state.payCalls.filter((c) => c.refund).length;
  const done = await finance.resolveRefund('boss', { id: r._id, resolution: 'retry' });
  assert.equal(done.status, 'success');
  assert.equal(store().refunds[r._id].allocations[0].refundNo, oldNo);
  assert.equal(mock.__state.payCalls.filter((c) => c.refund).length, calls, '不再提交新号');
  assert.equal(store().payments[o._id].refundedAmount, 1200, '只退一次');
});
