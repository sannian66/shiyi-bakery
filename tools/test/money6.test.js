// 评审5（资金）回归：原复现 docs/审计/评审5-资金-复现/（review/r5-money 分支）改写为断言修好后的行为。
// P2-1 线下已退/撤销冷却与双退发现、P2-2 撤销后微信成功补记与店主结案、P3-1 冷却按最近一次提交、
// P3-2 改单补款绑定当前付款单、P3-3 退差价/合包邮费 mock 标记、P3-4 旧号与结案号低频复查。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { mock, stubProviderReady } = require('./helpers');
stubProviderReady();
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const api = require(API_DIR);
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const changes = require(path.join(API_DIR, 'lib/changes.js'));
const wxbill = require(path.join(API_DIR, 'lib/wxbill.js'));
const { C } = common;

const wxPay = mock.cloudPay;
const original = { ...wxPay };
const store = () => mock.__store();
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const realNow = Date.now;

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
function teardown() {
  Date.now = realNow;
  Object.assign(wxPay, original);
  delete process.env.INTERNAL_KEY;
}
const live = () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
};
async function createOrder(openid, p) {
  const q = await orders.checkoutQuote(openid, p);
  return orders.createOrder(openid, { ...p, quoteToken: q.quoteToken });
}
/** 正式收款模式下单并微信付款入账（qty 件 12 元的卷，自取）。 */
async function livePaid(qty = 1) {
  live();
  mock.__state.openid = 'alice';
  const o = await createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
  });
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  return store().orders[o._id];
}
/** 查退款：未提交过的号返回 REFUNDNOTEXIST（微信确认没有这笔），其余按 statuses 表。 */
function refundQueryFrom(statuses, fees = new Map()) {
  return async (p) => {
    const s = statuses.get(p.outRefundNo);
    if (!s) return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'REFUNDNOTEXIST', errCodeDes: '退款不存在' };
    return {
      returnCode: 'SUCCESS',
      resultCode: 'SUCCESS',
      refund_count: 1,
      out_refund_no_0: p.outRefundNo,
      refund_status_0: s,
      refund_fee_0: fees.get(p.outRefundNo),
      refund_success_time_0: '2026-11-26 10:00:00',
    };
  };
}
const H = 3600e3;
const y = (f) => '`' + (f / 100).toFixed(2);
const TRADE_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,订单金额,代金券金额,商品名称,商户数据包,手续费,费率';
const REFUND_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,' +
  '应结订单金额,代金券金额,退款申请时间,退款成功时间,微信退款单号,商户退款单号,退款金额,充值券退款金额,退款类型,退款状态,商品名称,商户数据包,手续费,费率,订单金额,申请退款金额';
const tradeRow = (no, fen) =>
  [
    '`x',
    '`a',
    '`1',
    '`m',
    '`',
    '`TX' + no,
    '`' + no,
    '`o',
    '`JSAPI',
    '`SUCCESS',
    '`CFT',
    '`CNY',
    y(fen),
    '`0.00',
    '`b',
    '`',
    '`0.00',
    '`0.60%',
  ].join(',');
const refundRow = (payNo, refundNo, fen, state) =>
  [
    '`x',
    '`a',
    '`1',
    '`m',
    '`',
    '`TX' + payNo,
    '`' + payNo,
    '`o',
    '`JSAPI',
    '`REFUND',
    '`CFT',
    '`CNY',
    y(0),
    '`0.00',
    '`申请',
    '`',
    '`WX' + refundNo,
    '`' + refundNo,
    y(fen),
    '`0.00',
    '`ORIGINAL',
    '`' + state,
    '`b',
    '`',
    '`0.00',
    '`0.60%',
    y(fen),
    y(fen),
  ].join(',');

const M = 60e3;
const at = (t) => {
  Date.now = () => t;
};
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (openid, action, p = {}) => {
  as(openid);
  return api.main({ action, ...p }, {});
};
const ledgers = () => Object.values(store().ledger || {});
const rejectRefund = async () => ({
  returnCode: 'SUCCESS',
  resultCode: 'FAIL',
  errCode: 'USER_ACCOUNT_ABNORMAL',
  errCodeDes: '退款请求失败',
});
const timeoutRefund = async () => {
  throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
};
const refundOne = (o, requestId) =>
  finance.refundOrder('boss', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }], requestId });

