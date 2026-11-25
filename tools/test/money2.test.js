// fix/money2 回归：退款失败终态与店主结案（重试 / 线下已退 / 撤销）、队列退避、充值冻结撤销、
// 店员单笔/单订单/当日累计限额、晚到付款按方式记账、旧格式余额、流水分页汇总、逐笔资金核对与首页告警、接口权限。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Module = require('module');
const path = require('path');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest); };
const load = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './fulfillment' && parent && /lib\/orders\.js$/.test(parent.filename)) return { providerReady: async () => ({ ready: true }) };
  return load.call(this, req, parent, ...rest);
};
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const { C, cnDayStart, cnDate } = require(path.join(API_DIR, 'lib/common.js'));
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const changes = require(path.join(API_DIR, 'lib/changes.js'));
const api = require(API_DIR);
const rawCreateOrder = orders.createOrder;
orders.createOrder = async (openid, p = {}) => rawCreateOrder(openid, p.quoteToken !== undefined ? p : { ...p, quoteToken: (await orders.checkoutQuote(openid, p).catch(() => ({}))).quoteToken || '' });

// ---------- 可控的微信退款替身：reject 返回 { code, msg } 即模拟微信拒绝；未受理的退款号查询为 REFUNDNOTEXIST ----------
const wxPay = mock.cloudPay;
const original = { refund: wxPay.refund, queryRefund: wxPay.queryRefund, refundQuery: wxPay.refundQuery };
let reject = null;
let queryOverride = null;
const statuses = () => mock.__state.refundStatuses;
function installWx() {
  reject = null; queryOverride = null;
  wxPay.refund = async (p) => {
    mock.__state.payCalls.push({ refund: p });
    const r = typeof reject === 'function' ? reject(p) : reject;
    if (r) return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: r.code, errCodeDes: r.msg };
    if (!statuses().has(p.outRefundNo)) statuses().set(p.outRefundNo, 'SUCCESS');
    return { returnCode: 'SUCCESS', resultCode: 'SUCCESS' };
  };
  wxPay.queryRefund = async (p) => {
    const o = queryOverride && queryOverride(p); if (o) return o;
    return statuses().has(p.outRefundNo) ? { returnCode: 'SUCCESS', resultCode: 'SUCCESS', refund_status_0: statuses().get(p.outRefundNo) }
      : { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'REFUNDNOTEXIST', errCodeDes: '退款不存在' };
  };
  wxPay.refundQuery = (p) => wxPay.queryRefund(p);
}
const refundCalls = () => mock.__state.payCalls.filter((c) => c.refund);
const store = () => mock.__store();
const ledgers = () => Object.values(store().ledger || {});
async function put(coll, id, data) { await C(coll).doc(id).set({ data }); }
const saved = { limit: shop.STAFF_REFUND_LIMIT, daily: shop.STAFF_DAILY_REFUND_LIMIT };
async function setup() {
  mock.__reset(); installWx();
  shop.MCH_ID = ''; shop.MOCK_PAY = true; shop.STAFF_REFUND_LIMIT = saved.limit; shop.STAFF_DAILY_REFUND_LIMIT = saved.daily;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', { name: '卷', onSale: true, dinein: true, pickup: true, delivery: true, skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }] });
  await put('settings', 'shop', { rechargeOpen: true, topupTiers: [10000], memberLevels: [], latitude: 30, longitude: 120, deliveryTiers: [{ maxM: 5000, fee: 500 }], deliveryMaxM: 5000 });
}
test.beforeEach(setup);
test.after(() => { Object.assign(wxPay, original); shop.STAFF_REFUND_LIMIT = saved.limit; shop.STAFF_DAILY_REFUND_LIMIT = saved.daily; });

const live = () => { shop.MCH_ID = 'merchant'; shop.MOCK_PAY = false; };
const create = (qty = 1) => orders.createOrder('alice', { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty }] });
/** 正式模式下单并经微信查单入账。 */
async function livePaid(qty = 1) {
  live(); const o = await create(qty); await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id); await finance.verifyPayment(o._id); return store().orders[o._id];
}
async function mockPaid(qty = 1) { const o = await create(qty); await finance.payOrder('alice', { id: o._id }); return store().orders[o._id]; }
const lineOf = (o) => o.items[0].lineId;
/** 让第一次提交被微信确定性拒绝，得到 failed 终态的退款。 */
async function failedRefund(o, qty = 1, requestId = 'fail') {
  reject = { code: 'USER_ACCOUNT_ABNORMAL', msg: '退款请求失败，用户账户异常' };
  const r = await finance.refundOrder('boss', { id: o._id, items: [{ lineId: lineOf(o), qty }], requestId });
  reject = null; return r;
}
const leaseFree = (id) => !(store().refunds[id].processingUntil > Date.now());

