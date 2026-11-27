// 退款执行：预留退款额度、逐笔分配向微信/余额原路退款、查退款与换号、租约续租、落账返库与退款流水；晚到付款自动原路退回。
const crypto = require('crypto');
const { C, bad, now, txn, getDoc, getSettings, logError, logFail } = require('../common');
const pay = require('../pay');
const model = require('../order-model');
const stock = require('../stock');
const changeCommit = require('../change-commit');
const {
  ATTENTION_FAILS,
  allocDone,
  backoff,
  cashAmount,
  isWechatAlloc,
  lateRefundNo,
  newId,
  read,
  yuan,
} = require('./base');
const { changeConsumption, ledger, restoreWallet, saveUser, userIn } = require('./wallet');
const { bookWechatSuccess, watchPatch } = require('./orphan-refunds');
const { CUSTOMER_NOTE } = require('./views');
async function reserveRefund(tx, spec) {
  const old = await read(tx, 'refunds', spec.id);
  if (old) {
    if (old.signature !== spec.signature) bad('同一次退款请求内容不一致');
    return old;
  }
  const payments = [];
  for (const id of spec.paymentIds) {
    const p = await read(tx, 'payments', id);
    // R2 P3-2：晚到待退的付款只能由它自己的自动退款（purpose late）使用，普通退款不能占用它的额度。
    if (p && p.status === 'paid' && (spec.purpose === 'late' || !p.automaticRefundRequired)) payments.push(p);
  }
  payments.sort((a, b) => (b.paidAt || 0) - (a.paidAt || 0) || b._id.localeCompare(a._id));
  let left = spec.amount;
  const allocations = [];
  for (const p of payments) {
    const n = Math.min(left, cashAmount(p) - (p.refundedAmount || 0) - (p.reservedRefundAmount || 0));
    if (n <= 0) continue;
    const refundNo =
      'R' +
      crypto
        .createHash('sha256')
        .update(spec.id + p._id)
        .digest('hex')
        .slice(0, 27);
    allocations.push({
      paymentId: p._id,
      amount: n,
      method: p.method || 'wechat',
      status: 'pending',
      refundNo,
      attempt: 0,
    });
    await tx
      .collection('payments')
      .doc(p._id)
      .update({ data: { reservedRefundAmount: (p.reservedRefundAmount || 0) + n } });
    left -= n;
    if (!left) break;
  }
  if (left) bad('退款超过尚可退金额');
  const r = { ...spec, allocations, status: 'processing', createdAt: now(), stockReturned: false };
  delete r.paymentIds;
  const { id, ...data } = r;
  await tx.collection('refunds').doc(id).set({ data });
  return { _id: id, ...data };
}
/** 查退款得到的微信成功时间与实际退款金额（供微信对账单核对），没有就不写。 */
function wxRefundFacts(wx) {
  if (!wx) return {};
  return {
    ...(wx.successAt ? { wxSuccessAt: wx.successAt } : {}),
    ...(wx.amount !== null && wx.amount !== undefined ? { wxRefundFee: wx.amount } : {}),
  };
}
/** 一笔分配落账：成功（微信/余额原路）或店主确认线下已退（offline）。幂等。 */
async function completeAllocation(refundId, index, offline, wx) {
  const closed = await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    const a = r && r.allocations[index];
    if (!r || !a || allocDone(a)) return '';
    // 评审3 P3-1：租约过期后退款单可能已被店主撤销或已结束：不在已撤销/已结束的单上记成功，改为标记待核对（下方告警）。
    if (!['processing', 'failed'].includes(r.status) || a.status === 'cancelled')
      return { status: r.status, no: a.refundNo };
    const p = await read(tx, 'payments', a.paymentId);
    if (!p) bad('退款付款记录需要核对');
    let walletReturned = p.walletReturned || {};
    if (a.method === 'balance') walletReturned = await restoreWallet(tx, p, a.amount);
    const next = offline
      ? {
          ...a,
          status: 'offline',
          finishedAt: now(),
          offlineNote: offline.note,
          offlineBy: offline.operator,
          error: '',
        }
      : { ...a, status: 'success', finishedAt: now(), error: '', ...wxRefundFacts(wx) };
    const allocations = r.allocations.map((x, i) => (i === index ? next : x));
    await tx
      .collection('payments')
      .doc(p._id)
      .update({
        data: {
          refundedAmount: (p.refundedAmount || 0) + a.amount,
          reservedRefundAmount: Math.max(0, (p.reservedRefundAmount || 0) - a.amount),
          walletReturned,
        },
      });
    await tx.collection('refunds').doc(refundId).update({ data: { allocations } });
    const live = a.method === 'wechat' && p.transactionId !== 'MOCK' && !p.mock;
    await ledger(tx, 'refund-' + refundId + '-' + index, {
      type: 'refund',
      openid: r.openid,
      orderId: r.orderId || '',
      topupId: r.topupId || '',
      paymentId: p._id,
      refundId,
      paymentMethod: offline ? 'offline' : a.method,
      amount: a.amount,
      cashDelta: live ? -a.amount : 0,
      walletDelta: a.method === 'balance' ? a.amount : 0,
      // 评审6-sec P3-1：店主结案说明只进 internalNote（店主资金页），顾客流水 note 用固定文案。
      ...(offline ? { offline: true, operator: offline.operator, internalNote: offline.note } : {}),
      mock: !!p.mock || p.transactionId === 'MOCK',
      note: offline ? CUSTOMER_NOTE.offline_refund : r.reason || (r.purpose === 'topup' ? '充值本金退款' : '订单退款'),
    });
    return '';
  });
  // 评审5 P2-2：撤销后微信仍成功——同一事务补记流水、付款与订单累计退款并重新占用退款额度，再进首页告警由店主结案。
  if (closed && !offline && (await bookWechatSuccess(refundId, index, closed.no, wx))) return;
  if (closed && !offline) {
    await C('refunds')
      .doc(refundId)
      .update({ data: { wechatSuccessAfterClose: now(), wechatSuccessIndex: index } })
      .catch(logFail('refund-orphan', refundId));
    await logError('refund', refundId, {
      code: 'SUCCESS_AFTER_CLOSE',
      message: '退款单已' + closed.status + '，微信侧却显示成功，请到商户平台核对',
    });
  }
}
async function inventoryReturnAvailable(tx, o, items) {
  if (model.orderShape(o).source === 'group') {
    const g = await read(tx, 'groups', o.groupId);
    return !!g && items.every((l) => (g.items || []).some((x) => x.productId === l.productId && x.skuId === l.skuId));
  }
  for (const id of new Set(items.map((l) => l.productId))) {
    const p = await read(tx, 'products', id);
    if (!p || !items.filter((l) => l.productId === id).every((l) => (p.skus || []).some((x) => x.id === l.skuId)))
      return false;
  }
  return true;
}
async function finishTopupRefund(tx, r) {
  const topup = await read(tx, 'topups', r.topupId);
  const u = await userIn(tx, r.openid);
  u.balance -= r.amount;
  u.frozenBalance = Math.max(0, u.frozenBalance - r.amount);
  u.walletFrozenLots = (u.walletFrozenLots || []).filter((l) => l.topupId !== r.topupId);
  await saveUser(tx, u);
  const refunded = (topup.refundedAmount || 0) + r.amount;
  await tx
    .collection('topups')
    .doc(r.topupId)
    .update({
      data: {
        refundedAmount: refunded,
        pendingRefundAmount: 0,
        status: refunded === topup.amount ? 'refunded' : 'paid',
      },
    });
  await ledger(tx, 'topup-wallet-refund-' + r._id, {
    type: 'balance_refund',
    openid: r.openid,
    topupId: r.topupId,
    refundId: r._id,
    mock: !!r.mock,
    amount: r.amount,
    walletDelta: -r.amount,
    note: '扣回已原路退还的充值本金',
  });
}
async function returnStockAfterRefund(tx, r, o) {
  if (!(r.items.length && !o.stockReturned && !o.paidAfterCancel)) return;
  // 评审5-订单 P3-1：已制作待验收的团购退款不返库，参团人数按退款前的订单判断是否整单退完（o 是落账前读到的订单）
  if (r.requiresReturn) return stock.leaveGroupIfWhole(tx, o, r.items);
  if (await inventoryReturnAvailable(tx, o, r.items)) {
    await stock.adjustStock(tx, o, r.items, 'return');
    await tx
      .collection('refunds')
      .doc(r._id)
      .update({ data: { stockReturned: true, items: r.items.map((l) => ({ ...l, returnedQty: l.qty })) } });
  } else {
    // 历史库存被删除不能让已到账退款停在处理中；钱和数量先落账，返库单独核对。
    await stock.leaveGroupIfWhole(tx, o, r.items);
    await tx
      .collection('refunds')
      .doc(r._id)
      .update({ data: { requiresReturn: true, stockReturnError: '原库存记录缺失，退款已成功，请核对返库存' } });
  }
}
async function finishOrderRefund(tx, r, levels) {
  const o = await read(tx, 'orders', r.orderId);
  if (!o) bad('退款原订单需要核对');
  const data = { refundAmount: (o.refundAmount || 0) + r.amount };
  if (r.purpose === 'order') {
    const key = model.lineIdOf;
    const items = o.items.map((l) => {
      const selected = r.items.find((x) => x.lineId === key(l));
      return selected
        ? {
            ...l,
            refundedQty: (l.refundedQty || 0) + selected.qty,
            refundedAmount: (l.refundedAmount || 0) + selected.amount,
          }
        : l;
    });
    data.items = items;
    data.shippingRefundedAmount = (o.shippingRefundedAmount || 0) + r.shippingAmount;
    // 评审4 P3-7：合并发货退的多收邮费单独累计，改地址（不再与原包裹合并）时不再抵新运费
    if (r.shippingRefundBatchId && r.shippingAmount)
      data.mergedShippingRefunded = (o.mergedShippingRefunded || 0) + r.shippingAmount;
    data.pendingRefundId = '';
    data.financialLock = !!o.shippingRefundBatchId;
    data.version = (o.version || 0) + 1;
    if (
      items.every((l) => l.qty === (l.refundedQty || 0)) ||
      (r.unallocated && data.refundAmount >= (o.paidAmount || o.total))
    ) {
      data.status = 'refunded';
      data.finishedAt = now();
    }
    Object.assign(data, model.statusAfterUnlock(o, data)); // O13：锁期间已交寄的单补齐状态
    await returnStockAfterRefund(tx, r, o);
    if (r.goodsAmount) {
      await changeConsumption(tx, o.openid, -r.goodsAmount, levels, !!r.mock);
      await ledger(tx, 'sales-refund-' + r._id, {
        type: 'sale_adjustment',
        openid: o.openid,
        orderId: o._id,
        amount: r.goodsAmount,
        mock: !!r.mock,
        salesDelta: -r.goodsAmount,
        note: '退商品减少净消费',
      });
    }
  }
  await tx.collection('orders').doc(o._id).update({ data });
}
async function finishRefund(refundId) {
  const s = await getSettings();
  await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    if (!r || r.status === 'success' || r.status === 'cancelled' || !r.allocations.every(allocDone)) return;
    r._id = refundId;
    if (r.purpose === 'late') {
      for (const a of r.allocations)
        await tx
          .collection('payments')
          .doc(a.paymentId)
          .update({ data: { automaticRefundRequired: false } });
    } else if (r.purpose === 'topup') await finishTopupRefund(tx, r);
    else if (r.orderId) await finishOrderRefund(tx, r, s.memberLevels);
    // O4-P1：退差价到账与改单标记 refunded 同一事务：之后即使生效失败或函数被杀，维护也能按状态扫到并重试。
    if (r.purpose === 'change' && r.changeId) await changeCommit.markRefundedIn(tx, r.changeId, refundId);
    const offline = r.allocations.some((a) => a.status === 'offline');
    await tx
      .collection('refunds')
      .doc(refundId)
      .update({
        data: {
          status: 'success',
          finishedAt: now(),
          processingUntil: 0,
          error: '',
          nextCheckAt: 0,
          needsAttention: false,
          ...(offline ? { resolution: 'offline' } : {}),
        },
      });
  });
  const r = await getDoc('refunds', refundId);
  if (r && r.status === 'success' && r.purpose === 'change') await changeCommit.commitOrDefer(r.changeId);
}
/** 微信确认原退款号已关闭/不存在后换新子退款号（旧号记入 previousRefundNos），事务内防并发。 */
async function rotateRefundNo(refundId, i, expectNo) {
  return txn(async (tx) => {
    const current = await read(tx, 'refunds', refundId);
    const part = current.allocations[i];
    if (allocDone(part) || part.refundNo !== expectNo) return part;
    const attempt = (part.attempt || 0) + 1;
    const refundNo =
      'R' +
      crypto
        .createHash('sha256')
        .update(refundId + part.paymentId + ':retry:' + attempt)
        .digest('hex')
        .slice(0, 27);
    const next = {
      ...part,
      refundNo,
      attempt,
      submittedAt: 0,
      status: 'pending',
      error: '',
      errCode: '',
      previousRefundNos: [...(part.previousRefundNos || []), part.refundNo],
    };
    // 评审5 P3-4：提交过的旧号登记低频复查（1h/6h/24h/7d），事后成功即补记并告警双退。
    const watch = part.submittedAt ? watchPatch(current, [{ no: part.refundNo, index: i }]) : {};
    await tx
      .collection('refunds')
      .doc(refundId)
      .update({ data: { allocations: current.allocations.map((x, j) => (j === i ? next : x)), ...watch } });
    return next;
  });
}
async function patchAllocation(refundId, i, patch) {
  await txn(async (tx) => {
    const current = await read(tx, 'refunds', refundId);
    if (!current || allocDone(current.allocations[i])) return;
    const allocations = current.allocations.map((x, j) => (j === i ? { ...x, ...patch(x) } : x));
    await tx.collection('refunds').doc(refundId).update({ data: { allocations } });
  });
}
const CHANGE_MSG = '微信退款异常（顾客银行卡作废或冻结），请到微信支付商户平台处理后选择「线下已退」';
/**
 * 处理一笔分配，返回 { ok } / { pending } / { transient } / { failed }。
 * 先查退款（已提交过才查）→ 成功落账；处理中等待；CHANGE 进入失败终态；关闭则换号；未受理用同一退款号补发（微信按号幂等）。
 */
