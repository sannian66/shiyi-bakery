// 评审5 P3-4：换号重试后，旧退款号（previousRefundNos）再也不会被查询；它若事后成功（双倍退款），
// 唯一的发现手段是微信对账单核对（wx_refund_on_retired_no）。云支付若没有对账单下载接口（上线指南承认未确认），
// 维护、逐笔资金核对（fundsReconcile）与首页告警都不会发现，只有一条“请每周手工核对”的提示。
// 通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./env');

test.beforeEach(E.setup);
test.afterEach(E.teardown);

test('P3-4 旧退款号事后成功：无对账单接口时没有任何告警', async () => {
  const o = await E.livePaid(1);
  const statuses = new Map();
  const fees = new Map();
  E.wxPay.queryRefund = E.refundQueryFrom(statuses, fees);
  E.wxPay.refund = async () => ({
    returnCode: 'SUCCESS',
    resultCode: 'FAIL',
    errCode: 'USER_ACCOUNT_ABNORMAL',
    errCodeDes: '退款请求失败',
  });
  const t0 = Date.now();
  const r0 = await E.finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'r5-retired',
  });
  const oldNo = E.store().refunds[r0._id].allocations[0].refundNo;
  // 满 10 分钟后店主重试：换新号成功
  Date.now = () => t0 + 11 * 60e3;
  E.wxPay.refund = async (p) => {
    statuses.set(p.outRefundNo, 'SUCCESS');
    fees.set(p.outRefundNo, p.refundFee);
    return { returnCode: 'SUCCESS', resultCode: 'SUCCESS' };
  };
  await E.finance.resolveRefund('boss', { id: r0._id, resolution: 'retry' });
  const r = E.store().refunds[r0._id];
  assert.equal(r.status, 'success');
  assert.deepEqual(r.allocations[0].previousRefundNos, [oldNo]);
  // 旧号事后在微信侧也成功了：顾客收到 24 元
  statuses.set(oldNo, 'SUCCESS');
  fees.set(oldNo, 1200);
  // 云支付没有对账单下载接口（delete wxPay.downloadBill，与 setup 一致）
  Date.now = () => t0 + 26 * 3600e3;
  await E.finance.maintenance();
  const bill = await E.wxbill.wechatBillReconcile({ day: t0, scheduled: true });
  assert.equal(bill.status, 'unavailable');
  const recon = await E.finance.fundsReconcile('boss', { day: t0 });
  assert.equal(recon.anomalyCount, 0, '逐笔资金核对只比本地记录，看不到旧号');
  const alerts = await E.finance.fundsAlerts();
  assert.equal(alerts.count, 0, '首页没有任何资金告警');
  assert.equal(alerts.notices.length, 1, '只有一条手工核对提示');
});
