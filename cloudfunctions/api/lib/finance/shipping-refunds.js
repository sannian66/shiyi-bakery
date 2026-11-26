// 合包邮费退款：校验同包订单、按订单逐笔原路退多收邮费的持久批次与同步。
const crypto = require('crypto');
const { bad, now, txn, getDoc, str, logFail } = require('../common');
const model = require('../order-model');
const { requireAdmin, isOwner: isOwnerOperator } = require('../auth');
const { backoff, money, newId, operationId, read } = require('./base');
const { chargeStaffRefund } = require('./staff-limits');
const { ensureLegacyPayment } = require('./payment-docs');
const { processRefund, reserveRefund } = require('./refund-engine');
function shippingAddressKey(o) {
  const a = o.address || {};
  const normalize = (v) =>
    String(v || '')
      .replace(/\s+/g, '')
      .trim();
  return [
    o.openid,
    o.groupId,
    model.orderShape(o).fulfillment,
    a.name,
    a.phone,
    a.province,
    a.city,
    a.district,
    a.detail,
  ]
    .map(normalize)
    .join('|');
}
function publicShippingRefundBatch(b) {
  return {
    _id: b._id,
    id: b._id,
    status: b.status,
    totalShippingAmount: b.totalShippingAmount,
    expectedShippingAmount: b.expectedShippingAmount,
    refundAmount: b.refundAmount,
    results: b.results,
    updatedAt: b.updatedAt || b.createdAt,
  };
}
async function readMergedOrders(tx, orderIds) {
  const list = [];
  for (const orderId of orderIds) {
    const o = await read(tx, 'orders', orderId);
    const shape = o && model.orderShape(o);
    if (
      !o ||
      shape.source !== 'group' ||
      !['courier', 'express'].includes(shape.fulfillment) ||
      !['paid', 'shipped', 'completed', 'refunded'].includes(o.status)
    ) {
      bad('只能处理已付款的同团配送订单');
    }
    if (o.financialLock || o.pendingRefundId || o.pendingChangeId || o.shippingRefundBatchId)
      bad('订单有进行中的改单或退款');
    if (!o.address || !o.address.name || !o.address.phone || !o.address.detail) bad('合并订单地址不完整');
    if (
      list.length &&
      (shippingAddressKey(o) !== shippingAddressKey(list[0]) || (o.shipmentId || '') !== (list[0].shipmentId || ''))
    ) {
      bad('合并退邮费要求同用户、同团、同地址、同方式，且属于同一包裹或均未打包');
    }
    await ensureLegacyPayment(tx, o);
    list.push(o);
  }
  return list;
}
const shippingLeft = (o) => Math.max(0, o.shippingFee - (o.shippingRefundedAmount || 0));
async function refundMergedShipping(operator, { orderIds, expectedShippingAmount, requestId }) {
  await requireAdmin(operator);
  expectedShippingAmount = money(expectedShippingAmount, true);
  const ownerOk = await isOwnerOperator(operator);
  if (
    !Array.isArray(orderIds) ||
    orderIds.length < 2 ||
    orderIds.length > 20 ||
    new Set(orderIds).size !== orderIds.length
  )
    bad('请选择2至20笔不同的合并订单');
  orderIds = orderIds.map((id) => str(id, 64)).sort();
  const id = operationId('SB', operator, 'merged-shipping', requestId);
  const signature = JSON.stringify({ orderIds, expectedShippingAmount });
  const batch = await txn(async (tx) => {
    const old = await read(tx, 'shipping_refund_batches', id);
    if (old) {
      if (old.signature !== signature) bad('同一次合并邮费确认内容不一致');
      return old;
    }
    const list = await readMergedOrders(tx, orderIds);
    const totalShippingAmount = list.reduce((sum, o) => sum + shippingLeft(o), 0);
    if (expectedShippingAmount > totalShippingAmount) bad('应收邮费不能高于当前已收邮费');
    const refundAmount = totalShippingAmount - expectedShippingAmount;
    let left = refundAmount;
    const results = [];
    list.sort((a, b) => b.createdAt - a.createdAt || b._id.localeCompare(a._id));
    const shares = list.map((o) => {
      const amount = Math.min(left, shippingLeft(o));
      left -= amount;
      return { order: o, amount };
    });
    const staffCharge = await chargeStaffRefund(tx, { operator, ownerOk, parts: shares.filter((x) => x.amount) });
    for (const { order: o, amount } of shares) {
      let refundId = '';
      if (amount) {
        refundId =
          'F' +
          crypto
            .createHash('sha256')
            .update(id + o._id)
            .digest('hex')
            .slice(0, 28);
        await reserveRefund(tx, {
          id: refundId,
          signature: id + ':' + o._id,
          amount,
          purpose: 'order',
          openid: o.openid,
          orderId: o._id,
          operator,
          reason: '合并发货退多收邮费',
          items: [],
          goodsAmount: 0,
          shippingAmount: amount,
          requiresReturn: false,
          shippingRefundBatchId: id,
          staffCharge: staffCharge && { ...staffCharge, amount },
          paymentIds: o.paymentIds || [o.orderNo || o._id],
        });
      }
      results.push({ orderId: o._id, refundId, amount, status: amount ? 'processing' : 'success', error: '' });
      if (refundAmount)
        await tx
          .collection('orders')
          .doc(o._id)
          .update({
            data: {
              shippingRefundBatchId: id,
              financialLock: true,
              ...(refundId ? { pendingRefundId: refundId } : {}),
              // 评审5-订单 P3-5：已按合包退了多收的邮费，这几单之后必须同包发货（建运单时校验，见 fulfillment.assertMergedShipping）
              mergedShippingWith: orderIds,
              mergedShippingBatchId: id,
            },
          });
    }
    const data = {
      signature,
      operator,
      orderIds,
      status: refundAmount ? 'processing' : 'success',
      totalShippingAmount,
      expectedShippingAmount,
      refundAmount,
      results,
      createdAt: now(),
      updatedAt: now(),
    };
    await tx.collection('shipping_refund_batches').doc(id).set({ data });
    return { _id: id, ...data };
  });
  await processShippingRefundBatch(batch._id);
  return publicShippingRefundBatch(await getDoc('shipping_refund_batches', batch._id));
}
const BATCH_DONE = ['success', 'cancelled'];
async function syncShippingBatch(id) {
  return txn(async (tx) => {
    const current = await read(tx, 'shipping_refund_batches', id);
    if (!current || current.status === 'success') return null;
    const results = [];
    for (const row of current.results) {
      const r = row.refundId ? await read(tx, 'refunds', row.refundId) : null;
      results.push({ ...row, status: r ? r.status : 'success', error: (r && r.error) || '' });
    }
    const done = results.every((r) => BATCH_DONE.includes(r.status));
    if (done) {
      for (const orderId of current.orderIds) {
        const o = await read(tx, 'orders', orderId);
        if (!o || o.shippingRefundBatchId !== id) bad('合并邮费状态需要核对');
        const unlock = { shippingRefundBatchId: '', financialLock: !!o.pendingChangeId, pendingRefundId: '' };
        await tx
          .collection('orders')
          .doc(orderId)
          .update({ data: { ...unlock, ...model.statusAfterUnlock(o, unlock) } });
      }
    }
    const fails = done ? 0 : (current.checkFails || 0) + 1;
    await tx
      .collection('shipping_refund_batches')
      .doc(id)
      .update({
        data: {
          results,
          status: done ? 'success' : 'processing',
          updatedAt: now(),
          checkFails: fails,
          nextCheckAt: done ? 0 : now() + backoff(fails),
        },
      });
    return done;
  });
}
async function processShippingRefundBatch(id) {
  const token = newId('sb');
  const claimed = await txn(async (tx) => {
    const b = await read(tx, 'shipping_refund_batches', id);
    if (!b || b.status === 'success' || b.processingUntil > now()) return false;
    await tx
      .collection('shipping_refund_batches')
      .doc(id)
      .update({ data: { processingUntil: now() + 60000, processingToken: token } });
    return true;
  });
  if (!claimed) return;
  try {
    const b = await getDoc('shipping_refund_batches', id);
    const pending = b.results.filter((r) => r.refundId && !BATCH_DONE.includes(r.status)).slice(0, 5);
    for (const row of pending) await processRefund(row.refundId).catch(logFail('shipping-refund', row.refundId));
    await syncShippingBatch(id);
  } finally {
    await txn(async (tx) => {
      const b = await read(tx, 'shipping_refund_batches', id);
      if (b && b.processingToken === token)
        await tx
          .collection('shipping_refund_batches')
          .doc(id)
          .update({ data: { processingUntil: 0 } });
    });
  }
}
async function shippingRefundBatch(operator, { id }) {
  await requireAdmin(operator);
  const b = await getDoc('shipping_refund_batches', id);
  if (!b) bad('合并邮费任务不存在');
  return publicShippingRefundBatch(b);
}

module.exports = { refundMergedShipping, processShippingRefundBatch, shippingRefundBatch };
