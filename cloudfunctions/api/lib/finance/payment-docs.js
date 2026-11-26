// 付款记录：按订单/改单/充值建付款单（ensurePayment），旧订单补建付款单（ensureLegacyPayment）。
const { bad, now } = require('../common');
const pay = require('../pay');
const { read } = require('./base');
async function ensurePayment(tx, spec) {
  const id = spec.id;
  const old = await read(tx, 'payments', id);
  if (old) {
    if (old.amount !== spec.amount || old.openid !== spec.openid || old.purpose !== spec.purpose)
      bad('付款记录不一致，请核对');
    return old;
  }
  const p = {
    _id: id,
    paymentNo: id,
    amount: spec.amount,
    openid: spec.openid,
    purpose: spec.purpose,
    targetId: spec.targetId,
    orderId: spec.orderId || '',
    title: spec.title || '十一的面包',
    expireAt: spec.expireAt,
    method: spec.method || '',
    status: 'unpaid',
    environment: pay.isMock() ? 'mock' : 'live',
    mock: pay.isMock(),
    createdAt: now(),
    firstCreatedAt: spec.firstCreatedAt || now(),
    refundedAmount: 0,
    reservedRefundAmount: 0,
  };
  const { _id, ...data } = p;
  await tx.collection('payments').doc(id).set({ data });
  return p;
}
async function ensureLegacyPayment(tx, order) {
  const id = (order.paymentIds && order.paymentIds[0]) || order.orderNo || order._id;
  let p = await read(tx, 'payments', id);
  if (!p) {
    p = await ensurePayment(tx, {
      id,
      amount: order.paidAmount || order.total,
      openid: order.openid,
      purpose: 'order',
      targetId: order._id,
      orderId: order._id,
      expireAt: order.expireAt || now(),
      title: '十一的面包订单',
    });
    if (['paid', 'shipped', 'completed', 'refunded'].includes(order.status)) {
      const data = {
        status: 'paid',
        method: order.paymentMethod || 'wechat',
        transactionId: order.transactionId || '',
        paidAt: order.paidAt || order.createdAt,
        refundedAmount: order.refundAmount || 0,
        legacy: true,
        mock: !!order.mock || order.transactionId === 'MOCK',
        environment: order.mock || order.transactionId === 'MOCK' ? 'mock' : 'live',
      };
      await tx.collection('payments').doc(id).update({ data });
      Object.assign(p, data);
    }
  }
  return p;
}

module.exports = { ensurePayment, ensureLegacyPayment };
