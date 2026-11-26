// 资金维护（定时任务子项）：退款队列、付款兜底查单、超时付款单关单、邮费退款批次、每日对账与微信对账单。
const crypto = require('crypto');
const { C, _, now, txn, cnDate, cnDayStart, getDoc, logError, logFail } = require('../common');
const wxbill = require('../wxbill');
const {
  DAY_MS,
  REFUND_RESERVE_MS,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  SWEEP_GRACE_MS,
  WECHAT_STEP_MS,
  backoff,
  due,
  hasTime,
  paymentMayExist,
  read,
  timeLeft,
} = require('./base');
const { processRefund, refundLatePayment } = require('./refund-engine');
const { closeWechatPayment, markPaymentPaid } = require('./payments');
const { processShippingRefundBatch } = require('./shipping-refunds');
const { maintainRefundWatch } = require('./orphan-refunds');
const { fundsReconcile, walletReconcile } = require('./reconcile');
// ---------- 资金维护 ----------
/** 资金维护：每项开始前检查剩余时间够不够它的最坏耗时；各队列按 nextCheckAt 退避，失败不占名额，处理不完的留给下一轮。 */
async function maintainRefunds(deadline, out) {
  const t = now();
  const list = await C('refunds')
    .where(_.and([{ status: 'processing' }, due(t)]))
    .orderBy('nextCheckAt', 'asc')
    .orderBy('createdAt', 'asc')
    .limit(20)
    .get();
  for (const r of list.data) {
    const reserve = r.mock ? 2e3 : REFUND_RESERVE_MS();
    if (!hasTime(deadline, reserve)) return false;
    await processRefund(r._id).catch(logFail('refund', r._id));
    out.refundsChecked++;
  }
  return true;
}
async function deferPayment(p, scope, e) {
  const fails = (p.checkFails || 0) + 1;
  await logError(scope, p._id, e);
  await C('payments')
    .doc(p._id)
    .update({
      data: {
        checkFails: fails,
        nextCheckAt: now() + backoff(fails),
        lastError: String((e && e.message) || '').slice(0, 120),
      },
    })
    .catch(logFail(scope + '-defer', p._id));
}
async function maintainPayments(deadline) {
  const t = now();
  // 余额已扣但生效事务中断时，完成原付款，不再扣第二次。
  const held = await C('payments')
    .where(_.and([{ status: 'balance_reserved' }, due(t)]))
    .orderBy('nextCheckAt', 'asc')
    .limit(20)
    .get();
  for (const p of held.data) {
    if (!hasTime(deadline, 3e3)) return false;
    if (p.walletAllocations) await markPaymentPaid(p._id, 'BALANCE').catch((e) => deferPayment(p, 'balance', e));
  }
  const late = await C('payments')
    .where(_.and([{ automaticRefundRequired: true }, due(t)]))
    .orderBy('nextCheckAt', 'asc')
    .limit(20)
    .get();
  for (const p of late.data) {
    if (!hasTime(deadline, REFUND_RESERVE_MS())) return false;
    await refundLatePayment(p).catch((e) => deferPayment(p, 'late', e));
    const r = await getDoc('refunds', 'L' + crypto.createHash('sha256').update(p._id).digest('hex').slice(0, 28));
    // 退款本身已退避或进入失败终态：付款记录同步推迟，不再每轮重复占名额。
    if (r && r.status !== 'success')
      await C('payments')
        .doc(p._id)
        .update({
          data: { nextCheckAt: r.status === 'failed' ? now() + RETRY_MAX_MS : r.nextCheckAt || now() + RETRY_BASE_MS },
        });
  }
  return true;
}
async function closeExpiredPayment(p) {
  const wechat = paymentMayExist(p);
  if (wechat) {
    const w = await closeWechatPayment(p);
    if (w.paid) return 'paid';
  }
  return txn(async (tx) => {
    const cur = await read(tx, 'payments', p._id);
    if (!cur || cur.status !== 'unpaid') return 'changed';
    const data = { sweptAt: now(), ...(wechat ? { wxClosedAt: now() } : {}) };
    if (cur.purpose === 'topup') {
      data.status = 'closed';
      const t = await read(tx, 'topups', cur.targetId);
      if (t && t.status === 'unpaid')
        await tx
          .collection('topups')
          .doc(t._id)
          .update({ data: { status: 'closed', closedAt: now() } });
    }
    await tx.collection('payments').doc(p._id).update({ data });
    return 'closed';
  });
}
async function sweepExpiredPayments(deadline, out) {
  const t = now();
  const list = await C('payments')
    .where(_.and([{ status: 'unpaid' }, { expireAt: _.lt(t - SWEEP_GRACE_MS) }, { sweptAt: _.exists(false) }, due(t)]))
    .orderBy('expireAt', 'asc')
    .limit(20)
    .get();
  for (const p of list.data) {
    if (!hasTime(deadline, paymentMayExist(p) ? 2 * WECHAT_STEP_MS() : 2e3)) return false;
    try {
      const r = await closeExpiredPayment(p);
      if (r === 'paid') out.sweptPaid++;
      else if (r === 'closed') out.sweptClosed++;
    } catch (e) {
      await deferPayment(p, 'payment-sweep', e);
    }
  }
  return true;
}
async function maintainBatches(deadline) {
  const list = await C('shipping_refund_batches')
    .where(_.and([{ status: 'processing' }, due(now())]))
    .orderBy('nextCheckAt', 'asc')
    .limit(10)
    .get();
  for (const b of list.data) {
    if (!hasTime(deadline, REFUND_RESERVE_MS())) return false;
    await processShippingRefundBatch(b._id).catch(logFail('shipping', b._id));
  }
  return true;
}
/** 各资金队列依次处理，任一项时间不够就停下（返回 false），剩下的留给下一轮。 */
async function maintainQueues(deadline, out) {
  if (!(await maintainRefunds(deadline, out))) return false;
  if (!(await maintainPayments(deadline))) return false;
  out.sweptPaid = 0;
  out.sweptClosed = 0;
  if (!(await sweepExpiredPayments(deadline, out))) return false;
  if (!(await maintainBatches(deadline))) return false;
  // 评审5 P3-4：旧退款号与线下已退/撤销结案的退款号低频复查，微信成功即补记并告警双退。
  return maintainRefundWatch(deadline);
}
async function maintenance({ deadline } = {}) {
  const out = { refundsChecked: 0 };
  if (!(await maintainQueues(deadline, out)) || !timeLeft(deadline)) return { ...out, partial: true };
  const c = await getDoc('counters', 'wallet-reconcile');
  if (!c || c.day !== cnDate() || !c.done || (c.pending && c.pending.length)) {
    const r = await walletReconcile('', {}, { deadline: deadline || now() + 40e3 });
    out.reconcile = { checked: r.checked, done: r.done, differences: r.differences.length, pending: r.pending.length };
    if (!r.done) return { ...out, partial: true };
  }
  // R2 P3-8：从上次定时核对完成的下一天补跑到昨天（最多补 7 天），定时器停过的日子也会核对。
  const f = await getDoc('counters', 'funds-reconcile');
  const yesterday = cnDayStart() - DAY_MS;
  let next =
    f && f.lastDoneFrom ? f.lastDoneFrom + DAY_MS : f && f.day === cnDate(yesterday) ? yesterday + DAY_MS : yesterday;
  if (f && !f.lastDoneFrom && f.from && f.day !== cnDate(yesterday)) next = f.from + DAY_MS;
  next = Math.max(next, yesterday - 6 * DAY_MS);
  while (next <= yesterday && hasTime(deadline, 10e3)) {
    const r = await fundsReconcile('', { day: next + 3600e3 });
    out.funds = { day: r.day, anomalies: r.anomalyCount };
    next += DAY_MS;
  }
  // R2 P2-2：与微信对账单逐笔核对（正式收款时每天 10 点后核对前一天，失败退避重试并告警）。
  const bill = await wxbill
    .maintain({ hasTime: () => hasTime(deadline, 2 * WECHAT_STEP_MS() + 5e3) })
    .catch((e) => logError('wechat-bill', 'maintain', e).then(() => null));
  if (bill) out.wechatBill = bill;
  return out;
}

module.exports = { maintenance };
