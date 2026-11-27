// 退款入口与结案：订单退款、退款返库、充值本金退款、失败退款结案（retry/offline/cancel）、需处理退款列表。
const { C, _, bad, now, txn, getDoc, str } = require('../common');
const pay = require('../pay');
const model = require('../order-model');
const { requireAdmin, requireOwner, isOwner: isOwnerOperator } = require('../auth');
const stock = require('../stock');
const { allocDone, isWechatAlloc, money, newId, operationId, read } = require('./base');
const { chargeStaffRefund, releaseStaffCharge } = require('./staff-limits');
const { saveUser, userIn } = require('./wallet');
const { publicRefund } = require('./views');
const { ensureLegacyPayment } = require('./payment-docs');
const {
  amountMismatch,
  completeAllocation,
  finishRefund,
  processRefund,
  reserveRefund,
  rotateRefundNo,
} = require('./refund-engine');
const { processShippingRefundBatch } = require('./shipping-refunds');
const { watchPatch } = require('./orphan-refunds');
function lineRefundAmount(l, qty) {
  const old = l.refundedQty || 0;
  const net = l.netAmount === undefined ? l.price * l.qty - (l.discountAmount || 0) : l.netAmount;
  return Math.floor((net * (old + qty)) / l.qty) - Math.floor((net * old) / l.qty);
}
function hasStarted(o) {
  return !!(
    o.preparingAt ||
    o.readyAt ||
    o.shippedAt ||
    o.verifiedAt ||
    o.verificationAt ||
    o.finishedAt ||
    (o.preparationStatus && o.preparationStatus !== 'queued') ||
    ['shipped', 'completed'].includes(o.status)
  );
}
/** 没指定商品、运费和金额时：退全部剩余商品（纯函数）。 */
function refundSelection(o, params) {
  if (params.items !== undefined || params.shippingAmount !== undefined || params.amount !== undefined)
    return params.items;
  return o.items
    .map((l) => ({ lineId: model.lineIdOf(l), qty: l.qty - (l.refundedQty || 0) }))
    .filter((l) => l.qty > 0);
}
/** 按行 ID 校验所选商品与数量，算出退款明细与商品金额（纯函数，不合法直接 bad）。 */
function refundItemsOf(o, params) {
  const items = [];
  let goodsAmount = 0;
  const selectedItems = refundSelection(o, params);
  if (!Array.isArray(selectedItems)) return { items, goodsAmount };
  const seen = new Set();
  for (const selected of selectedItems) {
    if (seen.has(selected.lineId)) bad('退款商品重复');
    seen.add(selected.lineId);
    const l = o.items.find((x) => model.lineIdOf(x) === selected.lineId);
    const qty = Number(selected.qty);
    if (!l || !Number.isInteger(qty) || qty <= 0 || qty > l.qty - (l.refundedQty || 0))
      bad('退款商品或数量超过可退数量');
    if (o.refundAmount && o.schemaVersion !== 3 && !o.items.some((x) => x.refundedQty))
      bad('历史退款未分配到商品，请先核对');
    const amount = lineRefundAmount(l, qty);
    goodsAmount += amount;
    items.push({ lineId: selected.lineId, productId: l.productId, skuId: l.skuId, qty, amount, returnedQty: 0 });
  }
  return { items, goodsAmount };
}
/** 退运费：店员指定的金额；本次退完全部商品且还没产生配送成本时自动退剩余运费；不能超过可退运费（纯函数）。 */
function refundShippingOf(o, params, items) {
  let shippingAmount = params.shippingAmount === undefined ? 0 : money(params.shippingAmount, true);
  const remainingShipping = Math.max(0, o.shippingFee - (o.shippingRefundedAmount || 0));
  const qtyOf = (l) => (items.find((x) => x.lineId === model.lineIdOf(l)) || { qty: 0 }).qty;
  const allGoods = items.length && o.items.every((l) => (l.refundedQty || 0) + qtyOf(l) === l.qty);
  if (allGoods && !o.deliveryCostIncurred && !o.deliveryFeeIncurred && !o.shippedAt && !o.shipmentId)
    shippingAmount = remainingShipping;
  if (shippingAmount > remainingShipping) bad('运费退款超过可退运费');
  return shippingAmount;
}
/** 退款总额；旧订单（未分摊到行）只按金额退时标 unallocated（纯函数）。 */
function refundTotalOf(o, params, items, goodsAmount, shippingAmount) {
  if (!items.length && !shippingAmount && params.amount !== undefined) {
    if (o.schemaVersion === 3) bad('请按商品数量退款，运费请单独选择');
    return { amount: money(params.amount), unallocated: true };
  }
  return { amount: goodsAmount + shippingAmount, unallocated: false };
}
async function refundOrder(operator, params) {
  await requireAdmin(operator);
  const ownerOk = await isOwnerOperator(operator);
  const id = operationId('F', operator, params.id, params.requestId);
  const signature = JSON.stringify({
    id: params.id,
    items: params.items || [],
    amount: params.amount,
    shippingAmount: params.shippingAmount,
    reason: str(params.reason),
  });
  const r = await txn(async (tx) => {
    const previous = await read(tx, 'refunds', id);
    if (previous) {
      if (previous.signature !== signature) bad('同一次退款内容不一致');
      return previous;
    }
    const o = await read(tx, 'orders', params.id);
    if (!o || !['paid', 'shipped', 'completed', 'refunded'].includes(o.status)) bad('订单状态不支持退款');
    if (model.hasFinancialLock(o)) bad('订单有进行中的改单或退款，请先完成');
    await ensureLegacyPayment(tx, o);
    const { items, goodsAmount } = refundItemsOf(o, params);
    if (items.length && o.shipmentId && o.fulfillmentLocked && !['shipped', 'completed'].includes(o.status))
      bad('请先取消配送任务再退商品');
    const shippingAmount = refundShippingOf(o, params, items);
    const { amount, unallocated } = refundTotalOf(o, params, items, goodsAmount, shippingAmount);
    if (!amount && !items.length) bad('请选择退款商品或运费');
    const staffCharge = await chargeStaffRefund(tx, { operator, ownerOk, parts: [{ order: o, amount }] });
    const requiresReturn = hasStarted(o) || !!o.paidAfterCancel;
    const refund = await reserveRefund(tx, {
      id,
      signature,
      amount,
      purpose: 'order',
      openid: o.openid,
      orderId: o._id,
      operator,
      reason: str(params.reason, 200),
      items,
      goodsAmount,
      shippingAmount,
      requiresReturn,
      unallocated,
      staffCharge,
      mock: !!o.mock || o.transactionId === 'MOCK',
      legacy: o.schemaVersion !== 3,
      paymentIds: o.paymentIds || [o.orderNo || o._id],
    });
    await tx
      .collection('orders')
      .doc(o._id)
      .update({ data: { pendingRefundId: id, financialLock: true } });
    return refund;
  });
  await processRefund(r._id);
  return getDoc('refunds', r._id);
}
async function returnRefundStock(operator, { id, refundId, items }) {
  await requireAdmin(operator);
  id = refundId || id;
  return txn(async (tx) => {
    const r = await read(tx, 'refunds', id);
    if (!r || r.status !== 'success' || !r.items.length) bad('请选择已成功的商品退款');
    if (r.stockReturned) return { ok: true, alreadyReturned: true };
    const o = await read(tx, 'orders', r.orderId);
    if (!o || o.paidAfterCancel || o.stockReturned) bad('此单库存已经释放或需要核对');
    const back = r.items
      .map((l) => {
        const requested = Array.isArray(items)
          ? items.find((x) => x.lineId === l.lineId)
          : { qty: l.qty - (l.returnedQty || 0) };
        const qty = requested ? Number(requested.qty) : 0;
        if (!Number.isInteger(qty) || qty < 0 || qty > l.qty - (l.returnedQty || 0)) bad('返库存数量超过尚未返还数量');
        return { ...l, qty };
      })
      .filter((l) => l.qty > 0);
    if (!back.length) bad('没有需要返还的库存');
    // 评审5-订单 P3-1：参团人数已在退款落账时按退款前的订单判断，手工返库只还库存
    await stock.adjustStock(tx, o, back, 'return', { leave: false });
    const next = r.items.map((l) => ({
      ...l,
      returnedQty: (l.returnedQty || 0) + (back.find((x) => x.lineId === l.lineId) || { qty: 0 }).qty,
    }));
    await tx
      .collection('refunds')
      .doc(id)
      .update({
        data: {
          items: next,
          stockReturned: next.every((l) => l.qty === l.returnedQty),
          stockReturnedAt: now(),
          stockReturnedBy: operator,
        },
      });
    return { ok: true };
  });
}
async function refundTopup(operator, { id: topupId, amount, requestId, reason }) {
  await requireOwner(operator);
  amount = money(amount);
  const id = operationId('F', operator, topupId, requestId);
  const signature = JSON.stringify({ topupId, amount, reason: str(reason) });
  const refund = await txn(async (tx) => {
    const old = await read(tx, 'refunds', id);
    if (old) {
      if (old.signature !== signature) bad('同一次退款内容不一致');
      return old;
    }
    const topup = await read(tx, 'topups', topupId);
    if (!topup || topup.status !== 'paid' || topup.pendingRefundAmount) bad('充值单状态不支持退款');
    const u = await userIn(tx, topup.openid);
    const lot = u.walletLots.find((l) => l.topupId === topupId);
    if (!lot || lot.available < amount || u.balance - u.frozenBalance < amount) bad('退款超过该笔尚未消费的本金');
    lot.available -= amount;
    u.frozenBalance += amount;
    u.walletFrozenLots = [...(u.walletFrozenLots || []), { topupId, amount, mock: !!lot.mock }];
    await saveUser(tx, u);
    await tx
      .collection('topups')
      .doc(topupId)
      .update({ data: { pendingRefundAmount: amount } });
    return reserveRefund(tx, {
      id,
      signature,
      amount,
      purpose: 'topup',
      topupId,
      openid: topup.openid,
      operator,
      reason: str(reason, 200),
      mock: !!topup.mock,
      items: [],
      goodsAmount: 0,
      shippingAmount: 0,
      paymentIds: [topup.paymentId],
    });
  });
  await processRefund(refund._id);
  return getDoc('refunds', refund._id);
}
// ---------- RM1/RM5：店主结案（重试 / 线下已退 / 撤销） ----------
const RESOLVE_ACTIONS = ['retry', 'offline', 'cancel'];
/** 结案前向微信确认每笔未完成的分配：已成功的直接落账；仍在处理或查不清的拒绝结案，避免一笔钱退两次。 */
async function confirmNoWechatRefund(refundId, action) {
  const r = await getDoc('refunds', refundId);
  let cooling = false;
  for (let i = 0; i < r.allocations.length; i++) {
    const a = r.allocations[i];
    if (allocDone(a) || a.status === 'cancelled') continue;
    const p = await getDoc('payments', a.paymentId);
    if (!isWechatAlloc(a, p) || !a.submittedAt) continue;
    const q = await pay.queryRefund(a.refundNo);
    if (q.status === 'SUCCESS' && amountMismatch(q, a)) {
      // 微信实际退款金额与记录不同：只能在商户平台核对后按「线下已退」结案，不能重试或撤销。
      if (action !== 'offline') bad('微信退款金额与记录不一致，请到商户平台核对后选择「线下已退」');
      continue;
    }
    if (q.status === 'SUCCESS') {
      await completeAllocation(refundId, i, null, q);
      continue;
    }
    if (q.status === 'PROCESSING') bad('微信仍在处理这笔退款，请稍后再结案');
    if (q.status === 'CHANGE' && action !== 'offline')
      bad('微信退款异常（CHANGE）只能在商户平台处理后选择「线下已退」');
    if (q.status === 'UNKNOWN' && a.errCode !== 'CHANGE') bad('暂时查不到微信退款结果，请稍后再试');
    // 评审5 P2-1：线下已退/撤销与重试一样，距该退款号最近一次提交满 10 分钟才允许结案（微信结果可能还没同步）。
    if (action !== 'retry' && inCooldown(a)) cooling = true;
  }
  if (cooling)
    bad('距上次向微信提交这笔退款不到 10 分钟，微信结果可能还没同步，请 10 分钟后再结案（期间微信成功会自动落账）');
  return getDoc('refunds', refundId);
}
/** 结案期间占住退款租约（与 processRefund 同一字段），防止定时任务同时向微信提交，造成撤销/线下已退后微信又退一次。 */
async function claimRefundLease(refundId, token) {
  return txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    if (!r) bad('退款记录不存在');
    if (r.status === 'success' || r.status === 'cancelled') return false;
    if (r.processingUntil > now() && r.processingToken !== token) bad('这笔退款正在处理中，请稍后再结案');
    await tx
      .collection('refunds')
      .doc(refundId)
      .update({ data: { processingUntil: now() + 60000, processingToken: token } });
    return true;
  });
}
async function releaseRefundLease(refundId, token) {
  await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    if (r && r.processingToken === token && r.processingUntil)
      await tx
        .collection('refunds')
        .doc(refundId)
        .update({ data: { processingUntil: 0 } });
  });
}
// 评审3 P3-6：微信「确定性失败」后旧号可能因最终一致性延迟其实已受理。换新号重提前要求距上次提交满 10 分钟，
// 且结案前 confirmNoWechatRefund 已重新查过旧号（成功则直接落账、不换号）。
// 评审5 P3-1：冷却按该退款号最近一次提交（lastSubmittedAt）计算，同号重提后重新起算；旧数据没有时用首次提交时间。
const RETRY_COOLDOWN_MS = 10 * 60e3;
const lastSubmitOf = (a) => a.lastSubmittedAt || a.submittedAt || 0;
const inCooldown = (a) => !!lastSubmitOf(a) && now() - lastSubmitOf(a) < RETRY_COOLDOWN_MS;
async function retryRefund(r) {
  const recent = r.allocations.find((a) => a.status === 'failed' && inCooldown(a));
  if (recent) bad('上次提交微信退款不到 10 分钟，微信结果可能还没同步，请 10 分钟后再重试（不影响选择线下已退或撤销）');
  for (let i = 0; i < r.allocations.length; i++) {
    const a = r.allocations[i];
    if (a.status === 'failed') {
      if (a.errCode === 'CHANGE') bad('微信退款异常（CHANGE）不能直接重试，请到商户平台处理后选择「线下已退」');
      if (a.errCode === 'AMOUNT_MISMATCH')
        bad('微信退款金额与记录不一致，不能重试，请到商户平台核对后选择「线下已退」');
      await rotateRefundNo(r._id, i, a.refundNo);
    }
  }
  await txn(async (tx) => {
    const cur = await read(tx, 'refunds', r._id);
    if (!cur || !['failed', 'processing'].includes(cur.status)) bad('这笔退款已经结束');
    // 同时交还结案租约，随后由 processRefund 重新抢占提交。
    await tx
      .collection('refunds')
      .doc(r._id)
      .update({
        data: {
          status: 'processing',
          checkFails: 0,
          pendingPolls: 0,
          nextCheckAt: 0,
          needsAttention: false,
          error: '',
          retriedAt: now(),
          processingUntil: 0,
        },
      });
  });
  await processRefund(r._id);
}
async function offlineRefund(r, operator, note) {
  for (let i = 0; i < r.allocations.length; i++) {
    if (!allocDone(r.allocations[i])) await completeAllocation(r._id, i, { operator, note });
  }
  await finishRefund(r._id);
  await txn(async (tx) => {
    const cur = await read(tx, 'refunds', r._id);
    // 评审5 P2-1/P3-4：提交过微信的号按线下已退结案后继续低频复查，微信事后成功即补记并告警双退。
    const watch = watchPatch(
      cur,
      cur.allocations.map((a, index) => (a.status === 'offline' && a.submittedAt ? { no: a.refundNo, index } : {})),
    );
    await tx
      .collection('refunds')
      .doc(r._id)
      .update({
        data: { resolution: 'offline', resolutionNote: note, resolvedBy: operator, resolvedAt: now(), ...watch },
      });
  });
}
async function unlockOrderAfterCancel(tx, r) {
  const o = await read(tx, 'orders', r.orderId);
  if (!o) return null;
  const unlock = {
    pendingRefundId: o.pendingRefundId === r._id ? '' : o.pendingRefundId || '',
    financialLock: !!o.shippingRefundBatchId || (!!o.pendingChangeId && r.purpose !== 'change'),
  };
  if (r.purpose === 'change') {
    const c = await read(tx, 'order_changes', r.changeId);
    if (c && c.status === 'refunding') {
      await stock.adjustStock(tx, o, c.reservedItems || [], 'return');
      await tx
        .collection('order_changes')
        .doc(c._id)
        .update({ data: { status: 'cancelled', cancelledAt: now(), cancelReason: 'refund_cancelled' } });
    }
    if (o.pendingChangeId === r.changeId)
      Object.assign(unlock, { pendingChangeId: '', financialLock: !!o.shippingRefundBatchId });
  }
  await tx
    .collection('orders')
    .doc(o._id)
    .update({ data: { ...unlock, ...model.statusAfterUnlock(o, unlock) } });
  return o;
}
async function unfreezeTopup(tx, r) {
  const u = await userIn(tx, r.openid);
  const topup = await read(tx, 'topups', r.topupId);
  const frozen = (u.walletFrozenLots || []).find((l) => l.topupId === r.topupId);
  const amount = frozen ? frozen.amount : r.amount;
  let lot = u.walletLots.find((l) => l.topupId === r.topupId);
  if (!lot) {
    lot = { topupId: r.topupId, available: 0, mock: !!r.mock };
    u.walletLots.push(lot);
  }
  lot.available += amount;
  u.frozenBalance = Math.max(0, u.frozenBalance - amount);
  u.walletFrozenLots = (u.walletFrozenLots || []).filter((l) => l.topupId !== r.topupId);
  await saveUser(tx, u);
  if (topup)
    await tx
      .collection('topups')
      .doc(topup._id)
      .update({ data: { pendingRefundAmount: 0 } });
}
async function cancelRefund(r, operator, note) {
  if (r.purpose === 'late') bad('晚到付款必须退回顾客；如已线下退回，请选择「线下已退」');
  await txn(async (tx) => {
    const cur = await read(tx, 'refunds', r._id);
    if (!cur || !['failed', 'processing'].includes(cur.status)) bad('这笔退款已经结束');
    if (cur.allocations.some(allocDone)) bad('这笔退款已有部分到账，不能撤销；剩余部分请选择重试或线下已退');
    cur._id = r._id;
    const watched = [];
    for (const [index, a] of cur.allocations.entries()) {
      const p = await read(tx, 'payments', a.paymentId);
      if (a.submittedAt && isWechatAlloc(a, p)) watched.push({ no: a.refundNo, index });
      if (p)
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { reservedRefundAmount: Math.max(0, (p.reservedRefundAmount || 0) - a.amount) } });
    }
    let order = null;
    if (cur.purpose === 'topup') await unfreezeTopup(tx, cur);
    else if (cur.orderId) order = await unlockOrderAfterCancel(tx, cur);
    await releaseStaffCharge(tx, cur, order && (await read(tx, 'orders', order._id)));
    await tx
      .collection('refunds')
      .doc(r._id)
      .update({
        data: {
          status: 'cancelled',
          cancelledAt: now(),
          resolution: 'cancel',
          resolutionNote: note,
          resolvedBy: operator,
          resolvedAt: now(),
          nextCheckAt: 0,
          needsAttention: false,
          processingUntil: 0,
          allocations: cur.allocations.map((a) => ({ ...a, status: 'cancelled' })),
          ...watchPatch(cur, watched), // 评审5 P3-4：撤销后继续低频复查，微信事后成功即补记并告警
        },
      });
  });
}
/**
 * 店主结案一笔失败或长时间未完成的退款（参数 resolution），解开订单资金锁：
 * - retry：失败分配换新退款号再提交（CHANGE 除外）；
 * - offline：店主已用其他方式退给顾客，填写说明后按「线下已退」落账（现金流记退出、标注 offline），订单照常完成退款；
 * - cancel：本次退款作废，释放预留额度；订单解锁、改单退差价撤销改单并返还暂占库存、充值退款解冻余额。
 * 结案前先向微信核对，微信已成功的直接落账，处理中或查不清的拒绝结案。
 */
