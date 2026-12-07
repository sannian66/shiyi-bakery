const crypto = require('crypto');
// 单改作为独立申请：原订单、暂占库存、补退款全部完成后再生效。
const { C, _, bad, now, txn, getDoc, getAll, getSettings, str } = require('./common');
const { requireAdmin } = require('./auth');
const finance = require('./finance');
const orders = require('./orders');
const pay = require('./pay');
const shop = require('../shop.config');
function publicChange(c) {
  return {
    _id: c._id,
    id: c._id,
    orderId: c.orderId,
    status: c.status,
    difference: c.difference,
    total: c.nextBill.total,
    nextItems: c.nextBill.items,
    nextAddress: c.nextAddress,
    nextRemark: c.nextRemark,
    expireAt: c.expireAt,
    paymentId: c.paymentId || '',
    refundId: c.refundId || '',
    createdAt: c.createdAt,
    appliedAt: c.appliedAt || 0,
  };
}
function assertEditable(o) {
  if (!o || o.status !== 'paid' || o.paidAfterCancel || o.stockReturned) bad('此单不可修改，请走售后退款');
  if (o.pendingChangeId || o.pendingRefundId || o.financialLock) bad('订单有进行中的改单或退款');
  if (
    o.shipmentId ||
    o.fulfillmentLocked ||
    o.preparingAt ||
    o.readyAt ||
    o.verifiedAt ||
    o.verificationAt ||
    (o.preparationStatus && o.preparationStatus !== 'queued')
  )
    bad('已经开始制作或安排配送，请走售后处理');
  if ((!!o.mock || o.transactionId === 'MOCK') !== pay.isMock()) bad('模拟订单不能在正式模式改单，请先清理测试订单');
  if (!o.pricingPolicy || o.schemaVersion !== 3) bad('历史订单缺少活动快照，请退款后重新下单');
}
async function previewIn(tx, params) {
  const o = await finance.read(tx, 'orders', params.id);
  assertEditable(o);
  const selection = orders.orderShape(o);
  const requested =
    Array.isArray(params.items) && params.items.length === 0
      ? []
      : orders.normalizeItems(
          params.items || o.items.map((l) => ({ ...l, qty: l.qty - (l.refundedQty || 0) })).filter((l) => l.qty > 0),
        );
  const original = new Map(o.items.map((l) => [l.productId + '|' + l.skuId, l]));
  const originalPrices = new Map(o.items.map((l) => [l.productId + '|' + l.skuId, l.price]));
  const group = selection.source === 'group' ? await orders.groupIn(tx, o.groupId, false) : null;
  const lines = [];
  for (const l of requested) {
    const previous = original.get(l.productId + '|' + l.skuId);
    if (
      selection.source === 'group' &&
      !(group.items || []).some((x) => x.productId === l.productId && x.skuId === l.skuId)
    )
      bad('团购改单只能选择原团内商品');
    if (previous && l.qty <= previous.qty - (previous.refundedQty || 0))
      lines.push({ ...previous, qty: l.qty, refundedQty: 0, refundedAmount: 0 });
    else lines.push(...(await orders.snapshotLines(tx, selection, [l], group, { checkStock: false, originalPrices })));
  }
  const nextVersion = (o.version || 0) + 1;
  lines.forEach((l) => {
    l.lineId = l.productId + ':' + l.skuId + ':v' + nextVersion;
  });
  let nextAddress = o.address;
  if (['courier', 'express'].includes(selection.fulfillment))
    nextAddress = orders.cleanAddress(params.address === undefined ? o.address : params.address, selection.fulfillment);
  let nextBill = orders.bill(lines, o.pricingPolicy, selection, nextAddress);
  if (!lines.length) {
    nextBill.shippingFee = 0;
    nextBill.total = 0;
  }
  const before = new Map(
    o.items.map((l) => [l.productId + '|' + l.skuId, { ...l, qty: l.qty - (l.refundedQty || 0) }]),
  );
  // 商品和数量都没变（只改地址/备注）：保留原明细和原实付，只按新地址重算运费；
  // 否则部分退款后剩余商品不够满减门槛，会凭空多出差价
  const remaining = [...before.values()].filter((l) => l.qty > 0);
  const itemsUnchanged =
    lines.length === remaining.length &&
    lines.every((l) => {
      const b = before.get(l.productId + '|' + l.skuId);
      return b && b.qty === l.qty;
    });
  if (itemsUnchanged && lines.length) {
    nextBill = {
      ...nextBill,
      items: o.items,
      goodsAmount: o.goodsAmount,
      discountAmount: o.discountAmount || 0,
      discountLabel: o.discountLabel || '',
      promotion: o.promotion || null,
      total: o.goodsAmount - (o.discountAmount || 0) + nextBill.shippingFee,
    };
  }
  const after = new Map(lines.map((l) => [l.productId + '|' + l.skuId, l]));
  const reservedItems = [],
    returnedItems = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(key),
      next = after.get(key);
    const delta = (next ? next.qty : 0) - (old ? old.qty : 0);
    if (delta > 0) reservedItems.push({ ...next, qty: delta });
    if (delta < 0) returnedItems.push({ ...old, qty: -delta });
  }
  const paid = o.paidAmount || o.total;
  // 已单独退过的运费视为店铺已免收：改单重算运费时扣掉，避免再向顾客收一次，并在生效后保留已退运费记录
  const shippingWaived = Math.min(o.shippingRefundedAmount || 0, nextBill.shippingFee || 0);
  const remainingGoodsNet = o.items.reduce(
    (n, l) =>
      n +
      (l.netAmount === undefined ? l.price * l.qty - (l.discountAmount || 0) : l.netAmount) -
      (l.refundedAmount || 0),
    0,
  );
  const difference =
    itemsUnchanged && lines.length
      ? remainingGoodsNet + nextBill.shippingFee - shippingWaived - (paid - (o.refundAmount || 0))
      : nextBill.total - shippingWaived - (paid - (o.refundAmount || 0));
  const quoteToken = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        version: o.version || 0,
        nextBill,
        nextAddress,
        remark: params.remark === undefined ? o.remark || '' : str(params.remark, 200),
      }),
    )
    .digest('hex');
  return {
    quoteToken,
    o,
    selection,
    nextBill,
    nextAddress,
    nextRemark: params.remark === undefined ? o.remark || '' : str(params.remark, 200),
    difference,
    shippingWaived,
    itemsUnchanged: itemsUnchanged && lines.length > 0,
    reservedItems,
    returnedItems,
    oldGoodsNet: o.items.reduce(
      (s, l) => s + (l.netAmount === undefined ? l.price * l.qty : l.netAmount) - (l.refundedAmount || 0),
      0,
    ),
  };
}
async function previewOrderChange(operator, params) {
  await requireAdmin(operator);
  const p = await txn((tx) => previewIn(tx, params));
  return {
    orderId: params.id,
    nextItems: p.nextBill.items,
    nextAddress: p.nextAddress,
    nextRemark: p.nextRemark,
    total: p.nextBill.total,
    difference: p.difference,
    goodsAmount: p.nextBill.goodsAmount,
    discountAmount: p.nextBill.discountAmount,
    shippingFee: p.nextBill.shippingFee,
    shippingWaived: p.shippingWaived,
    discountLabel: p.nextBill.discountLabel,
    version: p.o.version || 0,
    quoteToken: p.quoteToken,
  };
}
async function createOrderChange(operator, params) {
  await requireAdmin(operator);
  const id = finance.operationId('C', operator, params.id, params.requestId);
  const signature = JSON.stringify({
    orderId: params.id,
    items: params.items,
    address: params.address,
    remark: params.remark,
  });
  const c = await txn(async (tx) => {
    const old = await finance.read(tx, 'order_changes', id);
    if (old) {
      if (old.signature !== signature) bad('同一次改单请求内容不一致');
      return old;
    }
    const p = await previewIn(tx, params);
    const o = p.o;
    // 必须带预览报价：店员确认的金额与提交时重算结果一致才生效
    if (!params.quoteToken || params.quoteToken !== p.quoteToken) bad('报价已变化，请重新预览后确认');
    await finance.ensureLegacyPayment(tx, o);
    await orders.adjustStock(tx, o, p.reservedItems, 'reserve');
    const status = p.difference > 0 ? 'awaiting_payment' : p.difference < 0 ? 'refunding' : 'ready';
    const data = {
      orderId: o._id,
      openid: o.openid,
      operator,
      signature,
      oldVersion: o.version || 0,
      oldItems: o.items,
      oldGoodsNet: p.oldGoodsNet,
      nextBill: p.nextBill,
      nextAddress: p.nextAddress,
      nextRemark: p.nextRemark,
      reservedItems: p.reservedItems,
      returnedItems: p.returnedItems,
      difference: p.difference,
      shippingWaived: p.shippingWaived || 0,
      itemsUnchanged: !!p.itemsUnchanged,
      status,
      createdAt: now(),
      expireAt: now() + shop.UNPAID_TIMEOUT_MIN * 60e3,
    };
    if (p.difference > 0) {
      const paymentId = finance.newId('P');
      data.paymentId = paymentId;
      await finance.ensurePayment(tx, {
        id: paymentId,
        amount: p.difference,
        openid: o.openid,
        purpose: 'change',
        targetId: id,
        orderId: o._id,
        expireAt: data.expireAt,
        title: '十一的面包订单补款',
      });
    } else if (p.difference < 0) {
      const refundId = 'F' + id;
      data.refundId = refundId;
      await finance.reserveRefund(tx, {
        id: refundId,
        signature: id,
        amount: -p.difference,
        purpose: 'change',
        changeId: id,
        orderId: o._id,
        openid: o.openid,
        operator,
        reason: '改单退差价',
        goodsAmount: 0,
        shippingAmount: 0,
        items: [],
        requiresReturn: false,
        paymentIds: o.paymentIds || [o.orderNo || o._id],
      });
    }
    await tx.collection('order_changes').doc(id).set({ data });
    await tx
      .collection('orders')
      .doc(o._id)
      .update({ data: { pendingChangeId: id, financialLock: true } });
    return { _id: id, ...data };
  });
  if (c.status === 'refunding') await finance.processRefund(c.refundId);
  if (c.status === 'ready' || c.status === 'paid') await commitChange(c._id);
  return publicChange(await getDoc('order_changes', c._id));
}
async function commitChange(id) {
  const settings = await getSettings();
  return txn(async (tx) => {
    const c = await finance.read(tx, 'order_changes', id);
    if (!c || c.status === 'applied') return false;
    if (c.status === 'refunding') {
      const r = await finance.read(tx, 'refunds', c.refundId);
      if (!r || r.status !== 'success') return false;
    } else if (!['ready', 'paid'].includes(c.status)) return false;
    const o = await finance.read(tx, 'orders', c.orderId);
    if (!o || o.pendingChangeId !== id || (o.version || 0) !== c.oldVersion) bad('改单版本不一致，请保持暂停并核对');
    // 与退款一致：补货前下的单减少的商品不再返回当天库存，避免超出每日出炉量
    const back = await finance.sameDayItems(tx, o, c.returnedItems || []);
    if (back.length) await orders.adjustStock(tx, o, back, 'return');
    const delta = c.itemsUnchanged ? 0 : c.nextBill.goodsAmount - c.nextBill.discountAmount - c.oldGoodsNet; // 商品未变不调整净消费
    await finance.changeConsumption(tx, o.openid, delta, settings.memberLevels, !!o.mock);
    await finance.ledger(tx, 'change-sales-' + id, {
      type: 'sale_adjustment',
      openid: o.openid,
      orderId: o._id,
      changeId: id,
      mock: !!o.mock,
      amount: Math.abs(delta),
      salesDelta: delta,
      note: '改单更新商品净消费',
    });
    const data = {
      ...c.nextBill,
      address: c.nextAddress,
      remark: c.nextRemark,
      pendingChangeId: '',
      financialLock: false,
      version: c.oldVersion + 1,
      shippingRefundedAmount: c.shippingWaived || 0,
      lastChangeId: id,
      changedAt: now(),
    };
    if (!c.nextBill.items.length) {
      data.status = 'refunded';
      data.finishedAt = now();
      if (orders.orderShape(o).source === 'group' && !o.joinReleased) {
        // 与整单退款一致：参团人数减一
        const g = await finance.read(tx, 'groups', o.groupId);
        if (g)
          await tx
            .collection('groups')
            .doc(g._id)
            .update({ data: { joined: Math.max(0, (g.joined || 0) - 1) } });
        data.joinReleased = true;
      }
    }
    await tx.collection('orders').doc(o._id).update({ data });
    await tx
      .collection('order_changes')
      .doc(id)
      .update({ data: { status: 'applied', appliedAt: now() } });
    return true;
  });
}
async function payChange(openid, { id, method = 'wechat' }, ctx) {
  const c = await getDoc('order_changes', id);
  if (!c || c.openid !== openid) bad('补款单不存在');
  if (c.status === 'applied') return { paid: true };
  if (c.status !== 'awaiting_payment' || c.expireAt <= now()) bad('补款单已关闭或超时');
  return finance.payRecord(openid, c.paymentId, method, ctx);
}
async function confirmChange(openid, { id }) {
  const c = await getDoc('order_changes', id);
  if (!c || c.openid !== openid) bad('补款单不存在');
  if (c.status === 'awaiting_payment' && !pay.isMock()) await finance.verifyPayment(c.paymentId);
  if (c.status === 'paid' || c.status === 'ready') await commitChange(id);
  return publicChange(await getDoc('order_changes', id));
}
async function cancelOrderChange(operator, { id }, system = false) {
  if (!system) await requireAdmin(operator);
  const c = await getDoc('order_changes', id);
  if (!c || c.status === 'cancelled') return { ok: true };
  if (c.status !== 'awaiting_payment') bad('补款已完成或退款处理中，不能撤销');
  const p = await getDoc('payments', c.paymentId);
  if (p && p.status === 'balance_reserved') {
    await finance.markPaymentPaid(p._id, 'BALANCE');
    bad('补款已经成功，不能撤销');
  }
  if (p && p.method === 'wechat' && p.initiatedAt && !pay.isMock()) {
    const q = await pay.query(p.paymentNo);
    if (q.paid) {
      await finance.verifyPayment(p._id);
      bad('补款已经成功，不能撤销');
    }
    if (!pay.isClosedState(q.state)) await pay.close(p.paymentNo);
  }
  await txn(async (tx) => {
    const current = await finance.read(tx, 'order_changes', id);
    if (current && current.paymentId !== c.paymentId) bad('付款方式已变化，请重新核对后操作');
    const payment = await finance.read(tx, 'payments', current ? current.paymentId : c.paymentId);
    if (!current || current.status === 'cancelled') return;
    if (current.status !== 'awaiting_payment' || (payment && ['paid', 'balance_reserved'].includes(payment.status)))
      bad('补款已经成功，不能撤销');
    const o = await finance.read(tx, 'orders', current.orderId);
    if (!o || o.pendingChangeId !== id) bad('订单改单状态不一致');
    await orders.adjustStock(tx, o, current.reservedItems, 'return');
    await tx
      .collection('order_changes')
      .doc(id)
      .update({ data: { status: 'cancelled', cancelledAt: now(), cancelReason: system ? 'timeout' : 'store' } });
    if (payment)
      await tx
        .collection('payments')
        .doc(payment._id)
        .update({ data: { status: 'cancelled' } });
    await tx
      .collection('orders')
      .doc(o._id)
      .update({ data: { pendingChangeId: '', financialLock: false } });
  });
  return { ok: true };
}
async function maintenance(hasTime = () => true) {
  // 只取已过期的待补款改单并按过期先后处理，避免未过期的单占住批次
  const list = (
    await C('order_changes')
      .where({ status: 'awaiting_payment', expireAt: _.lte(now()) })
      .orderBy('expireAt', 'asc')
      .limit(20)
      .get()
  ).data;
  let cancelled = 0;
  for (const c of list) {
    if (!hasTime()) break;
    try {
      await cancelOrderChange('system', { id: c._id }, true);
      cancelled++;
    } catch (e) {
      /* 已付款或平台关闭待核对，保留库存与履约锁。 */
    }
  }
  const ready = await C('order_changes').where({ status: 'paid' }).limit(20).get();
  for (const c of ready.data) {
    if (!hasTime()) break;
    await commitChange(c._id).catch(() => {});
  }
  return { changesCancelled: cancelled };
}
module.exports = {
  publicChange,
  previewOrderChange,
  createOrderChange,
  commitChange,
  payChange,
  confirmChange,
  cancelOrderChange,
  maintenance,
};
