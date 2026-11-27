// 评审5 P2-2/P3-4：退款结案后微信仍成功（撤销后成功、线下已退后又原路成功、换号后旧号成功）的补记、低频复查与店主结案。
// 依赖只到 base / wallet（refund-engine、refunds、maintenance 引用本模块，本模块不反向引用它们）。
const { C, _, bad, now, txn, getDoc, getSettings, str, logError, logFail } = require('../common');
const pay = require('../pay');
const model = require('../order-model');
const { requireOwner } = require('../auth');
const { WECHAT_STEP_MS, hasTime, read } = require('./base');
const { changeConsumption, ledger, saveUser, userIn } = require('./wallet');

// ---------- 低频复查队列（refunds.watchNos / watchNextAt） ----------
/** 复查时间点：从登记起 1 小时、6 小时、24 小时、7 天各查一次。 */
const WATCH_STEPS_MS = [3600e3, 6 * 3600e3, 24 * 3600e3, 7 * 24 * 3600e3];
/** 登记需要复查的退款号（纯函数）：与已有的合并去重，从现在重新起算。entries 为 [{ no, index }]。 */
function watchPatch(r, entries) {
  const list = [...((r && r.watchNos) || [])];
  for (const e of entries) if (e.no && !list.some((x) => x.no === e.no)) list.push({ no: e.no, index: e.index });
  if (!list.length) return {};
  const t = now();
  return { watchNos: list, watchStep: 0, watchFrom: t, watchNextAt: t + WATCH_STEPS_MS[0] };
}

// ---------- 补记 ----------
const KIND_NOTE = {
  after_cancel: '退款已撤销但微信仍退款成功，按微信成功补记',
  after_offline: '已按线下已退结案，微信又原路退款成功（双退），补记微信退款',
  retired_no: '换号重试后旧退款号也成功（双退），补记微信退款',
};
/** 补记打断进行中改单时写在改单上的说明。 */
const STALE_CHANGE_REASON = '改单报价后补记了一笔结案后微信仍成功的退款，原报价已过时';
/**
 * 评审6 P2-1：补记会给订单 version +1（这是防止按过时报价生效的守卫：报价按补记前的已退金额与剩余件数算，
 * 照原报价生效会覆盖补记重新占用的退款额度，所以不能只记钱不改 version）。订单上有进行中的改单时，同一事务里给改单标 staleAt：
 * 还在等补款的立即到期（顾客不能再付，维护下一轮查单关单后撤销、返库解锁，店主按新金额重新改单）；
 * 已付/无差价/退差价的进入「未生效的改单」由店主用 resolveStuckChange 结案（撤销并原路退补款，或按原报价生效）。
 */
