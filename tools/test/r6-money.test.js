// 评审6（资金）回归：P2-1 撤销后补记打断进行中的改单（自动作废等补款的改单、店主结案未生效改单），
// P3-2 余额明细只查余额有变动的流水，P3-3 微信对账单按微信实收（wxAmount）比对。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const E = require('./r6-money-env');
const { store, finance, mock, at, as, put, M } = E;
const wxbill = require(path.resolve(__dirname, '../../cloudfunctions/api/lib/wxbill.js'));
const issues = require(path.resolve(__dirname, '../../cloudfunctions/api/lib/payment-issues.js'));

test.beforeEach(E.setup);
test.afterEach(E.teardown);

// ---------- P3-2 ----------
test('评审6 P3-2 最近 50 条余额不变的流水不再挤掉充值记录；模拟/正式流水按当前模式分开', async () => {
  const t = Date.now();
  await put('users', 'alice', {
    role: 'customer',
    balance: 10000,
    walletLots: [{ topupId: 'T1', available: 10000, mock: true }],
  });
  await put('ledger', 'payment-T1', {
    type: 'topup',
    openid: 'alice',
    amount: 10000,
    walletDelta: 10000,
    balanceDelta: 10000,
    mock: true,
    createdAt: t - 100 * M,
  });
  // 正式模式的余额流水不出现在模拟模式的明细里
  await put('ledger', 'payment-LIVE', {
    type: 'topup',
    openid: 'alice',
    amount: 500,
    walletDelta: 500,
    mock: false,
    createdAt: t - 99 * M,
  });
  for (let i = 0; i < 60; i++)
    await put('ledger', 'payment-W' + i, {
      type: 'payment',
      openid: 'alice',
      amount: 1200,
      walletDelta: 0,
      balanceDelta: 0,
      cashDelta: 1200,
      mock: true,
      createdAt: t - i * M,
    });
  const w = await finance.wallet('alice');
  assert.equal(w.balance, 10000);
  assert.deepEqual(
    w.ledger.map((r) => r._id),
    ['payment-T1'],
    '只返回当前模式下余额有变动的流水',
  );
  E.live();
  const live = await finance.wallet('alice');
  assert.deepEqual(
    live.ledger.map((r) => r._id),
    ['payment-LIVE'],
  );
});

// ---------- P3-3 ----------
const y = (f) => '`' + (f / 100).toFixed(2);
const TRADE_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,订单金额,代金券金额,商品名称,商户数据包,手续费,费率';
const REFUND_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,应结订单金额,代金券金额,退款申请时间,退款成功时间,微信退款单号,商户退款单号,退款金额,充值券退款金额,退款类型,退款状态,商品名称,商户数据包,手续费,费率,订单金额,申请退款金额';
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
async function mismatchResolved() {
  E.live();
  as('alice');
  const o = await E.createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  mock.__state.paidAmounts.set(o._id, 1100); // 微信实收 11 元，本地 12 元
  await assert.rejects(finance.verifyPayment(o._id), /不一致/);
  await issues.resolvePaymentIssue('boss', { id: o._id, resolution: 'offline', note: '商户平台核对后线下退回' });
  const p = store().payments[o._id];
  assert.equal(p.wxAmount, 1100);
  return o;
}
test('评审6 P3-3 金额不一致已按线下结案（wxAmount=11 元）：对账单 11 元不再报金额不符，本地合计按微信实收', async () => {
  const o = await mismatchResolved();
  E.wxPay.downloadBill = async (q) =>
    q.billType === 'SUCCESS'
      ? { returnCode: 'SUCCESS', data: TRADE_HEAD + '\n' + tradeRow(o._id, 1100) + '\n' }
      : { returnCode: 'SUCCESS', data: REFUND_HEAD + '\n' };
  const bill = await wxbill.wechatBillReconcile({ day: Date.now() });
  assert.equal(
    bill.anomalies.find((a) => a.kind === 'wx_payment_amount_mismatch'),
    undefined,
  );
  assert.equal(bill.totals.wxPaid, 1100);
  assert.equal(bill.totals.localPaid, 1100, '本地收款合计按微信实收');
});
test('评审6 P3-3 账单金额与微信实收也不一致时仍报差异（期望值为微信实收）', async () => {
  const o = await mismatchResolved();
  E.wxPay.downloadBill = async (q) =>
    q.billType === 'SUCCESS'
      ? { returnCode: 'SUCCESS', data: TRADE_HEAD + '\n' + tradeRow(o._id, 1000) + '\n' }
      : { returnCode: 'SUCCESS', data: REFUND_HEAD + '\n' };
  const bill = await wxbill.wechatBillReconcile({ day: Date.now() });
  const hit = bill.anomalies.find((a) => a.kind === 'wx_payment_amount_mismatch');
  assert.ok(hit);
  assert.equal(hit.expected, 1100);
  assert.equal(hit.actual, 1000);
});