test.beforeEach(setup);
test.afterEach(teardown);

// ---------- P2-1 ----------
test('评审5 P2-1 失败退款：线下已退/撤销与重试一样须满 10 分钟；线下已退后微信同号成功被复查补记、对账单报双退，店主核对结案', async () => {
  const o = await livePaid(1);
  const statuses = new Map();
  const fees = new Map();
  wxPay.queryRefund = refundQueryFrom(statuses, fees);
  wxPay.refund = rejectRefund;
  const t0 = Date.now();
  at(t0);
  const r0 = await refundOne(o, 'r5-offline');
  const f = store().refunds[r0._id];
  assert.equal(f.status, 'failed');
  const refundNo = f.allocations[0].refundNo;
  assert.equal(f.allocations[0].lastSubmittedAt, t0);
  for (const resolution of ['offline', 'cancel', 'retry'])
    await assert.rejects(
      finance.resolveRefund('boss', { id: f._id, resolution, note: '已微信转账给顾客' }),
      /不到 10 分钟/,
      resolution,
    );
  assert.equal(store().refunds[f._id].status, 'failed', '冷却期内不结案');
  at(t0 + 10 * M + 1);
  const done = await finance.resolveRefund('boss', { id: f._id, resolution: 'offline', note: '已微信转账给顾客' });
  assert.equal(done.status, 'success');
  const closed = store().refunds[f._id];
  assert.equal(closed.allocations[0].status, 'offline');
  assert.deepEqual(closed.watchNos, [{ no: refundNo, index: 0 }], '提交过的号登记低频复查');
  assert.equal(closed.watchNextAt, t0 + 10 * M + 1 + H);

  // 微信旧号事后成功（顾客收到两份）：对账单核对报「线下已退又原路成功」
  statuses.set(refundNo, 'SUCCESS');
  fees.set(refundNo, 1200);
  wxPay.downloadBill = async (q) =>
    q.billType === 'SUCCESS'
      ? { returnCode: 'SUCCESS', data: TRADE_HEAD + '\n' + tradeRow(o._id, 1200) + '\n' }
      : { returnCode: 'SUCCESS', data: REFUND_HEAD + '\n' + refundRow(o._id, refundNo, 1200, 'SUCCESS') + '\n' };
  const bill = await wxbill.wechatBillReconcile({ day: t0 });
  assert.equal(bill.anomalyCount, 1);
  assert.equal(bill.anomalies[0].kind, 'wx_refund_success_local_offline');

  // 1 小时后维护复查到该号成功：同一事务补记流水、付款已退额与订单累计退款，进首页告警
  at(t0 + 10 * M + 1 + H);
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  const booked = store().refunds[f._id];
  assert.deepEqual(
    booked.extraRefunds.map((x) => [x.refundNo, x.kind, x.amount]),
    [[refundNo, 'after_offline', 1200]],
  );
  assert.equal(booked.watchNextAt, 0, '没有要复查的号了');
  assert.equal(store().ledger['refund-extra-' + refundNo].cashDelta, -1200);
  assert.equal(store().payments[o._id].refundedAmount, 2400);
  assert.equal(store().orders[o._id].refundAmount, 2400);
  const alerts = await finance.fundsAlerts();
  assert.equal(alerts.orphanRefunds, 1);
  assert.match(alerts.text, /双退/);
  const recon = await finance.fundsReconcile('boss', { day: t0 });
  assert.equal(recon.anomalyCount, 0, JSON.stringify(recon.anomalies));
  assert.equal((await wxbill.wechatBillReconcile({ day: t0 })).anomalyCount, 0, '已补记的号对账单不重复报');
  // 店主核对后在资金页结案
  const resolved = await call('boss', 'resolveOrphanRefund', { id: f._id, note: '已联系顾客退回' });
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.equal((await finance.fundsAlerts()).orphanRefunds, 0);
  assert.equal(store().refunds[f._id].orphanResolutionNote, '已联系顾客退回');
});