async function markPendingChangeStale(tx, o) {
  if (!o.pendingChangeId) return;
  const c = await read(tx, 'order_changes', o.pendingChangeId);
  if (!c || ['applied', 'cancelled'].includes(c.status) || c.staleAt) return;
  const data = { staleAt: now(), staleReason: STALE_CHANGE_REASON };
  if (c.status === 'awaiting_payment' && c.expireAt > now()) data.expireAt = now();
  await tx.collection('order_changes').doc(c._id).update({ data });
}
/** 撤销后补记：重新占用订单商品/运费退款额度（每笔退款只占一次），会员消费同步减少。 */
async function bookOrderAfterCancel(tx, r, amount, levels) {
  const o = await read(tx, 'orders', r.orderId);
  if (!o) return 0;
  await markPendingChangeStale(tx, o);
  const data = { refundAmount: (o.refundAmount || 0) + amount, version: (o.version || 0) + 1 };
  if (r.purpose === 'order' && !r.afterCloseItemsBooked) {
    const items = o.items.map((l) => {
      const x = (r.items || []).find((s) => s.lineId === model.lineIdOf(l));
      return x
        ? { ...l, refundedQty: (l.refundedQty || 0) + x.qty, refundedAmount: (l.refundedAmount || 0) + x.amount }
        : l;
    });
    data.items = items;
    data.shippingRefundedAmount = (o.shippingRefundedAmount || 0) + (r.shippingAmount || 0);
    if (r.shippingRefundBatchId && r.shippingAmount)
      data.mergedShippingRefunded = (o.mergedShippingRefunded || 0) + r.shippingAmount;
    if (items.every((l) => l.qty === (l.refundedQty || 0)) && !model.hasFinancialLock(o)) {
      data.status = 'refunded';
      data.finishedAt = now();
    }
    if (r.goodsAmount) {
      await changeConsumption(tx, o.openid, -r.goodsAmount, levels, !!r.mock);
      await ledger(tx, 'sales-refund-' + r._id, {
        type: 'sale_adjustment',
        openid: o.openid,
        orderId: o._id,
        amount: r.goodsAmount,
        mock: !!r.mock,
        salesDelta: -r.goodsAmount,
        note: '撤销后微信仍退款成功，补记退商品减少净消费',
      });
    }
  }
  await tx.collection('orders').doc(o._id).update({ data });
  return amount;
}
/** 充值本金退款撤销后微信仍成功：累计已退，余额够就扣回（写流水），不够标记待店主处理。 */
async function bookTopupAfterCancel(tx, r, amount) {
  const topup = await read(tx, 'topups', r.topupId);
  if (topup)
    await tx
      .collection('topups')
      .doc(topup._id)
      .update({ data: { refundedAmount: (topup.refundedAmount || 0) + amount } });
  const u = await userIn(tx, r.openid);
  const lot = u.walletLots.find((l) => l.topupId === r.topupId);
  if (!lot || lot.available < amount || u.balance - u.frozenBalance < amount) return { walletRecoverPending: true };
  lot.available -= amount;
  u.balance -= amount;
  await saveUser(tx, u);
  await ledger(tx, 'topup-wallet-refund-extra-' + r._id, {
    type: 'balance_refund',
    openid: r.openid,
    topupId: r.topupId,
    refundId: r._id,
    mock: !!r.mock,
    amount,
    walletDelta: -amount,
    note: '撤销后微信仍退还充值本金，扣回余额',
  });
  return {};
}
/** 判断这次微信成功属于哪一类（纯函数）；当前号仍在正常流程（处理中/失败/已成功）返回 ''。 */
function successKind(r, a, no) {
  if (no === a.refundNo) {
    if (a.status === 'cancelled') return 'after_cancel';
    return a.status === 'offline' ? 'after_offline' : '';
  }
  return r.status === 'cancelled' && a.status === 'cancelled' ? 'after_cancel' : 'retired_no';
}
/** 微信实际退款金额（查退款给出的合法金额优先，否则按分配金额，纯函数）。 */
const wxAmountOf = (wx, a) => (wx && Number.isSafeInteger(wx.amount) && wx.amount > 0 ? wx.amount : a.amount);
/** 补记一笔微信退款流水（现金流 -金额），按退款号幂等。 */
function extraLedger(tx, r, p, no, amount, kind) {
  const live = p.transactionId !== 'MOCK' && !p.mock;
  return ledger(tx, 'refund-extra-' + no, {
    type: 'refund',
    openid: r.openid,
    orderId: r.orderId || '',
    topupId: r.topupId || '',
    paymentId: p._id,
    refundId: r._id,
    refundNo: no,
    paymentMethod: 'wechat',
    amount,
    cashDelta: live ? -amount : 0,
    walletDelta: 0,
    extra: kind,
    mock: !live,
    note: KIND_NOTE[kind],
  });
}
/** 订单/充值一侧的补记，返回要写回退款单的字段。 */
async function bookTarget(tx, r, kind, amount, levels) {
  if (r.purpose === 'topup' && kind === 'after_cancel') return bookTopupAfterCancel(tx, r, amount);
  if (!r.orderId || r.purpose === 'late') return {};
  const target = kind === 'after_cancel' ? r : { ...r, purpose: 'extra' };
  const orderAmount = await bookOrderAfterCancel(tx, target, amount, levels);
  return {
    afterCloseOrderAmount: (r.afterCloseOrderAmount || 0) + orderAmount,
    ...(kind === 'after_cancel' && r.purpose === 'order' ? { afterCloseItemsBooked: true } : {}),
  };
}
/**
 * 在一个事务里补记结案后的微信退款成功：退款流水（现金流 -金额）、付款累计已退（重新占用可退额度）、订单累计退款；
 * 撤销后成功的另把该笔退款的商品/运费额度重新占上，防止同一件商品再退一次。标 wechatSuccessAfterClose 进首页告警，店主核对后结案。幂等（按退款号）。
 */
