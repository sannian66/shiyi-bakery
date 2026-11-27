// 库存占用与返还（下单扣减、取消/退款/改单返还，按占用批次判断补货前的旧批次）及未付款订单取消返库。
// 从 orders.js 拆出（fix/eng4，评审4-code P2-3）：资金模块（退款返库、超时取消）与改单生效都要用，
// 放在只依赖 common / order-model / finance 基础函数的下层，orders、changes、finance 都单向引用它，没有循环。
const { bad, now, txn, readDoc, int } = require('./common');
const model = require('./order-model');
const { orderShape, lineReservedAt, isOldBatch, withTxRetry } = model;
const { initiatedSince } = require('./finance/base');

/**
 * RO7：返还时按行判断这批数量何时从库存占用：行自带 reservedAt（新单、改单新增行、补货顺延）优先；
 * 撤销改单暂占且行上没有时间的旧数据取改单时间；其余取订单行或下单时间。
 */
async function reservationTimes(tx, order, lines) {
  let changeAt = 0;
  if (order.pendingChangeId && lines.some((l) => !l.reservedAt)) {
    const c = await readDoc(tx, 'order_changes', order.pendingChangeId);
    const strip = (list) => JSON.stringify((list || []).map(({ reservedAt, ...l }) => l));
    if (c && c.status === 'awaiting_payment' && strip(c.reservedItems) === strip(lines))
      changeAt = c.reservedAt || c.createdAt || 0;
  }
  return lines.map((l) => l.reservedAt || changeAt || lineReservedAt(order, l));
}
/**
 * P2-2：这次返还的数量分别属于哪几批占用。改单暂占/减量自带 batches（恰好是这几份）；
 * 否则按订单原行的 reservations，跳过已退的最早几份后取；都没有时整份按 fallbackAt。
 */
function returnBatches(order, l, fallbackAt) {
  const qty = Math.max(0, Math.round(Number(l.qty) || 0));
  if (Array.isArray(l.batches) && l.batches.length)
    return model.takeBatches(
      l.batches.map((b) => ({ qty: int(b.qty), at: b.at || 0 })),
      0,
      qty,
    );
  const src = (order.items || []).find((x) =>
    l.lineId ? x.lineId === l.lineId : x.productId === l.productId && x.skuId === l.skuId,
  );
  if (!src || !Array.isArray(src.reservations) || !src.reservations.length) return [{ qty, at: fallbackAt }];
  const offset = Math.max(0, Math.min(int(src.refundedQty), int(src.qty) - qty));
  return model.takeBatches(model.lineBatches(order, src), offset, qty);
}
/** P3-9：这次返还是否把订单剩下的商品全部退回（按行 ID 对齐；改单暂占的新行 ID 不同，不会误判）。 */
function returnsWholeOrder(order, lines) {
  const left = model.remaining(order);
  if (!left.length) return false;
  const keyOf = model.lineIdOf;
  return left.every((r) => lines.filter((l) => keyOf(l) === keyOf(r)).reduce((n, l) => n + int(l.qty), 0) === r.qty);
}
async function adjustGroupStock(tx, order, lines, direction, join, leave) {
  const sign = direction === 'reserve' ? -1 : 1;
  const g = await readDoc(tx, 'groups', order.groupId);
  if (!g) bad('原团库存不存在，需要核对');
  const items = g.items.map((x) => ({ ...x }));
  for (const l of lines) {
    const gi = items.find((x) => x.productId === l.productId && x.skuId === l.skuId);
    if (!gi) bad('原团商品库存不存在，需要核对');
    if (direction === 'reserve' && gi.stock != null && gi.stock - (gi.sold || 0) < l.qty) bad('团购剩余数量不足');
    gi.sold = Math.max(0, (gi.sold || 0) - sign * l.qty);
  }
  // P2-5：参团人数与库存合并为对团文档的一次写（下单 +1；整单取消/退完 −1，P3-9），缩短热点文档的冲突窗口。
  // O5-P3-1：改单生效返还原商品时订单仍有效（换品），由调用方传 leave:false，不减参团人数。
  const joined = direction === 'reserve' ? (join ? 1 : 0) : leave && returnsWholeOrder(order, lines) ? -1 : 0;
  await tx
    .collection('groups')
    .doc(g._id)
    .update({ data: { items, ...(joined ? { joined: Math.max(0, (g.joined || 0) + joined) } : {}) } });
}
/**
 * 评审5-订单 P3-1：已制作（requiresReturn）或原库存缺失的团购退款不在退款时返库，参团人数单独按“这次退款前的剩余”判断：
 * 本次退款把订单剩余商品全部退完才减 1。之后手工返库（returnRefundStock）传 leave:false，不再按返库后的剩余误判。
 */