// ---------- RM1：失败终态与原因 ----------
test('微信确定性拒绝退款：进入 failed 终态并记录错误码与原因，订单保持资金锁，定时任务不再重提', async () => {
  const o = await livePaid(2);
  const r = await failedRefund(o);
  assert.equal(r.status, 'failed');
  const doc = store().refunds[r._id];
  assert.equal(doc.lastError.code, 'USER_ACCOUNT_ABNORMAL'); assert.match(doc.error, /账户异常/);
  assert.equal(doc.allocations[0].status, 'failed'); assert.equal(doc.allocations[0].errCode, 'USER_ACCOUNT_ABNORMAL');
  assert.equal(store().orders[o._id].pendingRefundId, r._id); assert.equal(store().orders[o._id].financialLock, true);
  assert.equal(store().payments[o._id].reservedRefundAmount, 1200, '失败前预留额度保持，防止另一笔退款超额');
  await assert.rejects(finance.refundOrder('boss', { id: o._id, items: [{ lineId: lineOf(o), qty: 1 }], requestId: 'other' }), /进行中/);
  const before = refundCalls().length;
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  assert.equal(refundCalls().length, before, 'failed 终态不在维护队列里');
  assert.ok(Object.values(store().errors || {}).some((e) => e.scope === 'refund' && e.refId === r._id), '失败写入 errors 记录');
});

test('RM2：暂时失败按退避推迟，连续 5 次标记需要关注；未到期的退款不被维护队列重提', async () => {
  const o = await livePaid();
  reject = { code: 'SYSTEMERROR', msg: '系统繁忙' };
  const r = await finance.refundOrder('boss', { id: o._id, items: [{ lineId: lineOf(o), qty: 1 }], requestId: 't' });
  assert.equal(r.status, 'processing'); assert.equal(r.checkFails, 1); assert.equal(r.needsAttention, false);
  for (let i = 0; i < 4; i++) await finance.processRefund(r._id);
  const doc = store().refunds[r._id];
  assert.equal(doc.checkFails, 5); assert.equal(doc.needsAttention, true);
  assert.ok(doc.nextCheckAt > Date.now() + 10 * 60e3, '第 5 次失败后推迟 16 分钟');
  assert.deepEqual([1, 2, 3, 4].map(finance.backoff), [0, 120e3, 240e3, 480e3]);
  assert.equal(finance.backoff(30), 6 * 3600e3, '退避最长 6 小时');
  const before = refundCalls().length;
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  assert.equal(refundCalls().length, before, '未到 nextCheckAt 不重提');
  const issues = await finance.refundIssues('staff');
  assert.deepEqual(issues.refunds.map((x) => x._id), [r._id]);
  reject = null; store().refunds[r._id].nextCheckAt = Date.now() - 1;
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  assert.equal(store().refunds[r._id].status, 'success'); assert.equal(store().refunds[r._id].needsAttention, false);
});

test('RM2：维护队列按 nextCheckAt 取到期退款，卡住的退款不会饿死后面的', async () => {
  const o = await livePaid(3);
  const r = await finance.refundOrder('boss', { id: o._id, items: [{ lineId: lineOf(o), qty: 1 }], requestId: 'q' });
  assert.equal(r.status, 'success');
  // 造 25 笔已退避到未来的处理中退款
  for (let i = 0; i < 25; i++) await put('refunds', 'stuck' + i, { status: 'processing', nextCheckAt: Date.now() + 3600e3, createdAt: i, allocations: [], mock: false });
  const o2 = await livePaid();
  statuses().clear();
  queryOverride = () => ({ returnCode: 'SUCCESS', resultCode: 'SUCCESS', refund_status_0: 'PROCESSING' });
  const r2 = await finance.refundOrder('boss', { id: o2._id, items: [{ lineId: lineOf(o2), qty: 1 }], requestId: 'q2' });
  assert.equal(r2.status, 'processing');
  queryOverride = null; store().refunds[r2._id].nextCheckAt = Date.now() - 1;
  const out = await finance.maintenance({ deadline: Date.now() + 40e3 });
  assert.equal(out.refundsChecked, 1, '只处理到期的那一笔');
  assert.equal(store().refunds[r2._id].status, 'success');
});

// ---------- RM1/RM5：店主结案 ----------
test('结案·重试：换新退款号重新提交，旧号记入 previousRefundNos，成功后订单解锁并记账', async () => {
  const o = await livePaid(2);
  const r = await failedRefund(o);
  const oldNo = store().refunds[r._id].allocations[0].refundNo;
  const done = await finance.resolveRefund('boss', { id: r._id, action: 'retry' });
  assert.equal(done.status, 'success');
  const a = store().refunds[r._id].allocations[0];
  assert.notEqual(a.refundNo, oldNo); assert.deepEqual(a.previousRefundNos, [oldNo]); assert.equal(a.attempt, 1);
  const order = store().orders[o._id];
  assert.equal(order.pendingRefundId, ''); assert.equal(order.financialLock, false); assert.equal(order.refundAmount, 1200);
  assert.equal(store().payments[o._id].refundedAmount, 1200); assert.equal(store().payments[o._id].reservedRefundAmount, 0);
  assert.equal(ledgers().filter((l) => l.type === 'refund').length, 1);
  const again = await finance.resolveRefund('boss', { id: r._id, action: 'retry' });
  assert.equal(again.status, 'success', '已结束的退款再次结案直接返回');
  assert.equal(ledgers().filter((l) => l.type === 'refund').length, 1, '重复结案不重复记账');
});

