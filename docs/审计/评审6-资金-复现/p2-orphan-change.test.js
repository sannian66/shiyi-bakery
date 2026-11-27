// P2-1：撤销后微信仍成功的补记（bookOrderAfterCancel）给订单 version+1，进行中的改单因此永久无法生效、也无法撤销。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./env');
const { store, finance, changes, mock, at, as, M, H } = E;

test.beforeEach(E.setup);
test.afterEach(E.teardown);

test('评审6 P2-1 撤销退款后微信补记成功 → 已补款的改单 commit 永远“改单版本不一致”，cancelOrderChange 也拒绝', async () => {
  const o = await E.livePaid(2);
  const statuses = new Map();
  E.wxPay.queryRefund = E.refundQueryFrom(statuses);
  E.wxPay.refund = E.rejectRefund;
  const t0 = Date.now();
  at(t0);
  const r0 = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'r6-1',
  });
  assert.equal(store().refunds[r0._id].status, 'failed');
  const refundNo = store().refunds[r0._id].allocations[0].refundNo;
  // 10 分钟后微信仍查不到（REFUNDNOTEXIST），店主撤销这笔退款
  at(t0 + 11 * M);
  await finance.resolveRefund('boss', { id: r0._id, resolution: 'cancel', note: '顾客不退了' });
  assert.equal(store().refunds[r0._id].status, 'cancelled');
  // 约 55 分钟后店主给这单加 1 件：等顾客补款（15 分钟内有效）
  at(t0 + 11 * M + 55 * M);
  const params = { id: o._id, items: [{ lineId: o.items[0].lineId, productId: 'p', skuId: 's', qty: 3 }] };
  const preview = await changes.previewOrderChange('boss', params);
  assert.ok(preview.difference > 0);
  const c = await changes.createOrderChange('boss', { ...params, quoteToken: preview.quoteToken, requestId: 'chg-1' });
  assert.equal(c.status, 'awaiting_payment');
  const versionBefore = store().orders[o._id].version || 0;
  // 微信最终一致：旧退款号其实成功了；1 小时复查补记（这一步本身是设计内的告警）
  statuses.set(refundNo, 'SUCCESS');
  at(t0 + 11 * M + H + M);
  await finance.checkRefundWatch(r0._id);
  assert.ok(store().refunds[r0._id].wechatSuccessAfterClose > 0);
  assert.equal(store().orders[o._id].version, versionBefore + 1, '补记把订单 version +1');
  // 顾客按原报价补款（改单仍在有效期内）
  at(t0 + 11 * M + H + 2 * M);
  as('alice');
  const cur = store().order_changes[c._id];
  await changes.payChange('alice', { id: c._id });
  mock.__state.paidOrders.add(cur.paymentId);
  await finance.verifyPayment(cur.paymentId);
  const after = store().order_changes[c._id];
  assert.equal(after.status, 'paid', '补款已入账');
  assert.match(after.commitError || '', /版本不一致/, '生效失败');
  // 维护重试同样失败：版本永远对不上
  await changes.maintenance({ deadline: Date.now() + 40e3 });
  at(Date.now() + 3 * H);
  await changes.maintenance({ deadline: Date.now() + 40e3 });
  assert.notEqual(store().order_changes[c._id].status, 'applied');
  assert.equal(store().orders[o._id].pendingChangeId, c._id, '订单一直被改单锁住');
  // 店主没有任何出口：撤销改单被拒（只认 awaiting_payment），退款也被资金锁挡住
  await assert.rejects(changes.cancelOrderChange('boss', { id: c._id }), /不能撤销/);
  await assert.rejects(
    finance.refundOrder('boss', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }], requestId: 'r6-1b' }),
    /进行中的改单或退款/,
  );
});