// 参数用 resolution：api 入口的 action 字段是接口名，不能复用（旧调用传 action 也兼容）。
async function resolveRefund(operator, { id, resolution, action: legacyAction, note } = {}) {
  await requireOwner(operator);
  const action = resolution || legacyAction;
  if (!RESOLVE_ACTIONS.includes(action)) bad('请选择重试、线下已退或撤销');
  note = str(note, 200);
  if (action !== 'retry' && note.length < 2) bad('请填写结案说明（如线下退款方式、凭证号或撤销原因）');
  id = str(id, 64);
  const first = await getDoc('refunds', id);
  if (!first) bad('退款记录不存在');
  if (first.status === 'success' || first.status === 'cancelled') return publicRefund(first);
  const token = newId('resolve');
  if (!(await claimRefundLease(id, token))) return publicRefund(await getDoc('refunds', id));
  try {
    const r = await confirmNoWechatRefund(id, action);
    r._id = id;
    if (r.allocations.every(allocDone)) await finishRefund(id);
    else if (action === 'retry') await retryRefund(r);
    else if (action === 'offline') await offlineRefund(r, operator, note);
    else await cancelRefund(r, operator, note);
  } finally {
    await releaseRefundLease(id, token);
  }
  const done = await getDoc('refunds', id);
  if (done.shippingRefundBatchId) await processShippingRefundBatch(done.shippingRefundBatchId);
  return publicRefund(done);
}
/** 后台「需要处理的退款」列表：失败终态与多次未成功的，店主据此结案。 */
async function refundIssues(operator) {
  await requireAdmin(operator);
  const [failed, attention, orphans] = await Promise.all([
    C('refunds').where({ status: 'failed' }).orderBy('failedAt', 'desc').limit(50).get(),
    C('refunds').where({ status: 'processing', needsAttention: true }).orderBy('createdAt', 'asc').limit(50).get(),
    // 评审5 P2-2：结案后微信仍成功（已自动补记）待店主核对结案
    C('refunds')
      .where({ wechatSuccessAfterClose: _.gt(0) })
      .orderBy('wechatSuccessAfterClose', 'asc')
      .limit(50)
      .get(),
  ]);
  return {
    refunds: [...failed.data, ...attention.data].map(publicRefund),
    orphans: orphans.data.map(publicRefund),
  };
}

module.exports = { hasStarted, refundOrder, returnRefundStock, refundTopup, resolveRefund, refundIssues };