// ---------- P2-2 ----------
test('评审5 P2-2 撤销后微信仍成功：同一事务补记流水与订单退款、重新占用商品额度（不能再退一次），店主结案消告警', async () => {
  const o = await livePaid(1);
  const statuses = new Map();
  const fees = new Map();
  wxPay.queryRefund = refundQueryFrom(statuses, fees);
  wxPay.refund = timeoutRefund;
  const t0 = Date.now();
  at(t0);
  const r0 = await refundOne(o, 'r5-orphan');
  const f = store().refunds[r0._id];
  assert.equal(f.status, 'processing');
  const refundNo = f.allocations[0].refundNo;
  await assert.rejects(
    finance.resolveRefund('boss', { id: f._id, resolution: 'cancel', note: '顾客不退了' }),
    /不到 10 分钟/,
  );
  at(t0 + 11 * M);
  await finance.resolveRefund('boss', { id: f._id, resolution: 'cancel', note: '顾客不退了' });
  assert.equal(store().refunds[f._id].status, 'cancelled');
  assert.equal(store().orders[o._id].pendingRefundId, '');
  assert.equal(store().payments[o._id].reservedRefundAmount, 0);

  // 超时那次其实被受理，稍后成功；仍在跑的旧处理落到 completeAllocation
  statuses.set(refundNo, 'SUCCESS');
  fees.set(refundNo, 1200);
  await finance.completeAllocation(f._id, 0, null, { amount: 1200, successAt: Date.now() });
  const orphan = store().refunds[f._id];
  assert.equal(orphan.status, 'cancelled');
  assert.equal(orphan.allocations[0].status, 'success');
  assert.ok(orphan.wechatSuccessAfterClose > 0);
  assert.equal(orphan.extraRefunds[0].kind, 'after_cancel');
  assert.equal(store().ledger['refund-extra-' + refundNo].cashDelta, -1200, '补记退款流水');
  const order = store().orders[o._id];
  assert.equal(order.refundAmount, 1200, '订单累计退款');
  assert.equal(order.items[0].refundedQty, 1, '重新占用商品退款额度');
  assert.equal(order.status, 'refunded');
  assert.equal(store().payments[o._id].refundedAmount, 1200);
  // 同一件商品不能再退一次
  wxPay.refund = original.refund;
  wxPay.queryRefund = original.queryRefund;
  await assert.rejects(refundOne(o, 'r5-orphan-2'), /超过可退数量|状态不支持/);
  // 重复到达幂等
  await finance.completeAllocation(f._id, 0, null, { amount: 1200, successAt: Date.now() });
  assert.equal(ledgers().filter((l) => l.refundId === f._id && l.type === 'refund').length, 1);
  // 逐笔核对：订单累计、现金流水都对得上
  const recon = await finance.fundsReconcile('boss', { day: t0 });
  assert.equal(recon.anomalyCount, 0, JSON.stringify(recon.anomalies));
  // 告警挂着，店员能在列表看到，结案只有店主、必须写说明
  assert.equal((await finance.fundsAlerts()).orphanRefunds, 1);
  const list = await call('staff', 'refundIssues');
  assert.equal(list.data.orphans.length, 1);
  assert.equal(list.data.orphans[0].extraRefunds[0].amount, 1200);
  const denied = await call('staff', 'resolveOrphanRefund', { id: f._id, note: '店员想结案' });
  assert.equal(denied.code, 403);
  await assert.rejects(finance.resolveOrphanRefund('boss', { id: f._id, note: '' }), /核对说明/);
  await finance.resolveOrphanRefund('boss', { id: f._id, note: '商户平台已核对，确认已退' });
  assert.equal((await finance.fundsAlerts()).orphanRefunds, 0);
  assert.equal((await finance.refundIssues('staff')).orphans.length, 0);
  const again = await finance.resolveOrphanRefund('boss', { id: f._id, note: '再点一次' });
  assert.equal(again.alreadyResolved, true);
});