async function bookWechatSuccess(refundId, index, no, wx) {
  const s = await getSettings();
  const booked = await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    const a = r && r.allocations[index];
    if (!a || (r.extraRefunds || []).some((x) => x.refundNo === no)) return null;
    const kind = successKind(r, a, no);
    if (!kind) return null;
    r._id = refundId;
    const p = await read(tx, 'payments', a.paymentId);
    if (!p) bad('退款付款记录需要核对');
    const amount = wxAmountOf(wx, a);
    await tx
      .collection('payments')
      .doc(p._id)
      .update({ data: { refundedAmount: (p.refundedAmount || 0) + amount } });
    await extraLedger(tx, r, p, no, amount, kind);
    const data = await bookTarget(tx, r, kind, amount, s.memberLevels);
    if (kind === 'after_cancel' && no === a.refundNo) {
      const next = { ...a, status: 'success', afterClose: true, finishedAt: now() };
      data.allocations = r.allocations.map((x, i) => (i === index ? next : x));
    }
    Object.assign(data, {
      extraRefunds: [...(r.extraRefunds || []), { refundNo: no, index, amount, kind, foundAt: now() }],
      wechatSuccessAfterClose: now(),
      wechatSuccessIndex: index,
      watchNos: (r.watchNos || []).filter((x) => x.no !== no),
    });
    await tx.collection('refunds').doc(refundId).update({ data });
    return { kind, amount };
  });
  if (booked)
    await logError('refund', refundId, {
      code: booked.kind === 'after_cancel' ? 'SUCCESS_AFTER_CLOSE' : 'DOUBLE_REFUND',
      message: KIND_NOTE[booked.kind] + '（' + no + '），请到商户平台核对后在资金页结案',
    });
  return booked;
}

// ---------- 维护：低频复查 ----------
/** 复查一笔退款登记的旧号/结案号：微信成功即补记并告警；按 1h/6h/24h/7d 推进，查完 4 次（或没号了）停止。 */
async function checkRefundWatch(refundId) {
  const r = await getDoc('refunds', refundId);
  if (!r || !r.watchNextAt) return;
  const found = [];
  let processing = false;
  for (const w of r.watchNos || []) {
    const q = await pay.queryRefund(w.no).catch(() => ({ status: 'UNKNOWN' }));
    if (q.status === 'SUCCESS') found.push({ ...w, q });
    else if (q.status === 'PROCESSING') processing = true;
  }
  for (const f of found) await bookWechatSuccess(refundId, f.index, f.no, f.q);
  await txn(async (tx) => {
    const cur = await read(tx, 'refunds', refundId);
    if (!cur) return;
    const left = (cur.watchNos || []).filter((x) => !found.some((f) => f.no === x.no));
    const data = { watchNos: left, watchCheckedAt: now() };
    if (cur.watchFrom === r.watchFrom) {
      const step = (cur.watchStep || 0) + 1;
      data.watchStep = step;
      if (!left.length) data.watchNextAt = 0;
      else if (step < WATCH_STEPS_MS.length) data.watchNextAt = cur.watchFrom + WATCH_STEPS_MS[step];
      // 最后一次仍在处理中：再等一天，不丢下
      else data.watchNextAt = processing ? now() + WATCH_STEPS_MS[2] : 0;
    }
    await tx.collection('refunds').doc(refundId).update({ data });
  });
}
async function maintainRefundWatch(deadline) {
  const t = now();
  const list = await C('refunds')
    .where(_.and([{ watchNextAt: _.gt(0) }, { watchNextAt: _.lte(t) }]))
    .orderBy('watchNextAt', 'asc')
    .limit(10)
    .get();
  for (const r of list.data) {
    if (!hasTime(deadline, ((r.watchNos || []).length + 1) * WECHAT_STEP_MS() + 3e3)) return false;
    await checkRefundWatch(r._id).catch(logFail('refund-watch', r._id));
  }
  return true;
}

// ---------- 店主结案 ----------
/** 店主核对过结案后微信仍成功的退款（已自动补记），填写说明后消除首页告警。 */
async function resolveOrphanRefund(operator, { id, note } = {}) {
  await requireOwner(operator);
  note = str(note, 200);
  if (note.length < 2) bad('请填写核对说明（如已向顾客追回、确认多退等）');
  id = str(id, 64);
  return txn(async (tx) => {
    const r = await read(tx, 'refunds', id);
    if (!r) bad('退款记录不存在');
    if (!(r.wechatSuccessAfterClose > 0)) return { ok: true, alreadyResolved: true };
    await tx
      .collection('refunds')
      .doc(id)
      .update({
        data: {
          wechatSuccessAfterClose: 0,
          orphanResolvedAt: now(),
          orphanResolvedBy: operator,
          orphanResolutionNote: note,
        },
      });
    return { ok: true };
  });
}

module.exports = {
  WATCH_STEPS_MS,
  STALE_CHANGE_REASON,
  watchPatch,
  successKind,
  bookWechatSuccess,
  checkRefundWatch,
  maintainRefundWatch,
  resolveOrphanRefund,
};
