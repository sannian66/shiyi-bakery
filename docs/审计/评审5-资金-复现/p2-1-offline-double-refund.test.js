// 评审5 P2-1：退款「确定性失败」后店主立即选「线下已退」——没有与重试相同的 10 分钟冷却；
// 若微信侧旧号其实已受理并成功（代码注释承认的最终一致性延迟），顾客拿到两份钱，且微信对账单核对把 offline 当作一致，不报任何差异。
// 通过 = 问题仍存在。运行：node --test docs/审计/评审5-资金-复现/*.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./env');

test.beforeEach(E.setup);
test.afterEach(E.teardown);

test('P2-1 失败退款立即线下已退被放行；微信随后同号成功，对账单核对 0 差异', async () => {
  const o = await E.livePaid(1);
  const statuses = new Map();
  const fees = new Map();
  E.wxPay.queryRefund = E.refundQueryFrom(statuses, fees);
  // 微信对申请退款返回确定性失败（非暂时性错误码），本地进入 failed 终态
  E.wxPay.refund = async () => ({
    returnCode: 'SUCCESS',
    resultCode: 'FAIL',
    errCode: 'USER_ACCOUNT_ABNORMAL',
    errCodeDes: '退款请求失败',
  });
  const r0 = await E.finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'r5-offline',
  });
  const f = E.store().refunds[r0._id];
  assert.equal(f.status, 'failed');
  const refundNo = f.allocations[0].refundNo;
  assert.ok(Date.now() - f.allocations[0].submittedAt < 60e3, '刚刚提交过');

  // 同一时刻店主选择「线下已退」：没有冷却期，直接放行（retry 才有 10 分钟冷却）
  await E.finance.resolveRefund('boss', { id: f._id, resolution: 'offline', note: '已微信转账给顾客' });
  const done = E.store().refunds[f._id];
  assert.equal(done.status, 'success');
  assert.equal(done.allocations[0].status, 'offline');

  // 之后微信侧旧号实际成功（顾客原路又收到一次 12 元）
  statuses.set(refundNo, 'SUCCESS');
  fees.set(refundNo, 1200);
  const payNo = o._id;
  E.wxPay.downloadBill = async (q) =>
    q.billType === 'SUCCESS'
      ? { returnCode: 'SUCCESS', data: E.TRADE_HEAD + '\n' + E.tradeRow(payNo, 1200) + '\n' }
      : { returnCode: 'SUCCESS', data: E.REFUND_HEAD + '\n' + E.refundRow(payNo, refundNo, 1200, 'SUCCESS') + '\n' };
  const bill = await E.wxbill.wechatBillReconcile({ day: Date.now() });
  assert.equal(bill.status, 'done');
  assert.equal(bill.anomalyCount, 0, '线下已退 + 微信同号成功 = 双倍退款，对账单却报 0 差异');
  // 资金告警也没有任何一项
  const alerts = await E.finance.fundsAlerts();
  assert.equal(alerts.orphanRefunds, 0);
  assert.equal(alerts.failedRefunds, 0);
});
