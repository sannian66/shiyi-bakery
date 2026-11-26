// 评审4-资金 复现：微信退款对账单按「退款申请时间」归日（官方 downloadBill 文档：交易时间=发起退款成功时间，不是退款成功时间），
// 本地按 wxSuccessAt（退款成功时间）归日。跨日到账（银行卡退款常见 1~3 个工作日）的退款会在两天后被误报 local_refund_missing_in_wx。
// 运行：node --test docs/审计/评审4-money-复现/refund-bill-day.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const T = path.resolve(__dirname, '../../../tools/test');
const mock = require(path.join(T, 'mock-sdk'));
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? path.join(T, 'mock-sdk.js') : resolve.call(this, req, ...rest); };
const API = path.resolve(__dirname, '../../../cloudfunctions/api');
const shop = require(path.join(API, 'shop.config.js'));
const common = require(path.join(API, 'lib/common.js'));
const wxbill = require(path.join(API, 'lib/wxbill.js'));
const { C, cnDayStart, cnDate } = common;
const DAY = 86400e3, H = 3600e3;
const put = (c, id, d) => C(c).doc(id).set({ data: d });
const y = (f) => '`' + (f / 100).toFixed(2);
const TRADE = '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,订单金额,代金券金额,商品名称,商户数据包,手续费,费率';
const REFUND = '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,应结订单金额,代金券金额,退款申请时间,退款成功时间,微信退款单号,商户退款单号,退款金额,充值券退款金额,退款类型,退款状态,商品名称,商户数据包,手续费,费率,订单金额,申请退款金额';

test('跨日到账的退款：微信账单记在申请日，本地按成功日核对 → 两天后误报 local_refund_missing_in_wx', async () => {
  mock.__reset(); common.resetSecretCache();
  shop.MCH_ID = 'merchant'; shop.MOCK_PAY = false;
  const D = cnDayStart() - 6 * DAY;
  await put('payments', 'PAY1', { status: 'paid', amount: 1200, method: 'wechat', environment: 'live', mock: false, purpose: 'order', orderId: 'O1',
    openid: 'alice', transactionId: 'TX1', paidAt: D + 10 * H, wxPaidAt: D + 10 * H, paymentNo: 'PAY1' });
  await put('refunds', 'F1', { status: 'success', orderId: 'O1', amount: 1200, mock: false, finishedAt: D + DAY + 12 * H,
    allocations: [{ paymentId: 'PAY1', amount: 1200, method: 'wechat', status: 'success', refundNo: 'RNO1',
      submittedAt: D + 23.8 * H, wxSuccessAt: D + DAY + 12 * H, finishedAt: D + DAY + 12 * H }] });
  const dD = cnDate(D);
  mock.cloudPay.downloadBill = async (q) => {
    if (q.billDate !== dD) return { returnCode: 'SUCCESS', data: (q.billType === 'SUCCESS' ? TRADE : REFUND) + '\n' };
    if (q.billType === 'SUCCESS') return { returnCode: 'SUCCESS', data: TRADE + '\n' + ['`x', '`a', '`1', '`m', '`', '`TX1', '`PAY1', '`o', '`JSAPI', '`SUCCESS', '`CFT', '`CNY', y(1200), '`0.00', '`b', '`', '`0.00', '`0.60%'].join(',') + '\n' };
    // 申请日 D 的退款账单里就有这笔（生成账单时状态 PROCESSING）
    return { returnCode: 'SUCCESS', data: REFUND + '\n' + ['`x', '`a', '`1', '`m', '`', '`TX1', '`PAY1', '`o', '`JSAPI', '`REFUND', '`CFT', '`CNY', y(0), '`0.00',
      '`申请', '`', '`WXR1', '`RNO1', y(1200), '`0.00', '`ORIGINAL', '`PROCESSING', '`b', '`', '`0.00', '`0.60%', y(1200), y(1200)].join(',') + '\n' };
  };
  const out = [];
  for (let i = 0; i < 3; i++) out.push(await wxbill.wechatBillReconcile({ day: D + i * DAY + H, scheduled: true }));
  const kinds = out.map((r) => (r.anomalies || []).map((a) => a.kind));
  console.log('每天差异：', JSON.stringify(kinds));
  assert.deepEqual(kinds[0], [], '申请日 D：账单与本地一致');
  assert.ok(kinds[2].includes('local_refund_missing_in_wx'), 'D+2 误报：本地成功退款在微信账单里“找不到”（其实在 D 的账单里）');
});
