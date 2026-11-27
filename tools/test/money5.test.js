// fix/money5 回归：评审4（资金，review/r4-money 分支 docs/审计/评审4-资金.md）P2-1、P2-2、P3-1～P3-4。
// 评审复现脚本 评审4-money-复现/refund-bill-day.test.js（跨日到账误报）已改写为下面 P2-2 的正式用例。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { mock, stubProviderReady } = require('./helpers');
stubProviderReady(); // orders 下单只用到 fulfillment.providerReady：用例里一律视为已配置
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
async function put(coll, id, data) {
  await C(coll).doc(id).set({ data });
}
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

// ---------- P3-3：INVALID_REQ_TOO_MUCH 视为暂时性错误，至少 1 分钟后再提交 ----------
test('P3-3 退款被限频（INVALID_REQ_TOO_MUCH）：不进 failed 终态，nextCheckAt ≥ 1 分钟后；之后同号重提成功', async () => {
  const o = await livePaid();
  assert.equal(pay.isTransientRefund('INVALID_REQ_TOO_MUCH'), true);
  assert.equal(pay.isTransientRefund('USER_ACCOUNT_ABNORMAL'), false);
  assert.equal(pay.isTransientRefund('TRADE_OVERDUE'), false);
  let calls = 0;
  wxPay.refund = async (p) => {
    calls++;
    if (calls === 1)
      return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'INVALID_REQ_TOO_MUCH', errCodeDes: '无效请求过多' };
    return original.refund.call(wxPay, p);
  };
  const t0 = Date.now();
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'toomuch',
  });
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
const TRADE_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,' +
  '应结订单金额,代金券金额,商品名称,商户数据包,手续费,费率,订单金额,费率备注';