// R2 P3-4：微信说退款成功时核对实际退款金额；不一致进入 failed 终态（首页告警），由店主到商户平台核对后结案。
const amountMismatch = (q, a) => q.amount !== null && q.amount !== undefined && q.amount !== a.amount;
const mismatchFailure = (q, a) => ({
  failed: {
    code: 'AMOUNT_MISMATCH',
    msg: '微信退款金额 ' + yuan(q.amount) + ' 与记录 ' + yuan(a.amount) + ' 不一致，请到微信支付商户平台核对后结案',
  },
  summary: q.summary,
});
async function succeeded(refundId, i, q, a) {
  if (amountMismatch(q, a)) return mismatchFailure(q, a);
  await completeAllocation(refundId, i, null, q);
  return { ok: true };
}
async function processAllocation(refundId, r, i, token) {
  let a = r.allocations[i];
  const p = await getDoc('payments', a.paymentId);
  if (!p) return { failed: { code: 'NO_PAYMENT', msg: '原付款记录缺失，请核对' } };
  if (!isWechatAlloc(a, p)) {
    await completeAllocation(refundId, i);
    return { ok: true };
  }
  let q = a.submittedAt ? await pay.queryRefund(a.refundNo) : { status: 'NOT_FOUND' };
  if (q.status === 'SUCCESS') return succeeded(refundId, i, q, a);
  if (q.status === 'PROCESSING') return { pending: true, summary: q.summary };
  if (q.status === 'CHANGE') return { failed: { code: 'CHANGE', msg: CHANGE_MSG }, summary: q.summary };
  if (q.status === 'REFUNDCLOSE') {
    a = await rotateRefundNo(refundId, i, a.refundNo);
    if (allocDone(a)) return { ok: true };
  }
  // 评审3 P3-1：提交微信退款前确认租约仍是自己的（并续租）；租约已被店主结案等接管就停下，不再提交。
  if (token && !(await renewRefundLease(refundId, token))) return { leaseLost: true };
  // 评审5 P3-1：lastSubmittedAt 每次提交前都更新（submittedAt 只记首次），结案冷却按它计算。
  await patchAllocation(refundId, i, (x) => ({ submittedAt: x.submittedAt || now(), lastSubmittedAt: now() }));
  try {
    await pay.refund({
      orderNo: p.paymentNo,
      refundNo: a.refundNo,
      total: p.amount,
      amount: a.amount,
      reason: r.reason,
    });
  } catch (e) {
    const d = (e && e.data) || {};
    // 同号可能早已受理（如超时后补发）：先复查，确认没成功再判断。
    const again = await pay.queryRefund(a.refundNo).catch((err) => ({ status: 'UNKNOWN', err }));
    if (again.status === 'SUCCESS') return succeeded(refundId, i, again, a);
    if (again.status === 'PROCESSING') return { pending: true, summary: again.summary };
    const error = { code: d.errCode || 'UNKNOWN', msg: d.errMsg || e.message || '退款未受理' };
    return d.transient === false ? { failed: error, summary: d.summary } : { transient: error, summary: d.summary };
  }
  q = await pay.queryRefund(a.refundNo);
  if (q.status === 'SUCCESS') return succeeded(refundId, i, q, a);
  if (q.status === 'PROCESSING' || q.status === 'NOT_FOUND' || q.status === 'UNKNOWN')
    return { pending: true, summary: q.summary };
  if (q.status === 'CHANGE') return { failed: { code: 'CHANGE', msg: CHANGE_MSG }, summary: q.summary };
  return { transient: { code: q.status, msg: '微信退款待核对' }, summary: q.summary };
}
/** 一轮处理没有全部成功时记录进度：确定性失败进入 failed 终态并保存原因；暂时失败/处理中按退避推迟下一次核对。 */
async function recordRefundProgress(refundId, results) {
  const failedIdx = results.map((x, i) => (x && x.failed ? i : -1)).filter((i) => i >= 0);
  const transient = results.find((x) => x && x.transient);
  const failure = failedIdx.length ? results[failedIdx[0]].failed : null;
  const state = await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    if (!r || r.status !== 'processing') return null;
    const allocations = r.allocations.map((a, i) => {
      const x = results[i];
      if (!x || allocDone(a)) return a;
      const err = x.failed || x.transient;
      return {
        ...a,
        ...(x.failed ? { status: 'failed' } : {}),
        ...(err ? { errCode: err.code, error: err.msg } : {}),
        ...(x.summary ? { lastResponse: x.summary } : {}),
        lastCheckedAt: now(),
      };
    });
    const checkFails = transient ? (r.checkFails || 0) + 1 : r.checkFails || 0;
    const polls = (r.pendingPolls || 0) + (transient ? 0 : 1);
    const data = { allocations, checkFails, pendingPolls: polls, lastCheckedAt: now() };
    if (failure)
      Object.assign(data, {
        status: 'failed',
        failedAt: now(),
        error: failure.msg,
        lastError: { ...failure, at: now() },
        nextCheckAt: 0,
      });
    else {
      // 评审4 P3-3：限频（INVALID_REQ_TOO_MUCH 等）至少 1 分钟后再提交，不在退避为 0 的第一轮立刻重提。
      const wait = Math.max(
        backoff(transient ? checkFails : Math.min(polls, 6)),
        transient ? pay.retryAfterMs(transient.transient.code) : 0,
      );
      data.nextCheckAt = now() + wait;
      data.error = transient
        ? '微信退款暂未成功（' + transient.transient.code + '）：' + transient.transient.msg
        : '微信退款处理中';
      if (transient) data.lastError = { ...transient.transient, at: now() };
      data.needsAttention = checkFails >= ATTENTION_FAILS;
    }
    await tx.collection('refunds').doc(refundId).update({ data });
    return data;
  });
  const err = failure || (transient && transient.transient);
  if (state && err)
    await logError('refund', refundId, { code: err.code, message: err.msg }, { status: state.status || 'processing' });
}
const REFUND_LEASE_MS = 60e3;
/** 续租退款处理租约：仍是自己的租约才延长，返回是否续上。 */
async function renewRefundLease(refundId, token) {
  return txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    if (!r || r.processingToken !== token) return false;
    await tx
      .collection('refunds')
      .doc(refundId)
      .update({ data: { processingUntil: now() + REFUND_LEASE_MS, leaseRenewedAt: now() } });
    return true;
  });
}
async function processRefund(refundId) {
  const token = newId('lease');
  const claimed = await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    if (!r || r.status !== 'processing' || r.processingUntil > now()) return false;
    await tx
      .collection('refunds')
      .doc(refundId)
      .update({ data: { processingUntil: now() + REFUND_LEASE_MS, processingToken: token } });
    return true;
  });
  if (!claimed) return;
  try {
    const r = await getDoc('refunds', refundId);
    const results = [];
    for (let i = 0; i < r.allocations.length; i++) {
      if (allocDone(r.allocations[i])) {
        results.push({ ok: true });
        continue;
      }
      // R2 P3-6：每笔分配前续租（最坏 3 次微信调用），租约被别人接管就停下，不并行提交同一笔退款。
      if (i > 0 && !(await renewRefundLease(refundId, token))) return;
      try {
        results.push(await processAllocation(refundId, r, i, token));
      } catch (e) {
        results.push({
          transient: {
            code: String((e && e.code) || 'ERROR'),
            msg: String((e && e.message) || '退款待核对').slice(0, 120),
          },
        });
      }
      if (results[i].leaseLost) return;
    }
    const fresh = await getDoc('refunds', refundId);
    if (fresh.allocations.every(allocDone)) await finishRefund(refundId);
    else await recordRefundProgress(refundId, results);
  } finally {
    await txn(async (tx) => {
      const r = await read(tx, 'refunds', refundId);
      if (r && r.processingToken === token)
        await tx
          .collection('refunds')
          .doc(refundId)
          .update({ data: { processingUntil: 0 } });
    });
  }
}
async function refundLatePayment(p) {
  const id = lateRefundNo(p._id);
  const r = await txn((tx) =>
    reserveRefund(tx, {
      id,
      signature: p._id,
      amount: p.amount,
      purpose: 'late',
      openid: p.openid,
      orderId: p.orderId || '',
      operator: 'system',
      reason: '已撤销付款的晚到回调自动退回',
      items: [],
      goodsAmount: 0,
      shippingAmount: 0,
      mock: !!p.mock,
      paymentIds: [p._id],
    }),
  );
  await processRefund(r._id);
}

module.exports = {
  reserveRefund,
  completeAllocation,
  finishRefund,
  rotateRefundNo,
  amountMismatch,
  processRefund,
  refundLatePayment,
};