test('评审5 P2-2/P3-4 撤销后没有旧进程回来：维护低频复查发现微信成功，同样补记并告警', async () => {
  const o = await livePaid(2);
  const statuses = new Map();
  wxPay.queryRefund = refundQueryFrom(statuses);
  wxPay.refund = timeoutRefund;
  const t0 = Date.now();
  at(t0);
  const r0 = await refundOne(o, 'r5-watch-cancel');
  const no = store().refunds[r0._id].allocations[0].refundNo;
  at(t0 + 11 * M);
  await finance.resolveRefund('boss', { id: r0._id, resolution: 'cancel', note: '顾客不退了' });
  const cancelled = store().refunds[r0._id];
  assert.deepEqual(cancelled.watchNos, [{ no, index: 0 }]);
  // 1 小时：仍查不到，推进到 6 小时
  at(t0 + 11 * M + H);
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  assert.equal(store().refunds[r0._id].watchStep, 1);
  assert.equal(store().refunds[r0._id].watchNextAt, t0 + 11 * M + 6 * H);
  // 6 小时：微信显示成功
  statuses.set(no, 'SUCCESS');
  at(t0 + 11 * M + 6 * H);
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  const r = store().refunds[r0._id];
  assert.equal(r.extraRefunds[0].kind, 'after_cancel');
  assert.equal(r.watchNextAt, 0);
  assert.equal(store().orders[o._id].refundAmount, 1200);
  assert.equal(store().orders[o._id].items[0].refundedQty, 1, '只占回本次那 1 件，另 1 件还能退');
  assert.equal((await finance.fundsAlerts()).orphanRefunds, 1);
});

test('评审5 P3-4 低频复查按 1h/6h/24h/7d 推进，查满 4 次没成功就停止', async () => {
  const o = await livePaid(1);
  wxPay.queryRefund = refundQueryFrom(new Map());
  wxPay.refund = timeoutRefund;
  const t0 = Date.now();
  at(t0);
  const r0 = await refundOne(o, 'r5-watch-steps');
  at(t0 + 11 * M);
  await finance.resolveRefund('boss', { id: r0._id, resolution: 'cancel', note: '顾客不退了' });
  const from = t0 + 11 * M;
  const seen = [];
  for (const step of [H, 6 * H, 24 * H, 7 * 24 * H]) {
    at(from + step);
    await finance.checkRefundWatch(r0._id);
    seen.push(store().refunds[r0._id].watchNextAt);
  }
  assert.deepEqual(seen, [from + 6 * H, from + 24 * H, from + 7 * 24 * H, 0]);
  assert.equal((await finance.fundsAlerts()).orphanRefunds, 0);
});

// ---------- P3-1 ----------
test('评审5 P3-1 冷却按最近一次提交计算：同号重提后 5 秒点重试被拦，满 10 分钟才换新号', async () => {
  const o = await livePaid(1);
  wxPay.queryRefund = refundQueryFrom(new Map());
  let calls = 0;
  wxPay.refund = async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
    return rejectRefund();
  };
  const t0 = Date.now();
  at(t0);
  const r0 = await refundOne(o, 'r5-cooldown');
  const oldNo = store().refunds[r0._id].allocations[0].refundNo;
  at(t0 + 15 * M);
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  const failed = store().refunds[r0._id];
  assert.equal(calls, 2);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.allocations[0].submittedAt, t0, 'submittedAt 仍记首次');
  assert.equal(failed.allocations[0].lastSubmittedAt, t0 + 15 * M, 'lastSubmittedAt 记最近一次');
  at(t0 + 15 * M + 5e3);
  wxPay.refund = original.refund;
  await assert.rejects(finance.resolveRefund('boss', { id: r0._id, resolution: 'retry' }), /10 分钟/);
  assert.equal(store().refunds[r0._id].allocations[0].refundNo, oldNo, '没有换号');
  at(t0 + 25 * M + 1);
  await finance.resolveRefund('boss', { id: r0._id, resolution: 'retry' });
  const after = store().refunds[r0._id];
  assert.notEqual(after.allocations[0].refundNo, oldNo);
  assert.deepEqual(after.allocations[0].previousRefundNos, [oldNo]);
});