test('结案·线下已退：必须填写说明；落账标 offline，现金流记退出，订单照常完成退款并返库', async () => {
  const o = await livePaid(1);
  const r = await failedRefund(o);
  await assert.rejects(finance.resolveRefund('boss', { id: r._id, action: 'offline', note: '' }), /结案说明/);
  await assert.rejects(finance.resolveRefund('boss', { id: r._id, action: 'bogus', note: '随便' }), /重试、线下已退或撤销/);
  const done = await finance.resolveRefund('boss', { id: r._id, action: 'offline', note: '微信转账 凭证123' });
  assert.equal(done.status, 'success'); assert.equal(done.resolution, 'offline'); assert.equal(done.resolutionNote, '微信转账 凭证123');
  const l = ledgers().filter((x) => x.type === 'refund');
  assert.equal(l.length, 1); assert.equal(l[0].offline, true); assert.equal(l[0].paymentMethod, 'offline'); assert.equal(l[0].cashDelta, -1200);
  assert.equal(l[0].operator, 'boss'); assert.match(l[0].note, /线下已退/);
  assert.equal(store().orders[o._id].status, 'refunded'); assert.equal(store().orders[o._id].financialLock, false);
  assert.equal(store().products.p.skus[0].stock, 30, '未制作商品返库');
  const before = refundCalls().length;
  await finance.resolveRefund('boss', { id: r._id, action: 'offline', note: '再点一次' });
  assert.equal(refundCalls().length, before); assert.equal(ledgers().filter((x) => x.type === 'refund').length, 1);
  const rec = await finance.fundsReconcile('boss', { day: cnDayStart() });
  assert.equal(rec.anomalyCount, 0, '线下已退的现金流水能对上退款分配：' + JSON.stringify(rec.anomalies));
});

test('结案·撤销：释放预留额度和店员累计、解锁订单，之后可以重新发起退款', async () => {
  shop.STAFF_REFUND_LIMIT = 5000; shop.STAFF_DAILY_REFUND_LIMIT = 5000;
  const o = await livePaid(2);
  reject = { code: 'PARAM_ERROR', msg: '参数错误' };
  const r = await finance.refundOrder('staff', { id: o._id, items: [{ lineId: lineOf(o), qty: 1 }], requestId: 'c' });
  reject = null;
  assert.equal(r.status, 'failed'); assert.equal(store().orders[o._id].opRefundTotal, 1200);
  const dayId = store().refunds[r._id].staffCharge.dayId; assert.equal(store().counters[dayId].amount, 1200);
  await assert.rejects(finance.resolveRefund('staff', { id: r._id, action: 'cancel', note: '顾客不退了' }), /店主/);
  await assert.rejects(finance.resolveRefund('alice', { id: r._id, action: 'cancel', note: '顾客不退了' }), /店主/);
  const done = await finance.resolveRefund('boss', { id: r._id, action: 'cancel', note: '顾客不退了' });
  assert.equal(done.status, 'cancelled'); assert.equal(done.resolution, 'cancel');
  assert.equal(store().payments[o._id].reservedRefundAmount, 0);
  assert.equal(store().orders[o._id].pendingRefundId, ''); assert.equal(store().orders[o._id].financialLock, false);
  assert.equal(store().orders[o._id].opRefundTotal, 0); assert.equal(store().counters[dayId].amount, 0);
  assert.equal(store().orders[o._id].refundAmount || 0, 0); assert.equal(store().products.p.skus[0].stock, 28, '撤销不返库');
  assert.equal(ledgers().filter((l) => l.type === 'refund').length, 0);
  const r2 = await finance.refundOrder('staff', { id: o._id, items: [{ lineId: lineOf(o), qty: 2 }], requestId: 'c2' });
  assert.equal(r2.status, 'success'); assert.equal(store().orders[o._id].status, 'refunded');
});

test('结案前先向微信核对：微信其实已成功则直接按成功落账，不会撤销也不会再退一次', async () => {
  const o = await livePaid();
  const r = await failedRefund(o);
  statuses().set(store().refunds[r._id].allocations[0].refundNo, 'SUCCESS');
  const before = refundCalls().length;
  const done = await finance.resolveRefund('boss', { id: r._id, action: 'cancel', note: '想撤销' });
  assert.equal(done.status, 'success'); assert.equal(refundCalls().length, before);
  assert.equal(store().orders[o._id].refundAmount, 1200); assert.equal(ledgers().filter((l) => l.type === 'refund').length, 1);
});

