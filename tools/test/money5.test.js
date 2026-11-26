// fix/money5 回归：评审4（资金，review/r4-money 分支 docs/审计/评审4-资金.md）P2-1、P2-2、P3-1～P3-4。
// 评审复现脚本 评审4-money-复现/refund-bill-day.test.js（跨日到账误报）已改写为下面 P2-2 的正式用例。
const test = require('node:test');
const assert = require('node:assert/strict');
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
const common = require(path.join(API_DIR, 'lib/common.js'));
const { C } = common;
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const pay = require(path.join(API_DIR, 'lib/pay.js'));

const wxPay = mock.cloudPay;
const original = { ...wxPay };
const store = () => mock.__store();
async function put(coll, id, data) { await C(coll).doc(id).set({ data }); }
const realNow = Date.now;
async function setup() {
  Date.now = realNow;
  mock.__reset(); common.resetSecretCache();
  Object.assign(wxPay, original); delete wxPay.downloadBill;
  shop.MCH_ID = ''; shop.MOCK_PAY = true;
  process.env.INTERNAL_KEY = 'test-internal-key';
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', { name: '卷', onSale: true, dinein: true, pickup: true, delivery: true, skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }] });
  await put('settings', 'shop', { rechargeOpen: true, topupTiers: [10000], memberLevels: [], latitude: 30, longitude: 120, deliveryTiers: [{ maxM: 5000, fee: 500 }], deliveryMaxM: 5000 });
}
test.beforeEach(setup);
test.afterEach(() => { Date.now = realNow; delete process.env.INTERNAL_KEY; });

const live = () => { shop.MCH_ID = 'merchant'; shop.MOCK_PAY = false; };
async function createOrder(openid, p) {
  const q = await orders.checkoutQuote(openid, p);
  return orders.createOrder(openid, { ...p, quoteToken: q.quoteToken });
}
const create = (qty = 1) => createOrder('alice', { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty }] });
async function livePaid(qty = 1) {
  live(); mock.__state.openid = 'alice';
  const o = await create(qty); await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id); await finance.verifyPayment(o._id); return store().orders[o._id];
}

// ---------- P3-3：INVALID_REQ_TOO_MUCH 视为暂时性错误，至少 1 分钟后再提交 ----------
test('P3-3 退款被限频（INVALID_REQ_TOO_MUCH）：不进 failed 终态，nextCheckAt ≥ 1 分钟后；之后同号重提成功', async () => {
  const o = await livePaid();
  assert.equal(pay.isTransientRefund('INVALID_REQ_TOO_MUCH'), true);
  assert.equal(pay.isTransientRefund('USER_ACCOUNT_ABNORMAL'), false);
  assert.equal(pay.isTransientRefund('TRADE_OVERDUE'), false);
  let calls = 0;
  wxPay.refund = async (p) => {
    calls++;
    if (calls === 1) return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'INVALID_REQ_TOO_MUCH', errCodeDes: '无效请求过多' };
    return original.refund.call(wxPay, p);
  };
  const t0 = Date.now();
  const r = await finance.refundOrder('boss', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }], requestId: 'toomuch' });
  const f = store().refunds[r.refundId || r._id || r.id] || Object.values(store().refunds)[0];
  assert.equal(f.status, 'processing', '限频不是确定性失败');
  assert.equal(f.allocations[0].errCode, 'INVALID_REQ_TOO_MUCH');
  assert.ok(f.nextCheckAt >= t0 + 60e3, '至少 1 分钟后再提交：' + (f.nextCheckAt - t0));
  const no = f.allocations[0].refundNo;
  Date.now = () => t0 + 61e3;
  await finance.maintenance();
  const done = store().refunds[f._id];
  assert.equal(done.status, 'success');
  assert.equal(done.allocations[0].refundNo, no, '同号重提，不换退款号');
  assert.equal(calls, 2);
});