// ---------- P3-4 ----------
test('评审5 P3-4 换号重试后旧号事后成功：没有对账单接口也能由低频复查发现，补记并告警双退', async () => {
  const o = await livePaid(1);
  const statuses = new Map();
  const fees = new Map();
  wxPay.queryRefund = refundQueryFrom(statuses, fees);
  wxPay.refund = rejectRefund;
  const t0 = Date.now();
  at(t0);
  const r0 = await refundOne(o, 'r5-retired');
  const oldNo = store().refunds[r0._id].allocations[0].refundNo;
  at(t0 + 11 * M);
  wxPay.refund = async (p) => {
    statuses.set(p.outRefundNo, 'SUCCESS');
    fees.set(p.outRefundNo, p.refundFee);
    return { returnCode: 'SUCCESS', resultCode: 'SUCCESS' };
  };
  await finance.resolveRefund('boss', { id: r0._id, resolution: 'retry' });
  const r = store().refunds[r0._id];
  assert.equal(r.status, 'success');
  assert.deepEqual(r.watchNos, [{ no: oldNo, index: 0 }], '旧号登记复查');
  statuses.set(oldNo, 'SUCCESS');
  fees.set(oldNo, 1200);
  at(t0 + 11 * M + H);
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  const booked = store().refunds[r0._id];
  assert.equal(booked.extraRefunds[0].kind, 'retired_no');
  assert.equal(store().ledger['refund-extra-' + oldNo].cashDelta, -1200);
  assert.equal(store().orders[o._id].refundAmount, 2400);
  const alerts = await finance.fundsAlerts();
  assert.equal(alerts.orphanRefunds, 1, '无对账单接口也有告警');
  assert.ok(alerts.count >= 1);
  const recon = await finance.fundsReconcile('boss', { day: t0 });
  assert.equal(recon.anomalyCount, 0, JSON.stringify(recon.anomalies));
});

// ---------- P3-2 ----------
async function awaitingChange() {
  const o = await livePaid(1);
  const params = { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 2 }] };
  const preview = await changes.previewOrderChange('boss', params);
  const c = await changes.createOrderChange('boss', { ...params, quoteToken: preview.quoteToken, requestId: 'r5-chg' });
  assert.equal(c.status, 'awaiting_payment');
  return { o, c };
}
const lateRefundOf = (paymentId) =>
  store().refunds['L' + require('crypto').createHash('sha256').update(paymentId).digest('hex').slice(0, 28)];

test('评审5 P3-2 被换下的旧补款单到账：按晚到付款自动原路退回，不当成本次补款', async () => {
  const { o, c } = await awaitingChange();
  const oldId = c.paymentId;
  await C('payments')
    .doc(oldId)
    .update({ data: { status: 'cancelled', replacedBy: 'PNEW' } });
  await put('payments', 'PNEW', {
    ...store().payments[oldId],
    _id: undefined,
    paymentNo: 'PNEW',
    status: 'unpaid',
    replacedBy: '',
  });
  await C('order_changes')
    .doc(c._id)
    .update({ data: { paymentId: 'PNEW' } });
  mock.__state.paidOrders.add(oldId);
  await finance.verifyPayment(oldId);
  assert.equal(store().payments[oldId].status, 'paid');
  assert.equal(store().order_changes[c._id].status, 'awaiting_payment', '改单仍等当前补款单');
  assert.equal(store().orders[o._id].paidAmount, 1200, '旧单不计入订单实收');
  assert.ok(store().ledger['late-payment-' + oldId], '记晚到付款流水');
  assert.equal(lateRefundOf(oldId).purpose, 'late', '自动原路退回');
});

test('评审5 P3-2 改单已生效后再到账的补款：不再抛错卡住，按晚到付款自动退回', async () => {
  const { o, c } = await awaitingChange();
  mock.__state.paidOrders.add(c.paymentId);
  await finance.verifyPayment(c.paymentId);
  assert.equal(store().order_changes[c._id].status, 'applied');
  await put('payments', 'PLATE', {
    ...store().payments[c.paymentId],
    _id: undefined,
    paymentNo: 'PLATE',
    status: 'cancelled',
    initiatedAt: Date.now(),
  });
  mock.__state.paidOrders.add('PLATE');
  await finance.verifyPayment('PLATE');
  assert.equal(store().payments.PLATE.status, 'paid');
  assert.equal(store().orders[o._id].paidAmount, 2400, '订单实收不变');
  assert.equal(lateRefundOf('PLATE').purpose, 'late');
});

// ---------- P3-3 ----------
async function mockPaidOrder(qty) {
  as('alice');
  const p = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
  };
  const q = await orders.checkoutQuote('alice', p);
  const o = await orders.createOrder('alice', { ...p, quoteToken: q.quoteToken, requestId: 'r5-mock-order' });
  assert.equal((await finance.payOrder('alice', { id: o._id })).mock, true);
  return store().orders[o._id];
}
test('评审5 P3-3 模拟订单的改单退差价退款单带 mock 标记', async () => {
  const o = await mockPaidOrder(2);
  const params = { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 1 }] };
  const preview = await changes.previewOrderChange('boss', params);
  const c = await changes.createOrderChange('boss', {
    ...params,
    quoteToken: preview.quoteToken,
    requestId: 'r5-mock-chg',
  });
  assert.equal(store().refunds[c.refundId].mock, true);
});

