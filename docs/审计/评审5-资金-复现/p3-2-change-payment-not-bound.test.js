// 评审5 P3-2：改单补款入账（applyChangePayment）只看改单状态与订单 pendingChangeId，不核对 change.paymentId === 本付款单。
// 订单付款同类场景有 currentPaymentId 校验、晚到自动原路退回；改单补款被换下的旧付款单（switchPayment 后 status=cancelled）
// 若微信侧仍到账，会被当成本次补款入账；而改单已生效后再到账的补款则抛「改单状态需要核对」，不进晚到退款，钱卡在商户号。
// 通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./env');

test.beforeEach(E.setup);
test.afterEach(E.teardown);

async function awaitingChange() {
  const o = await E.livePaid(1);
  const params = { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 2 }] };
  const preview = await E.changes.previewOrderChange('boss', params);
  const c = await E.changes.createOrderChange('boss', {
    ...params,
    quoteToken: preview.quoteToken,
    requestId: 'r5-chg',
  });
  assert.equal(c.status, 'awaiting_payment');
  return { o, c };
}

test('P3-2 被换下的旧补款单到账：不按晚到退回，而是当成本次补款入账', async () => {
  const { o, c } = await awaitingChange();
  const oldId = c.paymentId;
  // 模拟顾客已换付款单（switchPayment 的结果）：旧单 cancelled+replacedBy，改单指向新单
  await E.common
    .C('payments')
    .doc(oldId)
    .update({ data: { status: 'cancelled', replacedBy: 'PNEW' } });
  await E.put('payments', 'PNEW', {
    ...E.store().payments[oldId],
    _id: undefined,
    paymentNo: 'PNEW',
    status: 'unpaid',
    replacedBy: '',
  });
  await E.common
    .C('order_changes')
    .doc(c._id)
    .update({ data: { paymentId: 'PNEW' } });
  // 旧单在微信侧到账
  E.mock.__state.paidOrders.add(oldId);
  await E.finance.verifyPayment(oldId);
  const old = E.store().payments[oldId];
  assert.equal(old.status, 'paid');
  assert.ok(!old.automaticRefundRequired, '没有按晚到付款自动退回');
  assert.equal(E.store().order_changes[c._id].status, 'applied', '旧单被当成补款，改单已生效');
  assert.equal(E.store().orders[o._id].paidAmount, 2400);
});

test('P3-2 改单已生效后再到账的补款：抛错卡住，不进晚到退款', async () => {
  const { c } = await awaitingChange();
  E.mock.__state.paidOrders.add(c.paymentId);
  await E.finance.verifyPayment(c.paymentId);
  assert.equal(E.store().order_changes[c._id].status, 'applied');
  // 另一笔指向同一改单的付款（例如换单前已在微信侧发起）随后到账
  await E.put('payments', 'PLATE', {
    ...E.store().payments[c.paymentId],
    _id: undefined,
    paymentNo: 'PLATE',
    status: 'cancelled',
    initiatedAt: Date.now(),
  });
  E.mock.__state.paidOrders.add('PLATE');
  await assert.rejects(E.finance.verifyPayment('PLATE'), /改单状态需要核对/);
  const late = E.store().payments.PLATE;
  assert.notEqual(late.status, 'paid');
  assert.ok(!late.automaticRefundRequired, '没有晚到退款，钱留在商户号');
  assert.ok(!late.verifyErrorAt, '也不进「需要核实的付款」列表（verifyErrorAt 未写）');
});