// ---------- P3-1：对账单返回格式认不出时告警，不当作“当天没有账单” ----------
const wxbill = require(path.join(API_DIR, 'lib/wxbill.js'));
const TRADE_HEAD = '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,应结订单金额,代金券金额,商品名称,商户数据包,手续费,费率,订单金额,费率备注';
test('P3-1 downloadBill：No Bill Exist 才算无账单；账单放在别的键（Buffer/嵌套）也能认出；SUCCESS 但认不出 → 抛错并带键名', async () => {
  live();
  const q = { billDate: '20261125', billType: 'SUCCESS' };
  wxPay.downloadBill = async () => ({ returnCode: 'FAIL', returnMsg: 'No Bill Exist' });
  assert.deepEqual(await pay.downloadBill(q), { text: '', noBill: true });
  wxPay.downloadBill = async () => 'No Bill Exist';
  assert.equal((await pay.downloadBill(q)).noBill, true);
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', data: TRADE_HEAD + '\n' });
  assert.equal((await pay.downloadBill(q)).key, 'data');
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', errMsg: 'ok', fileBuffer: Buffer.from(TRADE_HEAD + '\n') });
  assert.deepEqual(await pay.downloadBill(q), { text: TRADE_HEAD + '\n', key: 'fileBuffer' });
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', result: { billData: Buffer.from(TRADE_HEAD + '\n') } });
  assert.equal((await pay.downloadBill(q)).key, 'result.billData');
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', result: { csv: new Uint8Array(Buffer.from(TRADE_HEAD)) } });
  assert.equal((await pay.downloadBill(q)).key, 'result.csv');
  wxPay.downloadBill = async () => Buffer.from(TRADE_HEAD + '\n');
  assert.equal((await pay.downloadBill(q)).text, TRADE_HEAD + '\n');
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', resultCode: 'SUCCESS', fileId: 'abc', data: '' });
  await assert.rejects(pay.downloadBill(q), (e) => /返回格式无法识别/.test(e.message) && /fileId/.test(e.message) && e.data.unrecognized === true);
  wxPay.downloadBill = async () => ({ returnCode: 'FAIL', returnMsg: '签名错误' });
  await assert.rejects(pay.downloadBill(q), /下载微信对账单失败：签名错误/);
});

test('P3-1 对账：返回 SUCCESS 却认不出账单 → status=error、退避重试、首页告警（不再静默当成没有账单）；认出的键名记进结果', async () => {
  live();
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', fileId: 'x' });
  const r = await wxbill.wechatBillReconcile({ scheduled: true });
  assert.equal(r.status, 'error');
  assert.match(r.error, /返回格式无法识别/);
  assert.ok(r.nextCheckAt > Date.now());
  const err = Object.values(store().errors || {}).find((e) => e.scope === 'wechat-bill');
  assert.match(err.extra, /fileId/);
  const a = await finance.fundsAlerts();
  assert.match(a.text, /微信对账单 .* 未能自动核对（微信对账单返回格式无法识别/);
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', payload: Buffer.from(TRADE_HEAD + '\n') });
  const ok = await wxbill.wechatBillReconcile({ scheduled: true });
  assert.equal(ok.status, 'done');
  assert.deepEqual(ok.billKeys, { trade: 'payload', refund: 'payload' });
});

// ---------- P3-2：统一下单超时后重试，参数（含 timeExpire）与第一次完全一致 ----------
const strip = (c) => { const { nonceStr, ...rest } = c; return rest; };
test('P3-2 统一下单本地超时、微信侧已建单：重试时复用第一次的 timeExpire / IP / 标题，期限不再顺延', async () => {
  live(); mock.__state.openid = 'alice';
  const o = await create();
  const t0 = Date.now();
  let n = 0; let firstExpire = 0;
  mock.__state.payHooks.unifiedOrder = (p) => { n++; if (n === 1) { mock.__state.payCalls.push(p); return new Promise(() => {}); } return null; };
  const saved = pay.PAY_TIMEOUT_MS; pay.PAY_TIMEOUT_MS = 20;
  try {
    await assert.rejects(finance.payOrder('alice', { id: o._id }, { CLIENTIP: '10.0.0.1' }), /超时/);
    const p1 = store().payments[o._id];
    assert.ok(p1.wxOrderParams && p1.wxOrderParams.timeExpire, '第一次发起前存下参数');
    assert.ok(!p1.initiatedAt);
    firstExpire = p1.expireAt;
    Date.now = () => t0 + 3 * 60e3; // 3 分钟后顾客重试，换了网络（IP 不同）
    const r = await finance.payOrder('alice', { id: o._id }, { CLIENTIP: '10.9.9.9' });
    assert.ok(r.payment);
  } finally { pay.PAY_TIMEOUT_MS = saved; }
  const calls = mock.__state.payCalls.filter((c) => c.outTradeNo === o._id && !c.refund);
  assert.equal(calls.length, 2);
  assert.deepEqual(strip(calls[1]), strip(calls[0]), '重入参数与第一次一致（随机串除外）');
  assert.equal(calls[1].spbillCreateIp, '10.0.0.1');
  assert.equal(store().payments[o._id].expireAt, firstExpire, '付款期限没有因重试顺延');
  assert.ok(store().payments[o._id].initiatedAt);
});