test('P3-1 downloadBill：No Bill Exist 才算无账单；账单放在别的键（Buffer/嵌套）也能认出；SUCCESS 但认不出 → 抛错并带键名', async () => {
  live();
  const q = { billDate: '20261125', billType: 'SUCCESS' };
  wxPay.downloadBill = async () => ({ returnCode: 'FAIL', returnMsg: 'No Bill Exist' });
  assert.deepEqual(await pay.downloadBill(q), { text: '', noBill: true });
  wxPay.downloadBill = async () => 'No Bill Exist';
  assert.equal((await pay.downloadBill(q)).noBill, true);
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', data: TRADE_HEAD + '\n' });
  assert.equal((await pay.downloadBill(q)).key, 'data');
  wxPay.downloadBill = async () => ({
    returnCode: 'SUCCESS',
    errMsg: 'ok',
    fileBuffer: Buffer.from(TRADE_HEAD + '\n'),
  });
  assert.deepEqual(await pay.downloadBill(q), { text: TRADE_HEAD + '\n', key: 'fileBuffer' });
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', result: { billData: Buffer.from(TRADE_HEAD + '\n') } });
  assert.equal((await pay.downloadBill(q)).key, 'result.billData');
  wxPay.downloadBill = async () => ({
    returnCode: 'SUCCESS',
    result: { csv: new Uint8Array(Buffer.from(TRADE_HEAD)) },
  });
  assert.equal((await pay.downloadBill(q)).key, 'result.csv');
  wxPay.downloadBill = async () => Buffer.from(TRADE_HEAD + '\n');
  assert.equal((await pay.downloadBill(q)).text, TRADE_HEAD + '\n');
  wxPay.downloadBill = async () => ({ returnCode: 'SUCCESS', resultCode: 'SUCCESS', fileId: 'abc', data: '' });
  await assert.rejects(
    pay.downloadBill(q),
    (e) => /返回格式无法识别/.test(e.message) && /fileId/.test(e.message) && e.data.unrecognized === true,
  );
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
const strip = (c) => {
  const { nonceStr, ...rest } = c;
  return rest;
};
test('P3-2 统一下单本地超时、微信侧已建单：重试时复用第一次的 timeExpire / IP / 标题，期限不再顺延', async () => {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  const t0 = Date.now();
  let n = 0;
  let firstExpire = 0;
  mock.__state.payHooks.unifiedOrder = (p) => {
    n++;
    if (n === 1) {
      mock.__state.payCalls.push(p);
      return new Promise(() => {});
    }
    return null;
  };
  const saved = pay.PAY_TIMEOUT_MS;
  pay.PAY_TIMEOUT_MS = 20;
  try {
    await assert.rejects(finance.payOrder('alice', { id: o._id }, { CLIENTIP: '10.0.0.1' }), /超时/);
    const p1 = store().payments[o._id];
    assert.ok(p1.wxOrderParams && p1.wxOrderParams.timeExpire, '第一次发起前存下参数');
    assert.ok(!p1.initiatedAt);
    firstExpire = p1.expireAt;
    Date.now = () => t0 + 3 * 60e3; // 3 分钟后顾客重试，换了网络（IP 不同）
    const r = await finance.payOrder('alice', { id: o._id }, { CLIENTIP: '10.9.9.9' });
    assert.ok(r.payment);
  } finally {
    pay.PAY_TIMEOUT_MS = saved;
  }
  const calls = mock.__state.payCalls.filter((c) => c.outTradeNo === o._id && !c.refund);
  assert.equal(calls.length, 2);
  assert.deepEqual(strip(calls[1]), strip(calls[0]), '重入参数与第一次一致（随机串除外）');
  assert.equal(calls[1].spbillCreateIp, '10.0.0.1');
  assert.equal(store().payments[o._id].expireAt, firstExpire, '付款期限没有因重试顺延');
  assert.ok(store().payments[o._id].initiatedAt);
});

test('P3-2 复用参数被微信明确拒绝且查单 ORDERNOTEXIST：清掉存的参数，下次按新期限重新发起；剩余不足 1 分钟不再发起', async () => {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  const t0 = Date.now();
  let n = 0;
  mock.__state.payHooks.unifiedOrder = (p) => {
    n++;
    if (n === 1) return Promise.reject(Object.assign(new Error('微信支付unifiedOrder超时'), { code: 'TIMEOUT' }));
    if (n === 2) {
      mock.__state.payCalls.push(p);
      return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'INVALID_REQUEST', errCodeDes: '参数错误' };
    }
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
const cashLedger = (paymentId) =>
  Object.values(store().ledger || {}).filter((l) => l.paymentId === paymentId && l.cashDelta);
for (const [label, wx] of [
  ['微信多收（1300 / 记录 1200）', 1300],
  ['微信少收（1100 / 记录 1200）', 1100],
]) {
  test(
    'P3-4 金额不符线下结案，' + label + '：收入与线下退出都按微信实收记账，付款原金额不改，当天资金核对无差异',
    async () => {
      live();
      mock.__state.openid = 'alice';
      const b = await create();
      await finance.payOrder('alice', { id: b._id });
      mock.__state.paidOrders.add(b._id);
      mock.__state.paidAmounts.set(b._id, wx);
      await assert.rejects(finance.verifyPayment(b._id), /不一致/);
      const off = await issues().resolvePaymentIssue('boss', {
        id: b._id,
        resolution: 'offline',
        note: '商户平台核对后已退回',
      });
      assert.equal(off.result, 'offline');
      const p = store().payments[b._id];
      assert.equal(p.amount, 1200, '付款记录原金额不变');
      assert.equal(p.wxAmount, wx);
      const cash = cashLedger(b._id)
        .map((l) => l.cashDelta)
        .sort((x, y) => x - y);
      assert.deepEqual(cash, [-wx, wx], '现金流水按微信实收进出');
      const res = Object.values(store().ledger).find((l) => l.type === 'payment_resolution' && l.paymentId === b._id);
      assert.match(res.internalNote, /本地记录 12\.00 元，微信实收 \d+\.00 元/); // 评审6-sec P3-1：金额差异说明只给店主
      assert.equal(res.note, '付款已核实');
      assert.equal(res.wxAmount, wx);
      assert.ok(!mock.__state.payCalls.some((c) => c.refund), '线下已处理不向微信退款');
      const recon = await finance.fundsReconcile('boss', { day: Date.now() });
      assert.equal(recon.anomalyCount, 0, JSON.stringify(recon.anomalies));
    },
  );
}
test('P3-4 金额一致的线下结案不受影响：仍按记录金额记账、不写 wxAmount', async () => {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  mock.__state.payerOf = () => ({ sub_openid: 'mallory' });
  await assert.rejects(finance.verifyPayment(o._id), /不一致/);
  await issues().resolvePaymentIssue('boss', { id: o._id, resolution: 'offline', note: '付款人不符，线下退回' });
  assert.equal(store().payments[o._id].wxAmount, undefined);
  assert.deepEqual(
    cashLedger(o._id)
      .map((l) => l.cashDelta)
      .sort((x, y) => x - y),
    [-1200, 1200],
  );
});

// ---------- P2-2：退款对账按申请日查找（跨日、银行卡 3 天到账不误报） ----------
// 由评审复现 docs/审计/评审4-money-复现/refund-bill-day.test.js 改写：复现时 D+2 误报 local_refund_missing_in_wx。
const { cnDayStart, cnDate } = common;
const DAY = 86400e3;
const H = 3600e3;
const y = (f) => '`' + (f / 100).toFixed(2);
const REFUND_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,' +
  '应结订单金额,代金券金额,退款申请时间,退款成功时间,微信退款单号,商户退款单号,退款金额,充值券退款金额,退款类型,退款状态,商品名称,商户数据包,手续费,费率,订单金额,申请退款金额';
const TRADE =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,订单金额,代金券金额,商品名称,商户数据包,手续费,费率';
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
/** 付款日 D 10:00；退款 submitAt 申请、successAt 到账。bills(day, type) 返回该天账单行或 Error。 */
async function crossDayRefund({ submitAt, successAt }) {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  const D = cnDayStart() - 8 * DAY;
  await put('payments', 'PAY1', {
    status: 'paid',
    amount: 1200,
    method: 'wechat',
    environment: 'live',
    mock: false,
    purpose: 'order',
    orderId: 'O1',
    openid: 'alice',
    transactionId: 'TX1',
    paidAt: D + 10 * H,
    wxPaidAt: D + 10 * H,
    paymentNo: 'PAY1',
  });
  await put('refunds', 'F1', {
    status: 'success',
    orderId: 'O1',
    amount: 1200,
    mock: false,
    finishedAt: successAt(D),
    allocations: [
      {
        paymentId: 'PAY1',
        amount: 1200,
        method: 'wechat',
        status: 'success',
        refundNo: 'RNO1',
        submittedAt: submitAt(D),
        wxSuccessAt: successAt(D),
        finishedAt: successAt(D),
      },
    ],
  });
  return D;
}
function installBills(D, refundDay, { failDays = [] } = {}) {
  const calls = [];
  wxPay.downloadBill = async (q) => {
    calls.push(q.billDate + ':' + q.billType);
    if (failDays.includes(q.billDate) && q.billType === 'REFUND') throw new Error('下载超时');
    if (q.billType === 'SUCCESS')
      return {
        returnCode: 'SUCCESS',
        data: TRADE + '\n' + (q.billDate === cnDate(D) ? tradeRow('PAY1', 1200) + '\n' : ''),
      };
    return {
      returnCode: 'SUCCESS',
      data:
        REFUND_HEAD +
        '\n' +
        (refundDay !== null && q.billDate === cnDate(refundDay)
          ? refundRow('PAY1', 'RNO1', 1200, 'PROCESSING') + '\n'
          : ''),
    };
  };
  return calls;
}
async function runDays(D, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await wxbill.wechatBillReconcile({ day: D + i * DAY + H, scheduled: true }));
  return out.map((r) => (r.anomalies || []).map((a) => a.kind));
}
test('P2-2 评审复现：D 日 23:48 申请、D+1 到账，退款账单记在申请日 D → D/D+1/D+2 都没有差异', async () => {
  const D = await crossDayRefund({ submitAt: (d) => d + 23.8 * H, successAt: (d) => d + DAY + 12 * H });
  const calls = installBills(D, D);
  assert.deepEqual(await runDays(D, 3), [[], [], []]);
  assert.ok(calls.filter((c) => c === cnDate(D) + ':REFUND').length >= 2, 'D+1 核对时回看了申请日 D 的退款账单');
});
test('P2-2 银行卡退款 3 天到账（D 申请、D+3 到账）：在申请日账单里找到，D～D+4 都没有差异', async () => {
  const D = await crossDayRefund({ submitAt: (d) => d + 15 * H, successAt: (d) => d + 3 * DAY + 9 * H });
  installBills(D, D);
  assert.deepEqual(await runDays(D, 5), [[], [], [], [], []]);
});
test('P2-2 申请日起的账单里都没有这笔退款：仍然报 local_refund_missing_in_wx（次日复查后）', async () => {
  const D = await crossDayRefund({ submitAt: (d) => d + 15 * H, successAt: (d) => d + 2 * DAY + 9 * H });
  installBills(D, null);
  const kinds = await runDays(D, 4);
  assert.deepEqual(kinds.slice(0, 3), [[], [], []]);
  assert.deepEqual(kinds[3], ['local_refund_missing_in_wx'], '到账日 D+2 当天没找到，留到 D+3 复查后报出');
});
test('P2-2 回看的申请日账单下载失败：先留待复查，次日再回看找到就不误报', async () => {
  const D = await crossDayRefund({ submitAt: (d) => d + 15 * H, successAt: (d) => d + DAY + 9 * H });
  const fail = [cnDate(D)];
  installBills(D, D, { failDays: fail });
  // D 日本身的退款账单下载失败 → D 日整体 error；随后恢复
  const r0 = await wxbill.wechatBillReconcile({ day: D + H, scheduled: true });
  assert.equal(r0.status, 'error');
  const r1 = await wxbill.wechatBillReconcile({ day: D + DAY + H, scheduled: true });
  assert.equal(r1.status, 'done');
  assert.deepEqual(r1.anomalies, []);
  assert.equal(r1.carry.length, 1, '回看失败：不报差异，留到次日');
  fail.length = 0;
  const r2 = await wxbill.wechatBillReconcile({ day: D + 2 * DAY + H, scheduled: true });
  assert.deepEqual(r2.anomalies, [], '次日回看申请日账单找到了');
});

// ---------- P2-1：支付回调以 SOURCE=wx_paycallback 识别，带 OPENID 的真实回调不被拒；每次回调落库；没收到回调告警 ----------
const payNotify = require('../../cloudfunctions/payNotify');
const api = require(API_DIR);
/** payNotify 调 api：api 侧的平台上下文为调用链 "<来源>,scf"，OPENID 是否透传由 passOpenid 决定。 */
function routeToApi({ chain = 'wx_paycallback,scf', passOpenid = true } = {}) {
  mock.__state.functionHandler = async (p) => {
    const prev = { source: mock.__state.source, openid: mock.__state.openid };
    mock.__state.source = chain;
    if (!passOpenid) mock.__state.openid = '';
    try {
      return { result: await api.main(p.data) };
    } finally {
      Object.assign(mock.__state, prev);
    }
  };
}
const callbacks = () => Object.values(store().payment_callbacks || {});
async function unpaidLive() {
  live();
  mock.__state.openid = 'alice';
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  mock.__state.openid = '';
  return o;
}
const wxEvent = (no) => ({
  returnCode: 'SUCCESS',
  resultCode: 'SUCCESS',
  outTradeNo: no,
  totalFee: 1200,
  timeEnd: '20261126101010',
  subOpenid: 'alice',
  sign: 'S',
  nonceStr: 'n',
  userInfo: { appId: 'wx', openId: 'alice' },
});

test('P2-1 真实回调：SOURCE=wx_paycallback 且平台注入了付款人 OPENID → 不拒，转给 api 入账；回调与送达都落库（不含 openid/签名）', async () => {
  const o = await unpaidLive();
  routeToApi();
  mock.__state.source = 'wx_paycallback';
  mock.__state.openid = 'alice';
  const r = await payNotify.main(wxEvent(o._id));
  assert.deepEqual(r, { errcode: 0, errmsg: '' });
  assert.equal(store().orders[o._id].status, 'paid');
  const p = store().payments[o._id];
  assert.ok(p.notifiedAt > 0);
  assert.equal(p.notifyVia, 'source');
  assert.equal(store().counters['pay-notify'].via, 'source');
  assert.equal(store().counters['pay-notify'].source, 'wx_paycallback,scf');
  const [cb] = callbacks();
  assert.equal(cb.result, 'ok');
  assert.equal(cb.via, 'source');
  assert.equal(cb.source, 'wx_paycallback');
  assert.equal(cb.hasOpenid, true);
  assert.equal(cb.orderNo, o._id);
  assert.match(cb.eventKeys, /outTradeNo/);
  assert.match(cb.eventKeys, /userInfo/);
  assert.ok(!/openid|sign|nonce/i.test(cb.eventKeys), '字段名里不记 openid/签名/随机串');
  assert.ok(!JSON.stringify(cb).includes('alice'), '不记付款人');
  assert.equal(cb.fields.resultCode, 'SUCCESS');
  // 微信重复回调：幂等，照样应答成功并再记一条
  assert.equal((await payNotify.main(wxEvent(o._id))).errcode, 0);
  assert.equal(callbacks().length, 2);
});

test('P2-1/评审5 P3-2 旧形态：没有 OPENID、来源不是小程序端的调用须带内部密钥；带了才转发查单（via=legacy），不写送达标记', async () => {
  const o = await unpaidLive();
  routeToApi({ chain: 'scf', passOpenid: false });
  mock.__state.source = '';
  mock.__state.openid = '';
  assert.equal((await payNotify.main(wxEvent(o._id))).errcode, 403, '没带密钥拒绝');
  assert.equal(store().orders[o._id].status, 'unpaid');
  assert.equal(callbacks().length, 0);
  const KEY = process.env.INTERNAL_KEY;
  assert.equal((await payNotify.main({ ...wxEvent(o._id), internalKey: KEY })).errcode, 0);
  assert.equal(store().orders[o._id].status, 'paid', '以查单为准入账');
  assert.equal(store().payments[o._id].notifyVia, undefined, '旧形态不算收到回调');
  assert.equal(callbacks()[0].via, 'legacy');
  assert.ok(!JSON.stringify(callbacks()).includes(KEY), '回调记录不含密钥');
});

test('P2-1 伪造：小程序端（wx_client）带 OPENID 直接调 payNotify → 403，不转发；只覆盖固定文档记最近一次，不刷集合', async () => {
  const o = await unpaidLive();
  routeToApi();
  mock.__state.source = 'wx_client';
  mock.__state.openid = 'mallory';
  for (let i = 0; i < 3; i++) assert.equal((await payNotify.main(wxEvent(o._id))).errcode, 403);
  assert.equal(mock.__state.functionCalls.length, 0);
  assert.equal(store().orders[o._id].status, 'unpaid');
  assert.equal(callbacks().length, 0);
  const rej = store().counters['pay-notify-rejected'];
  assert.equal(rej.result, 'rejected');
  assert.equal(rej.source, 'wx_client');
  assert.equal(rej.hasOpenid, true);
  // 没有 OPENID 但来源是 wx_client（异常形态）也拒绝
  mock.__state.openid = '';
  assert.equal((await payNotify.main(wxEvent(o._id))).errcode, 403);
});

test('P2-1 api 内部入口：带 OPENID 只放行 wx_paycallback 调用链的 __payNotify，且仍要密钥；其他来源或其他内部 action 一律拒绝', async () => {
  const o = await unpaidLive();
  const call = async (source, openid, data) => {
    mock.__state.source = source;
    mock.__state.openid = openid;
    return api.main(data);
  };
  const KEY = 'test-internal-key-0123456789abcdefXYZ';
  assert.equal(
    (await call('wx_client', 'mallory', { action: '__payNotify', orderNo: o._id, internalKey: KEY })).code,
    403,
  );
  assert.equal(
    (await call('wx_client,scf', 'mallory', { action: '__payNotify', orderNo: o._id, internalKey: KEY })).code,
    403,
  );
  assert.equal(
    (await call('scf,wx_paycallback', 'mallory', { action: '__payNotify', orderNo: o._id, internalKey: KEY })).code,
    403,
    '首段必须是 wx_paycallback',
  );
  assert.equal(
    (await call('wx_paycallback,scf', 'alice', { action: '__payNotify', orderNo: o._id })).code,
    403,
    '回调链也要密钥',
  );
  assert.equal(
    (await call('wx_paycallback,scf', 'alice', { action: '__fulfillmentWorker', internalKey: KEY })).code,
    403,
    '只有支付回调可以带 OPENID',
  );
  assert.equal(store().orders[o._id].status, 'unpaid');
  const ok = await call('wx_paycallback,scf', 'alice', {
    action: '__payNotify',
    orderNo: o._id,
    internalKey: KEY,
    callbackVia: 'source',
  });
  assert.equal(ok.ok, true);
  assert.equal(store().orders[o._id].status, 'paid');
});

test('P2-1 首页告警：近 24 小时已入账但没收到回调的正式微信付款（10 分钟宽限）；收到回调后消失；旧付款不计', async () => {
  const o = await unpaidLive();
  mock.__state.openid = 'alice';
  await finance.verifyPayment(o._id); // 顾客回到页面 confirmPay 入账，回调没来
  await put('payments', 'OLD', {
    status: 'paid',
    amount: 100,
    method: 'wechat',
    environment: 'live',
    paidAt: Date.now(),
    paymentNo: 'OLD',
  });
  assert.equal((await finance.fundsAlerts()).callbackMissing, 0, '10 分钟内不报');
  const t0 = Date.now();
  Date.now = () => t0 + 11 * 60e3;
  const a = await finance.fundsAlerts();
  assert.equal(a.callbackMissing, 1);
  assert.match(a.text, /1 笔微信付款已入账但没收到支付回调/);
  routeToApi();
  mock.__state.source = 'wx_paycallback';
  assert.equal((await payNotify.main(wxEvent(o._id))).errcode, 0);
  assert.equal((await finance.fundsAlerts()).callbackMissing, 0);
  Date.now = () => t0 + 25 * 3600e3;
  assert.equal((await finance.fundsAlerts()).callbackMissing, 0);
});

test('P2-1 回调送达标记：早期订单没有付款记录不算失败；付款记录写失败落 errors（scope=pay-notify），不影响查单入账', async () => {
  const o = await unpaidLive();
  const KEY = 'test-internal-key-0123456789abcdefXYZ';
  mock.__state.source = 'wx_paycallback,scf';
  mock.__state.openid = 'alice';
  mock.__state.updateHook = (coll, id, data) =>
    coll === 'payments' && id === o._id && data.notifiedAt ? new Error('network timeout') : null;
  try {
    const r = await api.main({ action: '__payNotify', orderNo: o._id, internalKey: KEY, callbackVia: 'source' });
    assert.equal(r.ok, true);
  } finally {
    mock.__state.updateHook = null;
  }
  assert.equal(store().orders[o._id].status, 'paid', '标记失败不影响入账');
  const err = Object.values(store().errors || {}).find((e) => e.scope === 'pay-notify');
  assert.ok(err, '写失败落库');
  assert.equal(store().counters['pay-notify'].via, 'source');
  // 没有独立付款记录的旧单号：update 报“不存在”，不写 errors
  const before = Object.values(store().errors || {}).length;
  await api.main({ action: '__payNotify', orderNo: 'LEGACY-NO-PAYMENT', internalKey: KEY, callbackVia: 'bogus' });
  assert.equal(Object.values(store().errors || {}).filter((e) => e.scope === 'pay-notify').length, 1);
  assert.ok(Object.values(store().errors || {}).length >= before);
  assert.equal(
    store().counters['pay-notify'].via,
    'source',
    '评审5 P3-2：识别方式按平台调用链，不信事件里的 callbackVia',
  );
});
