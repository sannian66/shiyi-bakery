// 付款：入账（订单/改单补款/充值）、查单核验与付款人核对、关单、未付款订单结算与超时取消、余额/微信付款发起。
const crypto = require('crypto');
const { C, _, bad, BizError, now, txn, cnDate, getDoc, getSettings, logError, logFail } = require('../common');
const pay = require('../pay');
const model = require('../order-model');
const shop = require('../../shop.config');
const stock = require('../stock');
const changeCommit = require('../change-commit');
const {
  WECHAT_STEP_MS,
  hasTime,
  isLivePayment,
  newId,
  payerReview,
  paymentMayExist,
  read,
  timeLeft,
} = require('./base');
const {
  changeConsumption,
  consumeWallet,
  latePaymentLedger,
  ledger,
  saveUser,
  userIn,
  walletSummary,
} = require('./wallet');
const { ensureLegacyPayment, ensurePayment } = require('./payment-docs');
const { refundLatePayment } = require('./refund-engine');
/**
 * 取餐号。普通点单按付款日编号（001 起）。评审5-订单 P3-4：团购到店单按“领取日”统一编号并加“T”前缀（T001 起），
 * 跨日付款、同一天来取的团购单不再撞号，也不与当天普通点单的号重复；没有领取窗口的旧团按付款日。
 */
