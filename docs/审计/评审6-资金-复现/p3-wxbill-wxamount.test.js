// P3-3：金额不一致的付款按「线下已处理」结案后（记下微信实收 wxAmount），微信对账单仍按本地记录金额比对，
// 每次核对都报 wx_payment_amount_mismatch，已结案的差异反复进首页告警。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const E = require('./env');
const { store, finance, mock, as } = E;
const wxbill = require(path.resolve(__dirname, '../../../cloudfunctions/api/lib/wxbill.js'));
const issues = require(path.resolve(__dirname, '../../../cloudfunctions/api/lib/payment-issues.js'));

test.beforeEach(E.setup);
test.afterEach(E.teardown);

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

test('评审6 P3-3 金额不一致已按线下结案（wxAmount=11 元），对账单仍按 12 元报金额不符', async () => {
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
  assert.equal(p.lateResolution, 'offline');
  E.wxPay.downloadBill = async (q) =>
    q.billType === 'SUCCESS'
      ? { returnCode: 'SUCCESS', data: TRADE_HEAD + '\n' + tradeRow(o._id, 1100) + '\n' }
      : { returnCode: 'SUCCESS', data: REFUND_HEAD + '\n' };
  const bill = await wxbill.wechatBillReconcile({ day: Date.now() });
  const hit = bill.anomalies.find((a) => a.kind === 'wx_payment_amount_mismatch');
  assert.ok(hit, '已结案、已按微信实收记账的付款仍报金额不符');
  assert.equal(hit.expected, 1200);
  assert.equal(hit.actual, 1100);
});
