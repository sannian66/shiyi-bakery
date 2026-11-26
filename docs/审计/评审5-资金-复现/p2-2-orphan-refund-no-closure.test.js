// 评审5 P2-2：退款被撤销后微信侧仍成功（wechatSuccessAfterClose，「孤儿退款」）没有任何结案路径：
// 不记退款流水（现金流少记一笔支出）、订单 refundAmount 不变、资金锁已解开，同一件商品还能再退一次；
// 首页告警 orphanRefunds 永远不消（没有清除字段的代码），resolveRefund 对已撤销的退款直接返回。
// 通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./env');

test.beforeEach(E.setup);
test.afterEach(E.teardown);

test('P2-2 撤销后微信成功：无流水、无结案入口、商品可再退一次、告警永久挂着', async () => {
  const o = await E.livePaid(1);
  const statuses = new Map();
  const fees = new Map();
  E.wxPay.queryRefund = E.refundQueryFrom(statuses, fees);
  // 申请退款超时（结果不确定），查退款暂时查不到
  E.wxPay.refund = async () => {
    throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
  };
  const r0 = await E.finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'r5-orphan',
  });
  const f = E.store().refunds[r0._id];
  assert.equal(f.status, 'processing');
  const refundNo = f.allocations[0].refundNo;
  // 店主马上撤销：查单 NOT_FOUND 即放行（撤销同样没有冷却期）
  await E.finance.resolveRefund('boss', { id: f._id, resolution: 'cancel', note: '顾客不退了' });
  assert.equal(E.store().refunds[f._id].status, 'cancelled');
  assert.equal(E.store().orders[o._id].pendingRefundId, '');

  // 超时的那次申请其实被微信受理，稍后成功；仍在跑的旧处理（租约过期后）落到 completeAllocation
  statuses.set(refundNo, 'SUCCESS');
  fees.set(refundNo, 1200);
  await E.finance.completeAllocation(f._id, 0, null, { amount: 1200, successAt: Date.now() });
  const orphan = E.store().refunds[f._id];
  assert.ok(orphan.wechatSuccessAfterClose > 0, '标记了孤儿退款');

  // 1) 没有退款流水：现金流少记 12 元支出
  const refundLedger = Object.keys(E.store().ledger || {}).filter((k) => k.startsWith('refund-' + f._id));
  assert.equal(refundLedger.length, 0);
  // 2) 订单累计退款仍为 0
  assert.equal(E.store().orders[o._id].refundAmount || 0, 0);
  // 3) 告警挂着，店主结案入口对已撤销退款直接返回，告警不消
  assert.equal((await E.finance.fundsAlerts()).orphanRefunds, 1);
  const again = await E.finance.resolveRefund('boss', { id: f._id, resolution: 'offline', note: '已核对' });
  assert.equal(again.status, 'cancelled');
  assert.equal((await E.finance.fundsAlerts()).orphanRefunds, 1, '没有清除 wechatSuccessAfterClose 的路径');
  // 4) 同一件商品可以再退一次（顾客第二次收到 12 元）
  E.wxPay.refund = E.original.refund;
  E.wxPay.queryRefund = E.original.queryRefund;
  const r2 = await E.finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'r5-orphan-2',
  });
  assert.equal(E.store().refunds[r2._id].status, 'success', '同一商品第二次退款成功');
  const paid = E.store().payments[o._id];
  assert.equal(paid.refundedAmount, 1200, '本地只记一次退款，微信实际退出两次（24 元）');
});