async function leaveGroupIfWhole(tx, order, lines) {
  if (orderShape(order).source !== 'group' || !returnsWholeOrder(order, lines)) return false;
  const g = await readDoc(tx, 'groups', order.groupId);
  if (!g) return false;
  await tx
    .collection('groups')
    .doc(g._id)
    .update({ data: { joined: Math.max(0, (g.joined || 0) - 1) } });
  return true;
}
async function adjustStock(tx, order, lines, direction, { join = false, leave = true } = {}) {
  if (orderShape(order).source === 'group') return adjustGroupStock(tx, order, lines, direction, join, leave);
  const ids = [...new Set(lines.map((l) => l.productId))];
  const times = direction === 'return' ? await reservationTimes(tx, order, lines) : [];
  for (const id of ids) {
    const p = await readDoc(tx, 'products', id);
    if (!p) bad('原商品库存不存在，需要核对');
    const skus = p.skus.map((s) => ({ ...s }));
    for (const [i, l] of lines.entries()) {
      if (l.productId !== id) continue;
      const s = skus.find((x) => x.id === l.skuId);
      if (!s) bad('原规格库存不存在，需要核对');
      if (s.stock == null) continue;
      if (direction === 'reserve') {
        if (s.stock < l.qty) bad('商品库存不足');
        s.stock -= l.qty;
        continue;
      }
      // 每日补货已把库存重置为当天出炉数：补货前占用（且未被补货顺延）的批次属于旧批次，返还时不再叠加到今天（P2-2 按批次逐段判断）。
      for (const b of returnBatches(order, l, times[i])) if (!isOldBatch(s, b.at)) s.stock += b.qty;
    }
    await tx.collection('products').doc(id).update({ data: { skus } });
  }
}
async function releaseStock(tx, order) {
  if (order.stockReturned) return;
  // 团购参团人数在 adjustStock 里随整单返还一起减（P2-5 合并写）。
  await adjustStock(
    tx,
    order,
    order.items.map((l) => ({ ...l, qty: l.qty - (l.refundedQty || 0) })).filter((l) => l.qty > 0),
    'return',
  );
}
async function cancelUnpaid(orderNo, reason, expectedPaymentId, { initiatedSeen } = {}) {
  return withTxRetry(() =>
    txn(async (tx) => {
      const o = await readDoc(tx, 'orders', orderNo);
      if (!o || o.status !== 'unpaid') return false;
      if (expectedPaymentId && (o.currentPaymentId || o.orderNo) !== expectedPaymentId)
        bad('付款方式已变化，请重新核对后操作');
      const p = await readDoc(tx, 'payments', o.currentPaymentId || o.orderNo);
      if (p && (p.status === 'paid' || p.status === 'balance_reserved')) bad('付款处理中，请稍后确认');
      // R2 P3-1：取消前没查单关单、期间顾客已发起微信支付：拒绝取消，下一次先关单（已付款则入账）。
      if (initiatedSeen !== undefined && initiatedSince(initiatedSeen, p)) bad('付款处理中，请稍后再试');
      await releaseStock(tx, o);
      await tx
        .collection('orders')
        .doc(orderNo)
        .update({ data: { status: 'cancelled', stockReturned: true, cancelReason: reason, finishedAt: now() } });
      if (p)
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { status: 'cancelled' } });
      return true;
    }),
  );
}
module.exports = {
  leaveGroupIfWhole,
  adjustStock,
  releaseStock,
  cancelUnpaid,
  reservationTimes,
  returnBatches,
  returnsWholeOrder,
};