test('评审5 P3-3 模拟订单的合并退邮费退款单带 mock 标记', async () => {
  const address = {
    name: '收件人',
    phone: '13800000000',
    province: '浙江省',
    city: '杭州市',
    district: '西湖区',
    detail: '测试路1号',
  };
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const id = 'G' + i + 'mock';
    await put('orders', id, {
      orderNo: id,
      openid: 'alice',
      source: 'group',
      mode: 'takeout',
      fulfillment: 'express',
      groupId: 'g1',
      status: 'paid',
      address,
      items: [],
      shippingFee: 1000,
      total: 1000,
      paidAmount: 1000,
      refundAmount: 0,
      paymentIds: [id],
      currentPaymentId: id,
      mock: true,
      transactionId: 'MOCK',
      createdAt: Date.now() + i,
      schemaVersion: 3,
    });
    await put('payments', id, {
      paymentNo: id,
      amount: 1000,
      openid: 'alice',
      purpose: 'order',
      targetId: id,
      orderId: id,
      method: 'wechat',
      status: 'paid',
      transactionId: 'MOCK',
      environment: 'mock',
      mock: true,
      paidAt: Date.now(),
      refundedAmount: 0,
      reservedRefundAmount: 0,
    });
    ids.push(id);
  }
  const b = await finance.refundMergedShipping('boss', {
    orderIds: ids,
    expectedShippingAmount: 1200,
    requestId: 'r5-ms',
  });
  const refundIds = b.results.map((x) => x.refundId).filter(Boolean);
  assert.ok(refundIds.length >= 1);
  for (const id of refundIds) assert.equal(store().refunds[id].mock, true);
});

async function failedTopupRefund(amount, requestId) {
  live();
  as('alice');
  const t = await finance.createTopup('alice', { amount: 10000, requestId: 'tp-' + requestId });
  await finance.payTopup('alice', { id: t._id });
  mock.__state.paidOrders.add(t._id);
  await finance.confirmTopup('alice', { id: t._id });
  wxPay.queryRefund = refundQueryFrom(new Map());
  wxPay.refund = rejectRefund;
  const t0 = Date.now();
  at(t0);
  const r = await finance.refundTopup('boss', { id: t._id, amount, requestId });
  at(t0 + 11 * M);
  await finance.resolveRefund('boss', { id: r._id, resolution: 'cancel', note: '顾客继续使用' });
  assert.equal(store().users.alice.balance, 10000);
  return { t, r };
}
test('评审5 P2-2 充值本金退款撤销后微信仍成功：累计已退并扣回余额（写流水），余额对账无差异', async () => {
  const { t, r } = await failedTopupRefund(4000, 'tr-orphan');
  await finance.completeAllocation(r._id, 0, null, { amount: 4000, successAt: Date.now() });
  assert.equal(store().topups[t._id].refundedAmount, 4000);
  assert.equal(store().users.alice.balance, 6000);
  assert.equal(store().ledger['topup-wallet-refund-extra-' + r._id].walletDelta, -4000);
  assert.equal(store().payments[t._id].refundedAmount, 4000);
  assert.equal((await finance.walletReconcile('boss')).differences.length, 0);
  assert.equal((await finance.fundsAlerts()).orphanRefunds, 1);
});
test('评审5 P2-2 充值本金退款撤销后微信成功但余额已不够扣：不扣余额，标记待店主处理', async () => {
  const { t, r } = await failedTopupRefund(4000, 'tr-orphan-spent');
  store().users.alice.walletLots.find((l) => l.topupId === t._id).available = 1000;
  await finance.completeAllocation(r._id, 0, null, { amount: 4000, successAt: Date.now() });
  assert.equal(store().refunds[r._id].walletRecoverPending, true);
  assert.equal(store().users.alice.balance, 10000);
  assert.equal(store().topups[t._id].refundedAmount, 4000);
});
