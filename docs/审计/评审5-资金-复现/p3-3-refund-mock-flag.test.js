// 评审5 P3-3：改单退差价（changes.createOrderChange）与合并退邮费（shipping-refunds）建退款单时不写 mock，
// 模拟订单的这两类退款在退款视图里显示为正式退款（publicRefund.mock=false）、资金维护按正式退款预留 27 秒预算，
// 逐笔核对的 { mock: neq(true) } 过滤也挡不住。订单退款、晚到退款、充值退款都写了 mock。
// 通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./env');

test.beforeEach(E.setup);
test.afterEach(E.teardown);

test('P3-3 模拟订单改单退差价：退款单没有 mock 标记', async () => {
  E.mock.__state.openid = 'alice';
  const q = await E.orders.checkoutQuote('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
  });
  const o = await E.orders.createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
    quoteToken: q.quoteToken,
    requestId: 'r5-mock-order',
  });
  const paid = await E.finance.payOrder('alice', { id: o._id });
  assert.equal(paid.mock, true, '模拟收款');
  const order = E.store().orders[o._id];
  assert.equal(order.mock, true);
  const params = { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 1 }] };
  const preview = await E.changes.previewOrderChange('boss', params);
  const c = await E.changes.createOrderChange('boss', {
    ...params,
    quoteToken: preview.quoteToken,
    requestId: 'r5-mock-chg',
  });
  const r = E.store().refunds[c.refundId];
  assert.ok(r, '有退差价退款单');
  assert.equal(r.mock, undefined, '模拟订单的退差价退款单没有 mock 标记');
  // 对比：同一模拟订单的普通退款单写了 mock=true
  const f = await E.finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: E.store().orders[o._id].items[0].lineId, qty: 1 }],
    requestId: 'r5-mock-refund',
  });
  assert.equal(E.store().refunds[f._id].mock, true);
});