async function nextPickupNo(tx, o) {
  const group = model.orderShape(o).source === 'group';
  const day = cnDate(group && Number(o.pickupStartAt) > 0 ? Number(o.pickupStartAt) : now());
  const key = (group ? 'pickup-group-' : 'pickup-') + day;
  const c = await read(tx, 'counters', key);
  const seq = ((c && c.seq) || 0) + 1;
  await tx.collection('counters').doc(key).set({ data: { seq } });
  return (group ? 'T' : '') + String(seq).padStart(3, '0');
}
async function paidOrderIn(tx, order, payment, levels) {
  const o = await read(tx, 'orders', order._id);
  if (!o || !['unpaid', 'cancelled'].includes(o.status)) return false;
  const data = {
    status: 'paid',
    paidAt: now(),
    transactionId: payment.transactionId || '',
    paymentMethod: payment.method,
    paidAmount: (o.paidAmount || 0) + payment.amount,
    refundAmount: o.refundAmount || 0,
    paymentIds: [...new Set([...(o.paymentIds || []), payment._id])],
    mock: !!payment.mock,
    preparationStatus: 'queued',
    verificationCode: crypto.randomBytes(8).toString('hex'),
  };
  if (o.status === 'cancelled') data.paidAfterCancel = true;
  const f = model.orderShape(o).fulfillment;
  if (f === 'dinein' || f === 'pickup') data.pickupNo = await nextPickupNo(tx, o);
  await tx.collection('orders').doc(o._id).update({ data });
  const goodsNet = o.goodsAmount - (o.discountAmount || 0);
  await changeConsumption(tx, o.openid, goodsNet, levels, !!payment.mock);
  await ledger(tx, 'payment-' + payment._id, {
    type: payment.method === 'balance' ? 'balance_consume' : 'payment',
    openid: o.openid,
    orderId: o._id,
    paymentId: payment._id,
    paymentMethod: payment.method,
    amount: payment.amount,
    cashDelta: payment.method === 'wechat' && payment.transactionId !== 'MOCK' ? payment.amount : 0,
    walletDelta: payment.method === 'balance' ? -payment.amount : 0,
    salesDelta: goodsNet,
    mock: !!payment.mock,
    note: '订单付款',
  });
  return true;
}
/** 入账写回付款记录的字段（纯函数）。 */
function paidPaymentData(p, transactionId, verified) {
  const data = {
    status: 'paid',
    paidAt: now(),
    transactionId,
    method: p.method || 'wechat',
    mock: p.environment === 'mock' || transactionId === 'MOCK',
  };
  // 评审3 P2-1：微信付款时间（查单 time_end，或回调带来的 time_end）落库，微信对账单按它归日，跨零点入账不再误报。
  if (verified && verified.wxPaidAt > 0) data.wxPaidAt = verified.wxPaidAt;
  if (verified && verified.review)
    Object.assign(data, { reviewRequired: true, reviewReason: verified.review, reviewAt: now() });
  return data;
}
/** 付款晚到（目标已取消/撤销/换了付款单）：标记需要自动原路退回并记待退流水。 */
async function markLatePayment(tx, p, transactionId, note) {
  await tx
    .collection('payments')
    .doc(p._id)
    .update({ data: { automaticRefundRequired: true } });
  await latePaymentLedger(tx, p, transactionId, note);
  return { changed: true, payment: p, late: true };
}
async function applyOrderPayment(tx, p, transactionId, levels) {
  const o = await read(tx, 'orders', p.orderId);
  // 已取消（库存已返还）的订单不再改成已付款，晚到付款自动原路退回，避免超卖。
  if (o && o.status !== 'cancelled' && (!o.currentPaymentId || o.currentPaymentId === p._id)) {
    await paidOrderIn(tx, o, p, levels);
    return null;
  }
  return markLatePayment(
    tx,
    p,
    transactionId,
    o && o.status === 'cancelled' ? '订单已取消付款晚到待退' : '已撤销付款晚到待退',
  );
}
async function applyTopupPayment(tx, p, transactionId) {
  const topup = await read(tx, 'topups', p.targetId);
  if (!topup || topup.status !== 'unpaid') return markLatePayment(tx, p, transactionId, '充值晚到待退');
  const u = await userIn(tx, p.openid);
  u.balance += p.amount;
  u.walletLots.push({ topupId: topup._id, available: p.amount, mock: !!p.mock });
  await saveUser(tx, u);
  await tx
    .collection('topups')
    .doc(topup._id)
    .update({ data: { status: 'paid', paidAt: now(), paymentId: p._id, mock: !!p.mock } });
  await ledger(tx, 'payment-' + p._id, {
    type: 'topup',
    openid: p.openid,
    topupId: topup._id,
    paymentId: p._id,
    paymentMethod: 'wechat',
    amount: p.amount,
    walletDelta: p.amount,
    cashDelta: transactionId === 'MOCK' ? 0 : p.amount,
    mock: !!p.mock,
    note: '等额充值',
  });
  return null;
}
async function applyChangePayment(tx, p, transactionId) {
  const change = await read(tx, 'order_changes', p.targetId);
  // 评审5 P3-2：只认改单当前的补款单；被换下的旧付款单、改单已撤销/已生效后才到账的补款都按晚到付款自动原路退回。
  if (!change || change.status !== 'awaiting_payment' || (change.paymentId && change.paymentId !== p._id))
    return markLatePayment(tx, p, transactionId, '改单补款晚到待退');
  const o = await read(tx, 'orders', p.orderId);
  if (!o || o.pendingChangeId !== change._id) return markLatePayment(tx, p, transactionId, '改单补款晚到待退');
  await tx
    .collection('orders')
    .doc(o._id)
    .update({
      data: {
        paidAmount: (o.paidAmount || o.total) + p.amount,
        paymentIds: [...new Set([...(o.paymentIds || [o.orderNo]), p._id])],
      },
    });
  await tx
    .collection('order_changes')
    .doc(change._id)
    .update({ data: { status: 'paid', paidAt: now() } });
  await ledger(tx, 'payment-' + p._id, {
    type: p.method === 'balance' ? 'balance_consume' : 'payment',
    openid: p.openid,
    orderId: p.orderId,
    paymentId: p._id,
    paymentMethod: p.method,
    amount: p.amount,
    cashDelta: p.method === 'wechat' && transactionId !== 'MOCK' ? p.amount : 0,
    walletDelta: p.method === 'balance' ? -p.amount : 0,
    mock: !!p.mock,
    note: '改单补款',
  });
  return null;
}
async function markPaymentPaid(paymentNo, transactionId, verified) {
  const settings = await getSettings();
  const result = await txn(async (tx) => {
    const p = await read(tx, 'payments', paymentNo);
    if (!p) bad('付款记录不存在');
    if (p.status === 'paid') return { changed: false, payment: p };
    if (verified && (verified.amount !== p.amount || verified.openid !== p.openid))
      bad('付款金额或付款人不一致，请核对'); // R2 P3-7：正式付款必须有付款人
    const data = paidPaymentData(p, transactionId, verified);
    await tx.collection('payments').doc(paymentNo).update({ data });
    Object.assign(p, data);
    let late = null;
    if (p.purpose === 'order') late = await applyOrderPayment(tx, p, transactionId, settings.memberLevels);
    else if (p.purpose === 'topup') late = await applyTopupPayment(tx, p, transactionId);
    else if (p.purpose === 'change') late = await applyChangePayment(tx, p, transactionId);
    return late || { changed: true, payment: p };
  });
  if (result.late) await refundLatePayment(result.payment);
  // 评审4 P3-3：钱已入账，生效失败记 commitError 退避重试，不抛给回调/顾客
  else if (result.payment.purpose === 'change') await changeCommit.commitOrDefer(result.payment.targetId);
  return result.changed;
}
/** 已入账但缺微信付款时间的记录，用回调带来的 time_end 补上（只补不改）。 */
async function backfillWxPaidAt(p, hint) {
  const t = hint && pay.wxTimeMs(hint.timeEnd);
  if (!t || p.wxPaidAt || !isLivePayment(p)) return;
  await C('payments')
    .doc(p._id)
    .update({ data: { wxPaidAt: t } })
    .catch(logFail('wx-paid-at', p._id));
}
async function verifyPayment(paymentNo, hint) {
  let p = await getDoc('payments', paymentNo);
  if (!p) {
    const o = await getDoc('orders', paymentNo);
    if (!o) return { ok: false };
    p = await txn((tx) => ensureLegacyPayment(tx, o));
  }
  if (p.status === 'paid') {
    await backfillWxPaidAt(p, hint);
    if (p.automaticRefundRequired) await refundLatePayment(p);
    if (p.purpose === 'change') await changeCommit.commitOrDefer(p.targetId); // 评审4 P3-3
    return { ok: true };
  }
  // 模拟付款记录从不向微信查单；正式付款记录无论当前是否切到模拟模式都必须查单，不能吞掉真实付款。
  if (!isLivePayment(p)) return { ok: false };
  const q = await pay.query(p.paymentNo || paymentNo);
  if (!q.paid) return { ok: false, state: q.state };
  // 金额、单号不一致，或明确的小程序付款人（sub_openid）与下单人不一致：不入账，落库告警，由店主 resolvePaymentIssue 结案。
  const review = payerReview(q, p);
  if (!Number.isSafeInteger(q.amount) || q.amount !== p.amount || q.paymentNo !== p.paymentNo || review === false) {
    // RM14：落库告警（首页资金告警读取 verifyErrorAt），再抛错等下一次核对。
    const why =
      q.amount !== p.amount
        ? '微信金额 ' + q.amount + ' / 记录 ' + p.amount
        : q.paymentNo !== p.paymentNo
          ? '单号不一致'
          : '付款人与下单人不一致';
    await C('payments')
      .doc(p._id)
      .update({ data: { verifyErrorAt: now(), verifyError: why } })
      .catch(logFail('verify-mismatch', p._id));
    bad('微信付款金额或归属不一致，请核对');
  }
  const wxPaidAt = q.wxPaidAt || pay.wxTimeMs(hint && hint.timeEnd);
  // 评审3 P2-4：付款人缺失或来源不确定时，金额与单号一致即入账（不能因为字段形态让正式环境全部拒单），同时进入待人工核实队列并告警。
  await markPaymentPaid(paymentNo, q.transactionId, {
    ...q,
    openid: review ? p.openid : q.openid,
    wxPaidAt,
    review: review || '',
  });
  if (review)
    await logError(
      'payment-review',
      p._id,
      { code: 'PAYER_UNVERIFIED', message: review },
      { payerField: q.payerField || '' },
    );
  return { ok: true };
}
/** 微信侧可能已有此付款单时先查单再关单；已付款则入账并返回 paid，调用方不得取消。 */
async function closeWechatPayment(p) {
  if (!paymentMayExist(p)) return { skipped: true };
  const q = await pay.query(p.paymentNo);
  if (q.paid) {
    await verifyPayment(p._id);
    return { paid: true };
  }
  const c = await pay.close(p.paymentNo);
  if (c.paid) {
    const v = await verifyPayment(p._id);
    if (!v.ok) bad('微信显示该单已付款，正在核对，请稍后刷新');
    return { paid: true };
  }
  return { closed: true, state: q.state };
}
/** 取消未付款订单（顾客取消、超时任务、临期付款共用）：先确认微信未付款并关单，再在事务里取消返库。 */
async function settleUnpaidOrder(o, reason) {
  const paymentId = o.currentPaymentId || o.orderNo;
  const p = await getDoc('payments', paymentId);
  if (p && p.status === 'balance_reserved') {
    await markPaymentPaid(p._id, 'BALANCE');
    return { paid: true };
  }
  if (p && p.status === 'paid') {
    await verifyPayment(p._id);
    return { paid: true };
  }
  if (p) {
    const w = await closeWechatPayment(p);
    if (w.paid) return { paid: true };
  } else if (!pay.isMock()) {
    // 早期订单没有独立付款记录：沿用旧逻辑按当前正式模式查单关单。
    const q = await pay.query(paymentId);
    if (q.paid) {
      await verifyPayment(paymentId);
      return { paid: true };
    }
    const c = await pay.close(paymentId);
    if (c.paid) bad('微信显示该单已付款，正在核对，请稍后刷新');
  }
  // R2 P3-1：把「事务外读到时是否已发起微信支付」交给取消事务；事务里发现期间被并发发起，就拒绝取消，下次重新查单关单。
  return {
    cancelled: await stock.cancelUnpaid(o._id, reason, paymentId, {
      initiatedSeen: !!(p && (p.initiatedAt || p.initiatingAt)),
    }),
  };
}
// 每页 30 单：每单可能查单+关单两次外部请求，配合 deadline 不超出定时任务 60 秒上限。
// 评审4 P3-8：开团瞬间几百张未付款单同时到期时，预算内继续取下一页（不调微信的模拟/未发起单只需一次事务），
// 最多 EXPIRE_MAX_PAGES 页；遇到需调微信而剩余时间不够、或一页里没有新单（都处理不了）就停，留给下一轮。
const EXPIRE_BATCH = 30;
const EXPIRE_MAX_PAGES = 10;
const EXPIRE_RETRY_MS = 5 * 60e3;
/** 超时未付款订单按到期先后处理；失败的单推迟 5 分钟再查，不会让同一批卡死单堵住后面的订单。 */
async function expireUnpaidOrders({ deadline } = {}) {
  const t = now();
  let cancelled = 0,
    deferred = 0,
    paid = 0;
  const seen = new Set();
  for (let page = 0; page < EXPIRE_MAX_PAGES && (page === 0 || timeLeft(deadline)); page++) {
    const list = await C('orders')
      .where(
        _.and([
          { status: 'unpaid' },
          { expireAt: _.lt(t) },
          _.or([{ expireCheckAt: _.exists(false) }, { expireCheckAt: _.lte(t) }]),
        ]),
      )
      .orderBy('expireAt', 'asc')
      .orderBy('_id', 'asc')
      .limit(EXPIRE_BATCH)
      .get();
    const fresh = list.data.filter((o) => !seen.has(o._id));
    if (!fresh.length) break;
    let stop = false;
    for (const o of fresh) {
      seen.add(o._id);
      if (!timeLeft(deadline)) {
        stop = true;
        break;
      }
      try {
        // R2 P3-6：可能调用微信的单（已发起微信支付或无付款记录的正式单）最坏要查单+关单两次，剩余时间不够就留给下一轮，
        // 不挤占同一请求里的退款时间；不会调用微信的单只需一次事务，照常处理。
        const p = await getDoc('payments', o.currentPaymentId || o.orderNo);
        const wechat = p ? paymentMayExist(p) : !pay.isMock();
        if (wechat && !hasTime(deadline, 2 * WECHAT_STEP_MS())) {
          stop = true;
          break;
        }
        const r = await settleUnpaidOrder(o, 'timeout');
        if (r.paid) paid++;
        else if (r.cancelled) cancelled++;
      } catch (e) {
        deferred++;
        await logError('expire', o._id, e);
        await C('orders')
          .doc(o._id)
          .update({
            data: {
              expireCheckAt: now() + EXPIRE_RETRY_MS,
              expireCheckFails: (o.expireCheckFails || 0) + 1,
              expireCheckError: String((e && e.message) || '查单失败').slice(0, 100),
            },
          })
          .catch(logFail('expire-defer', o._id));
      }
    }
    if (stop || list.data.length < EXPIRE_BATCH) break;
  }
  return { cancelled, deferred, paid };
}
async function switchPayment(openid, p, method) {
  if (p.purpose === 'topup') bad('充值只能使用微信付款');
  const w = await closeWechatPayment(p);
  if (w.paid) return { paid: true };
  return txn(async (tx) => {
    const current = await read(tx, 'payments', p._id);
    if (!current || current.openid !== openid) bad('付款记录不存在');
    if (current.status === 'paid') return { paid: true };
    if (current.status !== 'unpaid' || current.walletAllocations) bad('付款处理中，请稍后再操作');
    const id = newId('P');
    const next = await ensurePayment(tx, {
      id,
      openid,
      method,
      amount: current.amount,
      purpose: current.purpose,
      targetId: current.targetId,
      orderId: current.orderId,
      expireAt: current.expireAt,
      title: current.title,
      firstCreatedAt: current.firstCreatedAt || current.createdAt,
    });
    if (current.purpose === 'order') {
      const o = await read(tx, 'orders', current.orderId);
      if (!o || o.status !== 'unpaid' || (o.currentPaymentId || o.orderNo) !== current._id) bad('订单付款状态已变化');
      await tx
        .collection('orders')
        .doc(o._id)
        .update({ data: { currentPaymentId: id, paymentIds: [...new Set([...(o.paymentIds || [o.orderNo]), id])] } });
    } else {
      const c = await read(tx, 'order_changes', current.targetId);
      if (!c || c.status !== 'awaiting_payment' || c.paymentId !== current._id) bad('改单付款状态已变化');
      await tx
        .collection('order_changes')
        .doc(c._id)
        .update({ data: { paymentId: id } });
    }
    await tx
      .collection('payments')
      .doc(current._id)
      .update({ data: { status: 'cancelled', replacedBy: id } });
    return { payment: next };
  });
}
async function payRecord(openid, paymentNo, method, ctx) {
  if (!['wechat', 'balance'].includes(method)) bad('请选择微信或余额支付');
  let p = await getDoc('payments', paymentNo);
  if (!p || p.openid !== openid) bad('付款记录不存在');
  if (p.status === 'paid') return { paid: true };
  if (p.status === 'balance_reserved') {
    await markPaymentPaid(p._id, 'BALANCE');
    return { paid: true, balance: walletSummary(await getDoc('users', openid)).balance };
  }
  if (p.status !== 'unpaid' || p.expireAt <= now()) bad('付款单已关闭或超时');
  if (p.environment && (p.environment === 'mock') !== pay.isMock()) bad('支付环境已变化，请取消后重新下单');
  if (p.method && p.method !== method) {
    const switched = await switchPayment(openid, p, method);
    if (switched.paid) return { paid: true };
    return payRecord(openid, switched.payment._id, method, ctx);
  }
  if (method === 'balance') {
    if (p.purpose === 'topup') bad('充值只能使用微信付款');
    await txn(async (tx) => {
      const current = await read(tx, 'payments', paymentNo);
      if (current && ['balance_reserved', 'paid'].includes(current.status)) return;
      if (!current || current.status !== 'unpaid' || current.expireAt <= now()) bad('付款单已关闭或超时');
      if (current.method && current.method !== 'balance') bad('请继续使用已选择的付款方式');
      const u = await userIn(tx, openid);
      const allocations = await consumeWallet(tx, u, current.amount);
      await tx
        .collection('payments')
        .doc(paymentNo)
        .update({
          data: { method: 'balance', walletAllocations: allocations, status: 'balance_reserved', reservedAt: now() },
        });
    });
    // 失败也不释放已扣资金；maintenance 会完成已占用的付款，避免重复扣款。
    await markPaymentPaid(paymentNo, 'BALANCE');
    return { paid: true, balance: walletSummary(await getDoc('users', openid)).balance };
  }
  if (pay.isMock()) {
    await pay.assertMockConfirmed(); // R2 P3-9
    await txn(async (tx) => {
      const current = await read(tx, 'payments', paymentNo);
      if (!current || current.status !== 'unpaid' || current.expireAt <= now()) bad('付款单已关闭或超时');
      if (current.method && current.method !== 'wechat') bad('请继续使用已选择的付款方式');
      await tx
        .collection('payments')
        .doc(paymentNo)
        .update({ data: { method: 'wechat', initiatedAt: now() } });
    });
    await markPaymentPaid(paymentNo, 'MOCK');
    return { mock: true, paid: true };
  }
  // 先标记「发起中」并把付款期限补足到微信要求的至少5分钟（每笔最多比原期限多6分钟，不能无限续占库存）；
  // 统一下单成功后才写 initiatedAt，失败不会留下「已发起」的假记录。
  // 评审4 P3-2：第一次发起前把统一下单的业务参数（含 timeExpire、IP、标题）存进 wxOrderParams；上次超时没拿到结果时
  // 原样复用（微信要求重入参数一致），不重新计算过期时间。复用的过期时间不足 1 分钟就不再发起。
  const prepared = await txn(async (tx) => {
    const current = await read(tx, 'payments', paymentNo);
    if (!current || current.status !== 'unpaid' || current.expireAt <= now()) bad('付款单已关闭或超时');
    if (current.method && current.method !== 'wechat') bad('请继续使用已选择的付款方式');
    if (current.initiatedAt && current.wxPayment) return { reuse: current.wxPayment };
    if (current.wxOrderParams) {
      if (pay.wxTimeMs(current.wxOrderParams.timeExpire) < now() + REENTRY_MIN_MS)
        bad('付款时间不足，订单即将超时，请重新下单');
      await tx
        .collection('payments')
        .doc(paymentNo)
        .update({ data: { method: 'wechat', initiatingAt: now() } });
      return { payment: { ...current, method: 'wechat' }, reentry: true };
    }
    const cap =
      (current.firstCreatedAt || current.createdAt || now()) + shop.UNPAID_TIMEOUT_MIN * 60e3 + pay.MIN_PAY_WINDOW_MS;
    const needed = now() + pay.MIN_PAY_WINDOW_MS;
    if (needed > cap) bad('付款时间不足，订单即将超时，请重新下单');
    const expireAt = Math.max(current.expireAt, needed);
    const wxOrderParams = pay.unifiedParams({ ...current, expireAt }, openid, ctx);
    await tx
      .collection('payments')
      .doc(paymentNo)
      .update({ data: { method: 'wechat', initiatingAt: now(), expireAt, wxOrderParams } });
    if (expireAt > current.expireAt) await extendTargetExpire(tx, current, expireAt);
    return { payment: { ...current, method: 'wechat', expireAt, wxOrderParams } };
  });
  if (prepared.reuse) return { payment: prepared.reuse };
  let payment;
  try {
    payment = await pay.unifiedPayment(prepared.payment, openid, ctx);
  } catch (e) {
    await C('payments')
      .doc(paymentNo)
      .update({ data: { initiateFailedAt: now(), initiateError: String((e && e.message) || '').slice(0, 100) } })
      .catch(logFail('pay-initiate', paymentNo));
    // 复用的参数被微信明确拒绝（不是超时）：查单确认微信侧没有这笔单，才清掉存的参数，下次按新期限重新发起。
    if (prepared.reentry && e instanceof BizError)
      await forgetOrderParams(paymentNo).catch(logFail('pay-reentry', paymentNo));
    throw e;
  }
  const still = await txn(async (tx) => {
    const current = await read(tx, 'payments', paymentNo);
    if (!current || current.status !== 'unpaid') return false;
    await tx
      .collection('payments')
      .doc(paymentNo)
      .update({ data: { initiatedAt: now(), wxPayment: payment } });
    return true;
  });
  if (!still) {
    await pay.close(prepared.payment.paymentNo).catch(logFail('pay-close', paymentNo));
    bad('付款单已关闭或超时');
  }
  return { payment };
}
const REENTRY_MIN_MS = 60e3;
/** 评审4 P3-2：复用参数仍被拒时，确认微信侧没有这笔单（ORDERNOTEXIST）才清掉 wxOrderParams；查单失败或单已存在就保留（参数必须一致）。 */
async function forgetOrderParams(paymentNo) {
  const q = await pay.query(paymentNo);
  if (q.state !== 'NOTEXIST') return false;
  await txn(async (tx) => {
    const current = await read(tx, 'payments', paymentNo);
    if (current && current.status === 'unpaid' && !current.initiatedAt)
      await tx
        .collection('payments')
        .doc(paymentNo)
        .update({ data: { wxOrderParams: null } });
  });
  return true;
}
async function extendTargetExpire(tx, p, expireAt) {
  const target =
    p.purpose === 'order'
      ? ['orders', p.orderId || p.targetId]
      : p.purpose === 'change'
        ? ['order_changes', p.targetId]
        : ['topups', p.targetId];
  const doc = target[1] && (await read(tx, target[0], target[1]));
  if (doc && (doc.expireAt || 0) < expireAt) await tx.collection(target[0]).doc(doc._id).update({ data: { expireAt } });
}
async function payOrder(openid, { id, method = 'wechat' }, ctx) {
  const o = await getDoc('orders', id);
  if (!o || o.openid !== openid) bad('订单不存在');
  if (o.status !== 'unpaid') bad('订单已支付或已关闭');
  if (o.expireAt <= now()) {
    // 到期也要先查单关单；微信已付款就入账，不能直接取消返库。
    const r = await settleUnpaidOrder(o, 'timeout');
    if (r.paid) return { paid: true };
    bad('订单已超时，请重新下单');
  }
  const p = await txn((tx) => ensureLegacyPayment(tx, o));
  return payRecord(openid, o.currentPaymentId || p._id, method, ctx);
}

// 评审5 P3-5：顾客页面触发的查单（confirmPay / confirmTopup / confirmChange）同一付款单 CLIENT_QUERY_GAP_MS 内只查一次微信，
// 其余直接返回当前状态，免得反复点击耗商户号查单频率；时间记在付款单 clientQueryAt。回调、维护、店主结案不受限。
const CLIENT_QUERY_GAP_MS = 8e3;
async function verifyPaymentForClient(paymentId) {
  const p = await getDoc('payments', paymentId);
  const t = now();
  if (p && p.clientQueryAt > t - CLIENT_QUERY_GAP_MS && p.clientQueryAt <= t) return { ok: false, throttled: true };
  if (p)
    await C('payments')
      .doc(paymentId)
      .update({ data: { clientQueryAt: t } })
      .catch(logFail('payment', paymentId, { action: 'clientQueryAt' }));
  return verifyPayment(paymentId);
}
module.exports = {
  markPaymentPaid,
  verifyPayment,
  verifyPaymentForClient,
  CLIENT_QUERY_GAP_MS,
  closeWechatPayment,
  settleUnpaidOrder,
  expireUnpaidOrders,
  payRecord,
  payOrder,
};
