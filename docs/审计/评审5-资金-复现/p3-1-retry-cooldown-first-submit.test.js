// 评审5 P3-1：resolveRefund retry 的「距上次提交满 10 分钟」冷却按 allocation.submittedAt 计算，
// 而 submittedAt 只在第一次提交时写入（patchAllocation: x.submittedAt || now()），同号重提不更新。
// 先暂时失败、15 分钟后同号重提才得到确定性失败时，店主可立刻换新号重提——冷却形同虚设。
// 通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./env');

test.beforeEach(E.setup);
test.afterEach(E.teardown);

test('P3-1 最后一次提交刚过几秒，retry 已被放行并换了新退款号', async () => {
  const o = await E.livePaid(1);
  const statuses = new Map();
  E.wxPay.queryRefund = E.refundQueryFrom(statuses);
  let calls = 0;
  E.wxPay.refund = async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
    return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'USER_ACCOUNT_ABNORMAL', errCodeDes: '退款请求失败' };
  };
  const t0 = Date.now();
  const r0 = await E.finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'r5-cooldown',
  });
  const first = E.store().refunds[r0._id];
  assert.equal(first.status, 'processing');
  const oldNo = first.allocations[0].refundNo;
  // 15 分钟后维护同号重提，这次是确定性失败
  Date.now = () => t0 + 15 * 60e3;
  await E.finance.maintenance();
  const failed = E.store().refunds[r0._id];
  assert.equal(calls, 2, '第二次提交发生在 t0+15min');
  assert.equal(failed.status, 'failed');
  assert.ok(failed.allocations[0].submittedAt < t0 + 60e3, 'submittedAt 仍是第一次提交时间（约 t0）');
  // 第二次提交后 5 秒，店主点「重试」：本应被 10 分钟冷却拦下，实际放行并换新号
  Date.now = () => t0 + 15 * 60e3 + 5e3;
  E.wxPay.refund = E.original.refund;
  await E.finance.resolveRefund('boss', { id: r0._id, resolution: 'retry' });
  const after = E.store().refunds[r0._id];
  assert.notEqual(after.allocations[0].refundNo, oldNo, '已换新退款号重提');
  assert.deepEqual(after.allocations[0].previousRefundNos, [oldNo]);
});