test('结案前核对：微信处理中或查不清时拒绝结案；CHANGE 只能线下已退', async () => {
  const o = await livePaid();
  const r = await failedRefund(o);
  const no = store().refunds[r._id].allocations[0].refundNo;
  statuses().set(no, 'PROCESSING');
  for (const action of ['retry', 'offline', 'cancel']) await assert.rejects(finance.resolveRefund('boss', { id: r._id, action, note: '说明一下' }), /仍在处理/);
  statuses().delete(no);
  queryOverride = () => ({ returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'SYSTEMERROR', errCodeDes: '系统繁忙' });
  await assert.rejects(finance.resolveRefund('boss', { id: r._id, action: 'cancel', note: '说明一下' }), /查不到/);
  queryOverride = null;
  statuses().set(no, 'CHANGE');
  await assert.rejects(finance.resolveRefund('boss', { id: r._id, action: 'retry' }), /CHANGE/);
  await assert.rejects(finance.resolveRefund('boss', { id: r._id, action: 'cancel', note: '说明一下' }), /CHANGE/);
  assert.ok(leaseFree(r._id), '拒绝结案后归还租约');
  const done = await finance.resolveRefund('boss', { id: r._id, action: 'offline', note: '商户平台已处理' });
  assert.equal(done.status, 'success'); assert.equal(store().refunds[r._id].allocations[0].status, 'offline');
});

test('微信退款进入 CHANGE（银行卡异常）时退款进入 failed 终态，原因提示到商户平台处理', async () => {
  const o = await livePaid();
  queryOverride = (p) => (statuses().has(p.outRefundNo) ? { returnCode: 'SUCCESS', resultCode: 'SUCCESS', refund_status_0: 'CHANGE' } : null);
  const r = await finance.refundOrder('boss', { id: o._id, items: [{ lineId: lineOf(o), qty: 1 }], requestId: 'chg' });
  assert.equal(r.status, 'failed'); assert.equal(r.errCode, 'CHANGE'); assert.match(r.error, /商户平台/);
});

test('晚到付款的自动退款不能撤销，只能线下已退；线下已退后不再自动重退', async () => {
  live(); const o = await create(); await finance.payOrder('alice', { id: o._id });
  await orders.cancelOrder('alice', { id: o._id });
  assert.equal(store().orders[o._id].status, 'cancelled');
  reject = { code: 'USER_ACCOUNT_ABNORMAL', msg: '账户异常' };
  mock.__state.paidOrders.add(o._id); await finance.verifyPayment(o._id);
  reject = null;
  const lateId = 'L' + crypto.createHash('sha256').update(o._id).digest('hex').slice(0, 28);
  assert.equal(store().refunds[lateId].status, 'failed');
  const late = ledgers().find((l) => l._id === 'late-payment-' + o._id);
  assert.equal(late.type, 'payment'); assert.equal(late.cashDelta, o.total, 'RM9：晚到微信付款记现金流入');
  await assert.rejects(finance.resolveRefund('boss', { id: lateId, action: 'cancel', note: '不想退' }), /必须退回/);
  await finance.resolveRefund('boss', { id: lateId, action: 'offline', note: '已转账' });
  assert.equal(store().payments[o._id].automaticRefundRequired, false);
  const before = refundCalls().length;
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  assert.equal(refundCalls().length, before);
});

test('结案与定时任务并发：退款正被处理（租约未过期）时拒绝结案；两次并发结案只生效一次', async () => {
  const o = await livePaid(2);
  const r = await failedRefund(o);
  store().refunds[r._id].processingUntil = Date.now() + 30e3; store().refunds[r._id].processingToken = 'maintenance';
  await assert.rejects(finance.resolveRefund('boss', { id: r._id, action: 'cancel', note: '撤销一下' }), /正在处理中/);
  store().refunds[r._id].processingUntil = 0;
  const results = await Promise.allSettled([
    finance.resolveRefund('boss', { id: r._id, action: 'offline', note: '线下已转' }),
    finance.resolveRefund('boss', { id: r._id, action: 'cancel', note: '撤销一下' }),
    finance.resolveRefund('boss', { id: r._id, action: 'retry' })]);
  const final = store().refunds[r._id];
  assert.ok(['success', 'cancelled'].includes(final.status), final.status);
  assert.ok(results.some((x) => x.status === 'fulfilled'));
  const refundRows = ledgers().filter((l) => l.type === 'refund');
  assert.ok(refundRows.length <= 1, '最多记一笔退款');
  const p = store().payments[o._id];
  assert.equal(p.reservedRefundAmount, 0); assert.ok(p.refundedAmount <= 1200);
  if (final.status === 'cancelled') assert.equal(refundRows.length, 0);
  assert.equal(store().orders[o._id].financialLock, false);
});

test('维护任务不能在结案进行中重提：结案占用租约期间 processRefund 直接跳过', async () => {
  const o = await livePaid();
  reject = { code: 'SYSTEMERROR', msg: '繁忙' };
  const r = await finance.refundOrder('boss', { id: o._id, items: [{ lineId: lineOf(o), qty: 1 }], requestId: 'lease' });
  assert.equal(r.status, 'processing');
  // 模拟结案中：在 resolveRefund 第一次查询微信时，定时任务并发跑 processRefund
  let raced = 0; const realQuery = wxPay.queryRefund;
  wxPay.queryRefund = async (p) => { if (!raced++) { reject = null; await finance.processRefund(r._id); } return realQuery(p); };
  const before = refundCalls().length;
  const done = await finance.resolveRefund('boss', { id: r._id, action: 'cancel', note: '撤销一下' });
  assert.equal(raced > 0, true);
  assert.equal(refundCalls().length, before, '结案期间定时任务没有向微信提交');
  assert.equal(done.status, 'cancelled');
});

