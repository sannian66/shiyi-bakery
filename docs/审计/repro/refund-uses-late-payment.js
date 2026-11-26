// 复现：订单 paymentIds 里有一笔「晚到待退」的旧付款（automaticRefundRequired，自动退款尚未预留——
// 例如 markPaymentPaid 事务已提交、refundLatePayment 前云函数超时/事务冲突）。
// 此时店员对订单做普通退款，reserveRefund 按 paidAt 倒序优先占用这笔晚到付款的额度；
// 之后晚到自动退款预留失败（退款超过尚可退金额），顾客被重复收的一笔永远退不回。
const { mock, finance, store, setup, createOrder, put } = require('./_setup');
(async () => {
  await setup();
  mock.__state.openid = 'alice';
  const o = await createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id); // 当前付款单已付，订单 paid
  // 构造：同一订单的另一笔已被替换的微信付款单（在 paymentIds 中）晚到付款并已入账为 paid + automaticRefundRequired，自动退款还没预留
  const late = 'Plate0001';
  await put('payments', late, {
    paymentNo: late,
    amount: 1200,
    openid: 'alice',
    purpose: 'order',
    targetId: o._id,
    orderId: o._id,
    method: 'wechat',
    status: 'paid',
    environment: 'live',
    mock: false,
    paidAt: Date.now() + 1000,
    transactionId: 'TXlate',
    automaticRefundRequired: true,
    refundedAmount: 0,
    reservedRefundAmount: 0,
    createdAt: Date.now(),
  });
  const ord = store().orders[o._id];
  await put('orders', o._id, { ...ord, _id: undefined, paymentIds: [...ord.paymentIds, late] });
  const r = await finance.refundOrder('staff', {
    id: o._id,
    items: [{ lineId: ord.items[0].lineId, qty: 1 }],
    requestId: 'x',
  });
  let lateErr = '';
  await finance.maintenance({ deadline: Date.now() + 50e3 });
  const L = Object.values(store().refunds).find((x) => x.purpose === 'late');
  const errs = Object.values(store().errors || {})
    .filter((e) => e.scope === 'late')
    .map((e) => e.msg);
  console.log(
    JSON.stringify(
      {
        orderRefundStatus: r.status,
        orderRefundAllocatedFrom: r.allocations.map((a) => a.paymentId),
        latePaymentRefunded: store().payments[late].refundedAmount,
        currentPaymentRefunded: store().payments[o._id].refundedAmount,
        lateRefundRecord: L ? L.status : 'none',
        lateErrors: errs.slice(0, 1),
        customerPaid: 2400,
        customerRefunded: 1200,
      },
      null,
      1,
    ),
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