test('P3-2 复用参数被微信明确拒绝且查单 ORDERNOTEXIST：清掉存的参数，下次按新期限重新发起；剩余不足 1 分钟不再发起', async () => {
  live(); mock.__state.openid = 'alice';
  const o = await create();
  const t0 = Date.now();
  let n = 0;
  mock.__state.payHooks.unifiedOrder = (p) => {
    n++;
    if (n === 1) return Promise.reject(Object.assign(new Error('微信支付unifiedOrder超时'), { code: 'TIMEOUT' }));
    if (n === 2) { mock.__state.payCalls.push(p); return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'INVALID_REQUEST', errCodeDes: '参数错误' }; }
    return null;
  };
  mock.__state.payHooks.queryOrder = () => ({ returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'ORDERNOTEXIST' });
  await assert.rejects(finance.payOrder('alice', { id: o._id }), /超时/);
  const first = store().payments[o._id].wxOrderParams;
  await assert.rejects(finance.payOrder('alice', { id: o._id }), /发起支付失败/);
  assert.equal(store().payments[o._id].wxOrderParams, null, '微信侧没有这笔单：清掉旧参数');
  Date.now = () => t0 + 60e3;
  const r = await finance.payOrder('alice', { id: o._id });
  assert.ok(r.payment);
  const fresh = store().payments[o._id].wxOrderParams;
  assert.ok(fresh && fresh.timeExpire >= first.timeExpire);
  // 另一单：存的参数只剩不到 1 分钟 → 不再发起
  const o2 = await create();
  mock.__state.payHooks.unifiedOrder = () => Promise.reject(Object.assign(new Error('超时'), { code: 'TIMEOUT' }));
  await assert.rejects(finance.payOrder('alice', { id: o2._id }), /超时/);
  const exp = pay.wxTimeMs(store().payments[o2._id].wxOrderParams.timeExpire);
  Date.now = () => exp - 30e3;
  await put('payments', o2._id, { ...store().payments[o2._id], expireAt: exp + 60e3 });
  await assert.rejects(finance.payOrder('alice', { id: o2._id }), /付款时间不足/);
});

// ---------- P3-4：金额不符按「线下已处理」结案，ledger 按微信实收记账 ----------
const issues = () => require(path.join(API_DIR, 'lib/payment-issues.js'));
const cashLedger = (paymentId) => Object.values(store().ledger || {}).filter((l) => l.paymentId === paymentId && l.cashDelta);
for (const [label, wx] of [['微信多收（1300 / 记录 1200）', 1300], ['微信少收（1100 / 记录 1200）', 1100]]) {
  test('P3-4 金额不符线下结案，' + label + '：收入与线下退出都按微信实收记账，付款原金额不改，当天资金核对无差异', async () => {
    live(); mock.__state.openid = 'alice';
    const b = await create(); await finance.payOrder('alice', { id: b._id });
    mock.__state.paidOrders.add(b._id); mock.__state.paidAmounts.set(b._id, wx);
    await assert.rejects(finance.verifyPayment(b._id), /不一致/);
    const off = await issues().resolvePaymentIssue('boss', { id: b._id, resolution: 'offline', note: '商户平台核对后已退回' });
    assert.equal(off.result, 'offline');
    const p = store().payments[b._id];
    assert.equal(p.amount, 1200, '付款记录原金额不变');
    assert.equal(p.wxAmount, wx);
    const cash = cashLedger(b._id).map((l) => l.cashDelta).sort((x, y) => x - y);
    assert.deepEqual(cash, [-wx, wx], '现金流水按微信实收进出');
    const res = Object.values(store().ledger).find((l) => l.type === 'payment_resolution' && l.paymentId === b._id);
    assert.match(res.note, /本地记录 12\.00 元，微信实收 \d+\.00 元/);
    assert.equal(res.wxAmount, wx);
    assert.ok(!mock.__state.payCalls.some((c) => c.refund), '线下已处理不向微信退款');
    const recon = await finance.fundsReconcile('boss', { day: Date.now() });
    assert.equal(recon.anomalyCount, 0, JSON.stringify(recon.anomalies));
  });
}
test('P3-4 金额一致的线下结案不受影响：仍按记录金额记账、不写 wxAmount', async () => {
  live(); mock.__state.openid = 'alice';
  const o = await create(); await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  mock.__state.payerOf = () => ({ sub_openid: 'mallory' });
  await assert.rejects(finance.verifyPayment(o._id), /不一致/);
  await issues().resolvePaymentIssue('boss', { id: o._id, resolution: 'offline', note: '付款人不符，线下退回' });
  assert.equal(store().payments[o._id].wxAmount, undefined);
  assert.deepEqual(cashLedger(o._id).map((l) => l.cashDelta).sort((x, y) => x - y), [-1200, 1200]);
});