// ---------- RM5：充值本金退款失败可撤销解冻 ----------
test('充值本金退款失败后撤销：冻结余额退回原批次，充值单可再次退款，余额对账无差异', async () => {
  live();
  const t = await finance.createTopup('alice', { amount: 10000, requestId: 'tp' });
  await finance.payTopup('alice', { id: t._id }); mock.__state.paidOrders.add(t._id); await finance.confirmTopup('alice', { id: t._id });
  assert.equal((await finance.wallet('alice')).balance, 10000);
  reject = { code: 'USER_ACCOUNT_ABNORMAL', msg: '账户异常' };
  const r = await finance.refundTopup('boss', { id: t._id, amount: 4000, requestId: 'tr' });
  reject = null;
  assert.equal(r.status, 'failed');
  assert.equal(store().users.alice.frozenBalance, 4000); assert.equal(store().topups[t._id].pendingRefundAmount, 4000);
  await assert.rejects(finance.refundTopup('boss', { id: t._id, amount: 1000, requestId: 'tr2' }), /状态不支持/);
  await finance.resolveRefund('boss', { id: r._id, action: 'cancel', note: '顾客改为继续使用' });
  const u = store().users.alice;
  assert.equal(u.frozenBalance, 0); assert.equal(u.balance, 10000); assert.deepEqual(u.walletFrozenLots, []);
  assert.equal(u.walletLots.find((l) => l.topupId === t._id).available, 10000);
  assert.equal(store().topups[t._id].pendingRefundAmount, 0); assert.equal(store().payments[t._id].reservedRefundAmount, 0);
  assert.equal((await finance.wallet('alice')).availableBalance, 10000);
  assert.equal((await finance.walletReconcile('boss')).differences.length, 0);
  const ok = await finance.refundTopup('boss', { id: t._id, amount: 4000, requestId: 'tr3' });
  assert.equal(ok.status, 'success'); assert.equal(store().users.alice.balance, 6000);
});

test('充值本金退款失败后线下已退：扣回冻结余额，充值单记已退', async () => {
  live();
  const t = await finance.createTopup('alice', { amount: 10000, requestId: 'tp' });
  await finance.payTopup('alice', { id: t._id }); mock.__state.paidOrders.add(t._id); await finance.confirmTopup('alice', { id: t._id });
  reject = { code: 'USER_ACCOUNT_ABNORMAL', msg: '账户异常' };
  const r = await finance.refundTopup('boss', { id: t._id, amount: 10000, requestId: 'tr' });
  reject = null;
  await finance.resolveRefund('boss', { id: r._id, action: 'offline', note: '银行转账已退' });
  const u = store().users.alice;
  assert.equal(u.balance, 0); assert.equal(u.frozenBalance, 0);
  assert.equal(store().topups[t._id].status, 'refunded'); assert.equal(store().topups[t._id].refundedAmount, 10000);
  assert.equal((await finance.walletReconcile('boss')).differences.length, 0);
});

// ---------- 改单退差价失败可撤销 ----------
test('改单退差价失败后撤销：改单作废、暂占库存返还、订单解锁并恢复原内容', async () => {
  const o = await livePaid(3);
  reject = { code: 'USER_ACCOUNT_ABNORMAL', msg: '账户异常' };
  const c = await changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 1 }], requestId: 'chg' });
  reject = null;
  assert.equal(c.status, 'refunding');
  const r = store().refunds[c.refundId]; assert.equal(r.status, 'failed');
  await finance.resolveRefund('boss', { id: c.refundId, action: 'cancel', note: '改单作废' });
  assert.equal(store().order_changes[c._id].status, 'cancelled');
  const order = store().orders[o._id];
  assert.equal(order.pendingChangeId, ''); assert.equal(order.financialLock, false); assert.equal(order.items[0].qty, 3);
  assert.equal(store().products.p.skus[0].stock, 27);
  assert.equal(store().payments[o._id].reservedRefundAmount, 0);
});

// ---------- RM3：店员限额 ----------
test('RM3：店员单笔超限 NEED_OWNER；同一订单拆单累计、当日跨订单累计都会拦下；店主不受限', async () => {
  shop.STAFF_REFUND_LIMIT = 2000; shop.STAFF_DAILY_REFUND_LIMIT = 3000;
  const a = await mockPaid(3); const b = await mockPaid(3);
  await assert.rejects(finance.refundOrder('staff', { id: a._id, items: [{ lineId: lineOf(a), qty: 2 }], requestId: 's1' }), (e) => e.code === 'NEED_OWNER' && /单笔/.test(e.message));
  assert.equal(store().orders[a._id].pendingRefundId || '', '', 'NEED_OWNER 不留下进行中的退款');
  await finance.refundOrder('staff', { id: a._id, items: [{ lineId: lineOf(a), qty: 1 }], requestId: 's2' });
  await assert.rejects(finance.refundOrder('staff', { id: a._id, items: [{ lineId: lineOf(a), qty: 1 }], requestId: 's3' }), (e) => e.code === 'NEED_OWNER' && /本单/.test(e.message));
  await finance.refundOrder('staff', { id: b._id, items: [{ lineId: lineOf(b), qty: 1 }], requestId: 's4' });
  await assert.rejects(finance.refundOrder('staff', { id: b._id, items: [{ lineId: lineOf(b), qty: 1 }], requestId: 's5' }), (e) => e.code === 'NEED_OWNER');
  const c = await mockPaid(1);
  await assert.rejects(finance.refundOrder('staff', { id: c._id, items: [{ lineId: lineOf(c), qty: 1 }], requestId: 's6' }), (e) => e.code === 'NEED_OWNER' && /今日/.test(e.message));
  const owner = await finance.refundOrder('boss', { id: a._id, items: [{ lineId: lineOf(a), qty: 2 }], requestId: 'o1' });
  assert.equal(owner.status, 'success'); assert.equal(owner.staffCharge, null);
  // 重复同一请求号是幂等返回，不再累计
  const again = await finance.refundOrder('staff', { id: a._id, items: [{ lineId: lineOf(a), qty: 1 }], requestId: 's2' });
  assert.equal(again.status, 'success');
  const dayId = 'staff-refund-' + cnDate() + '-' + crypto.createHash('sha256').update('staff').digest('hex').slice(0, 16);
  assert.equal(store().counters[dayId].amount, 2400);
});

test('RM3：并发的店员退款在事务里串行累计，当日总额不会超过上限', async () => {
  shop.STAFF_REFUND_LIMIT = 2000; shop.STAFF_DAILY_REFUND_LIMIT = 2400;
  const list = []; for (let i = 0; i < 3; i++) list.push(await mockPaid(1));
  const results = await Promise.allSettled(list.map((o, i) => finance.refundOrder('staff', { id: o._id, items: [{ lineId: lineOf(o), qty: 1 }], requestId: 'p' + i })));
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 2);
  assert.equal(results.filter((x) => x.status === 'rejected' && x.reason.code === 'NEED_OWNER').length, 1);
});

test('RM3：改单退差价也计入店员累计（不能用多次改单绕过），超限返回 NEED_OWNER', async () => {
  shop.STAFF_REFUND_LIMIT = 2000; shop.STAFF_DAILY_REFUND_LIMIT = 10000;
  const o = await mockPaid(4);
  const c1 = await changes.createOrderChange('staff', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 3 }], requestId: 'c1' });
  assert.equal(store().order_changes[c1._id].status, 'applied');
  assert.equal(store().orders[o._id].opRefundTotal, 1200);
  await assert.rejects(changes.createOrderChange('staff', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 2 }], requestId: 'c2' }), (e) => e.code === 'NEED_OWNER');
  assert.equal(store().orders[o._id].pendingChangeId || '', '');
  const c3 = await changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 2 }], requestId: 'c3' });
  assert.equal(store().order_changes[c3._id].status, 'applied');
});

// ---------- RM9：晚到付款按付款方式记账 ----------
test('RM9：余额付款在订单取消后才生效，按余额扣减记账（不记现金），自动退回余额且对账一致', async () => {
  const t = await finance.createTopup('alice', { amount: 10000, requestId: 'tp' }); await finance.payTopup('alice', { id: t._id });
  const o = await create(1);
  // 余额已预占、生效事务中断（读订单失败），随后订单被取消
  mock.__state.getHook = (coll) => (coll === 'orders' && store().payments[o._id] && store().payments[o._id].status === 'balance_reserved' ? new Error('网络抖动') : null);
  await assert.rejects(finance.payOrder('alice', { id: o._id, method: 'balance' }), /网络抖动/);
  mock.__state.getHook = null;
  assert.equal(store().payments[o._id].status, 'balance_reserved'); assert.equal(store().users.alice.balance, 8800);
  store().orders[o._id].status = 'cancelled';
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  const late = ledgers().find((l) => l._id === 'late-payment-' + o._id);
  assert.equal(late.type, 'balance_consume'); assert.equal(late.cashDelta, 0); assert.equal(late.walletDelta, -1200); assert.equal(late.paymentMethod, 'balance');
  assert.equal(store().users.alice.balance, 10000, '自动原路退回余额');
  assert.equal((await finance.walletReconcile('boss')).differences.length, 0);
  assert.equal(store().orders[o._id].status, 'cancelled');
});

test('RM9：模拟环境的晚到微信付款不记现金流', async () => {
  const o = await create(1);
  await orders.cancelOrder('alice', { id: o._id });
  await finance.markPaymentPaid(o._id, 'MOCK');
  const late = ledgers().find((l) => l._id === 'late-payment-' + o._id);
  assert.equal(late.cashDelta, 0); assert.equal(late.mock, true);
});

// ---------- RM14：旧格式余额 ----------
test('RM14：没有充值批次的旧余额不能用于正式订单，对账单独列出；店主调减优先扣旧余额', async () => {
  live();
  await put('users', 'bob', { role: 'customer', balance: 500 });
  const w = await finance.wallet('bob');
  assert.equal(w.availableBalance, 0); assert.equal(w.testBalance, 500);
  const rec = await finance.walletReconcile('boss');
  assert.deepEqual(rec.legacy.filter((x) => x.openid === 'bob'), [{ openid: 'bob', amount: 500 }]);
  await finance.adjustBalance('boss', { openid: 'bob', delta: 800, reason: '补正式余额', requestId: 'a1' });
  await finance.adjustBalance('boss', { openid: 'bob', delta: -500, reason: '核销旧余额', requestId: 'a2' });
  const u = store().users.bob;
  assert.equal(u.balance, 800);
  assert.equal(u.walletLots.filter((l) => !l.legacy).reduce((s, l) => s + l.available, 0), 800, '正式余额未被扣');
  assert.equal((await finance.wallet('bob')).availableBalance, 800);
  const after = await finance.walletReconcile('boss');
  assert.equal(after.legacy.filter((x) => x.openid === 'bob').length, 0);
  await assert.rejects(finance.adjustBalance('staff', { openid: 'bob', delta: 1, reason: 'x' }), /店主/);
});

// ---------- RC1：流水分页与汇总 ----------
test('RC1：资金流水按时间段分页，汇总覆盖整个时间段；排除模拟流水；日期范围校验；仅店主', async () => {
  const base = Date.now() - 3600e3;
  for (let i = 0; i < 25; i++) await put('ledger', 'L' + String(i).padStart(2, '0'), { createdAt: base + i * 1000, openid: 'alice', type: 'payment', amount: 100, cashDelta: 100, walletDelta: 0, salesDelta: 100, mock: false });
  await put('ledger', 'M1', { createdAt: base, openid: 'alice', type: 'payment', amount: 999, cashDelta: 999, walletDelta: 0, salesDelta: 0, mock: true });
  await put('ledger', 'OLD', { createdAt: base - 30 * 86400e3, openid: 'alice', type: 'payment', amount: 7, cashDelta: 7, mock: false });
  const p0 = await finance.financeLedger('boss', { pageSize: 10, includeMock: false });
  assert.equal(p0.ledger.length, 10); assert.equal(p0.hasMore, true); assert.equal(p0.defaultRange, true);
  assert.equal(p0.ledger[0]._id, 'L24', '按时间倒序');
  assert.equal(p0.summary.cash, 2500, '汇总覆盖整个时间段、排除模拟、排除 7 天前');
  const p2 = await finance.financeLedger('boss', { pageSize: 10, page: 2, includeMock: false });
  assert.equal(p2.ledger.length, 5); assert.equal(p2.hasMore, false);
  const withMock = await finance.financeLedger('boss', { pageSize: 10 });
  assert.equal(withMock.summary.cash, 3499);
  const wide = await finance.financeLedger('boss', { from: base - 31 * 86400e3, to: Date.now() + 1, pageSize: 100, includeMock: false });
  assert.equal(wide.summary.cash, 2507); assert.equal(wide.ledger.length, 26);
  await assert.rejects(finance.financeLedger('boss', { from: 1, to: 100 * 86400e3 }), /最多查询/);
  await assert.rejects(finance.financeLedger('boss', { from: Date.now(), to: Date.now() - 1000 }), /晚于/);
  await assert.rejects(finance.financeLedger('staff', {}), /店主/);
  assert.deepEqual(p0.users.map((u) => u._id), ['alice'], '只返回本页涉及的顾客');
});

// ---------- RM8：逐笔资金核对与首页告警 ----------
test('RM8：逐笔资金核对正常一天无异常；漏记、金额不符、孤立现金流水都能发现', async () => {
  const o = await livePaid(2);
  await finance.refundOrder('boss', { id: o._id, items: [{ lineId: lineOf(o), qty: 1 }], requestId: 'ok' });
  const day = cnDayStart();
  const clean = await finance.fundsReconcile('boss', { day });
  assert.equal(clean.anomalyCount, 0, JSON.stringify(clean.anomalies));
  assert.equal(clean.checked.payments, 1); assert.equal(clean.checked.refunds, 1); assert.equal(clean.checked.cashLedger, 2);
  assert.equal(store().counters['funds-reconcile'].day, cnDate(day));
  store().ledger['payment-' + o._id].cashDelta = 1;
  await put('ledger', 'orphan', { createdAt: Date.now(), cashDelta: 300, paymentId: 'nope', mock: false });
  const refundLedger = ledgers().find((l) => l.type === 'refund'); delete store().ledger[refundLedger._id];
  const bad = await finance.fundsReconcile('boss', { day });
  const kinds = bad.anomalies.map((a) => a.kind);
  for (const k of ['payment_amount_mismatch', 'ledger_without_payment', 'refund_missing_ledger']) assert.ok(kinds.includes(k), k + ' 未报出：' + kinds);
  const alerts = await finance.fundsAlerts();
  assert.equal(alerts.reconcileAnomalies, bad.anomalyCount); assert.match(alerts.text, /对账 \d+ 项差异/);
  await assert.rejects(finance.fundsReconcile('staff', { day }), /店主/);
  await assert.rejects(finance.fundsReconcile('boss', { day: 'abc' }), /日期无效/);
  await assert.rejects(finance.fundsReconcile('boss', { day: Date.now() + 86400e3 }), /日期无效/);
});

test('RM8：模拟交易不参与逐笔核对；定时维护每天自动核对前一天一次', async () => {
  const o = await mockPaid(1);
  await finance.refundOrder('boss', { id: o._id, items: [{ lineId: lineOf(o), qty: 1 }], requestId: 'm' });
  const r = await finance.fundsReconcile('boss', { day: cnDayStart() });
  assert.equal(r.anomalyCount, 0); assert.equal(r.checked.payments, 0); assert.equal(r.checked.cashLedger, 0);
  delete store().counters['funds-reconcile'];
  const out = await finance.maintenance({ deadline: Date.now() + 40e3 });
  assert.equal(out.funds.day, cnDate(cnDayStart() - 86400e3));
  const at = store().counters['funds-reconcile'].at;
  const again = await finance.maintenance({ deadline: Date.now() + 40e3 });
  assert.equal(again.funds, undefined, '同一天不重复核对'); assert.equal(store().counters['funds-reconcile'].at, at);
});

test('首页资金告警：失败待结案、需关注、查单不一致（落库）、余额差异与旧余额都计入告警文字', async () => {
  let a = await finance.fundsAlerts();
  assert.equal(a.count, 0); assert.equal(a.text, '');
  const o = await livePaid(2);
  await failedRefund(o);
  const o2 = await livePaid(1);
  reject = { code: 'SYSTEMERROR', msg: '繁忙' };
  const r2 = await finance.refundOrder('boss', { id: o2._id, items: [{ lineId: lineOf(o2), qty: 1 }], requestId: 'att' });
  reject = null; store().refunds[r2._id].needsAttention = true;
  const o3 = await create(1); await finance.payOrder('alice', { id: o3._id });
  mock.__state.paidOrders.add(o3._id); mock.__state.paidAmounts.set(o3._id, 1);
  await assert.rejects(finance.verifyPayment(o3._id), /不一致/);
  assert.ok(store().payments[o3._id].verifyErrorAt > 0, '查单不一致落库');
  await put('users', 'bob', { role: 'customer', balance: 300 });
  await finance.walletReconcile('boss');
  a = await finance.fundsAlerts();
  assert.equal(a.failedRefunds, 1); assert.equal(a.attentionRefunds, 1); assert.equal(a.verifyErrors, 1); assert.equal(a.legacyBalances, 1);
  for (const w of ['退款失败待结案', '长时间未完成', '不一致', '旧格式余额']) assert.ok(a.text.includes(w), w + ' 不在：' + a.text);
  const issues = await finance.refundIssues('staff');
  assert.equal(issues.refunds.length, 2);
  assert.ok(issues.refunds.every((r) => !('operator' in r) && !('openid' in r)), '列表不含操作人与顾客 openid');
  await assert.rejects(finance.refundIssues('alice'), /管理权限/);
});

// ---------- 接口暴露与权限 ----------
test('接口：resolveRefund / fundsReconcile / fundsAlerts 仅店主；refundIssues 店员可看；顾客均不可调用', async () => {
  const o = await livePaid();
  const r = await failedRefund(o);
  const call = async (openid, action, params = {}) => { mock.__state.openid = openid; return api.main({ action, ...params }, {}); };
  for (const action of ['resolveRefund', 'fundsReconcile', 'fundsAlerts']) {
    const s = await call('staff', action, { id: r._id, action: 'cancel', note: '店员想撤销' });
    assert.equal(s.ok, false); assert.equal(s.code, 403, action);
    const c = await call('alice', action, { id: r._id, action: 'cancel', note: '顾客' });
    assert.equal(c.ok, false); assert.equal(c.code, 403, action);
  }
  assert.equal(store().refunds[r._id].status, 'failed');
  const list = await call('staff', 'refundIssues');
  assert.equal(list.ok, true); assert.equal(list.data.refunds[0]._id, r._id);
  const alerts = await call('boss', 'fundsAlerts');
  assert.equal(alerts.ok, true); assert.equal(alerts.data.failedRefunds, 1);
  const rec = await call('boss', 'fundsReconcile', { day: cnDayStart() });
  assert.equal(rec.ok, true); assert.equal(rec.data.anomalyCount, 0);
  const done = await call('boss', 'resolveRefund', { id: r._id, action: 'cancel', note: '顾客不退了' });
  assert.equal(done.ok, true); assert.equal(done.data.status, 'cancelled');
  const staffBig = await (async () => { shop.STAFF_REFUND_LIMIT = 100; return call('staff', 'refundOrder', { id: o._id, items: [{ lineId: lineOf(o), qty: 1 }], requestId: 'big' }); })();
  assert.equal(staffBig.ok, false); assert.equal(staffBig.code, 'NEED_OWNER');
});
