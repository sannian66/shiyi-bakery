// 评审3 P2-3：店主结案「卡住的付款」。两类：
// 1) 微信已收款但核验不一致（金额/付款人/单号）——verifyPayment 只写 verifyErrorAt 后拒绝入账；
// 2) 超时取消一直失败——常见原因是店主已在商户平台手工退款（trade_state=REFUND）或微信侧状态与本地不一致。
// 结案前先向微信查单，按真实状态只允许对应的处理方式，全程写 ledger（操作人、说明），按需取消订单返库。
// 只依赖 common / pay / auth / finance / orders / changes，不被它们反向依赖（不新增循环）。
const { C, _, bad, now, txn, getDoc, str } = require('./common');
const pay = require('./pay');
const finance = require('./finance');
const { lateRefundNo } = require('./finance/base');
const { CUSTOMER_NOTE } = require('./finance/views');
const { requireOwner } = require('./auth');
const orders = () => require('./orders');
const changes = () => require('./changes');

const RESOLUTIONS = ['confirm', 'refund', 'offline'];
const LABELS = {
  confirm: '确认入账',
  refund: '原路退回',
  offline: '线下已处理',
  verified: '核对一致自动入账',
  reviewed: '确认付款人无误',
};
const DAY_MS = 24 * 3600e3;
const ISSUE_LIMIT = 50;
const EXPIRE_STUCK_FAILS = 3;
const isWechat = (p) => (p.method || 'wechat') === 'wechat';

function publicIssue(p, extra = {}) {
  return {
    id: p._id,
    paymentId: p._id,
    orderId: p.orderId || '',
    purpose: p.purpose || '',
    amount: p.amount,
    status: p.status,
    verifyError: p.verifyError || '',
    reviewReason: p.reviewReason || '',
    createdAt: p.createdAt || 0,
    paidAt: p.paidAt || 0,
    resolution: p.resolution || '',
    resolutionNote: p.resolutionNote || '',
    resolvedAt: p.resolvedAt || 0,
    ...extra,
  };
}

/** id 可以是付款记录号，也可以是订单号（超时取消卡住的订单）。 */
async function findPayment(id) {
  if (!id) bad('请选择要结案的付款');
  const p = await getDoc('payments', id);
  if (p) return p;
  const o = await getDoc('orders', id);
  if (!o) bad('付款记录不存在');
  const found = await getDoc('payments', o.currentPaymentId || o.orderNo || o._id);
  return found || txn((tx) => finance.ensureLegacyPayment(tx, o));
}

/** 结案留痕：付款记录写结案字段（清掉核验告警），ledger 追加一条不影响金额的结案记录。 */
async function recordResolution(p, { operator, note, resolution, state }) {
  await txn(async (tx) => {
    await tx
      .collection('payments')
      .doc(p._id)
      .update({
        data: {
          resolution,
          resolutionNote: note,
          resolvedBy: operator,
          resolvedAt: now(),
          resolvedWxState: state || '',
          verifyErrorAt: 0,
          reviewRequired: false,
        },
      });
    await finance.ledger(tx, 'payment-resolve-' + p._id, {
      type: 'payment_resolution',
      openid: p.openid,
      orderId: p.orderId || '',
      topupId: p.purpose === 'topup' ? p.targetId : '',
      paymentId: p._id,
      amount: p.amount,
      operator,
      mock: false,
      ...(Number.isSafeInteger(p.wxAmount) ? { wxAmount: p.wxAmount } : {}),
      // 评审6-sec P3-1：结案方式、微信状态、金额差异与店主说明都是内部信息，只进 internalNote；顾客流水只见固定文案。
      note: CUSTOMER_NOTE.payment_resolution,
      internalNote:
        LABELS[resolution] +
        (state ? '（微信 ' + state + '）' : '') +
        amountNote(p.amount, Number.isSafeInteger(p.wxAmount) ? p.wxAmount : null) +
        (note ? '：' + note : ''),
    });
  });
}

/** 释放付款对应的业务单：未付款订单取消返库；充值单关闭；改单补款按原流程撤销。 */
async function releaseTarget(p, operator) {
  if (p.purpose === 'order') {
    const o = await getDoc('orders', p.orderId || p.targetId);
    if (o && o.status === 'unpaid' && (o.currentPaymentId || o.orderNo) === p._id)
      await orders().cancelUnpaid(o._id, 'payment_issue', p._id);
  } else if (p.purpose === 'topup') {
    await txn(async (tx) => {
      const t = await finance.read(tx, 'topups', p.targetId);
      if (t && t.status === 'unpaid')
        await tx
          .collection('topups')
          .doc(t._id)
          .update({ data: { status: 'closed', closedAt: now() } });
    });
  } else if (p.purpose === 'change') {
    const c = await getDoc('order_changes', p.targetId);
    if (c && c.status === 'awaiting_payment' && c.paymentId === p._id)
      await changes().cancelOrderChange(operator, { id: c._id });
  }
}

/** 查单金额是合法整数分且与记录不同：返回微信实收金额，否则 null。 */
const mismatchedAmount = (q, p) =>
  q && Number.isSafeInteger(q.amount) && q.amount >= 0 && q.amount !== p.amount ? q.amount : null;
const yuan = (fen) => (fen / 100).toFixed(2);
const amountNote = (local, wx) =>
  wx === null || wx === undefined
    ? ''
    : '（本地记录 ' + yuan(local) + ' 元，微信实收 ' + yuan(wx) + ' 元，按微信实收记账）';
/** 把微信已收（或已收后在商户平台退回）的钱按「晚到付款」入账：现金流 +金额，订单不受影响，随后原路退回或线下结案。 */
async function markLate(p, q, { resolution, note }) {
  return txn(async (tx) => {
    const cur = await finance.read(tx, 'payments', p._id);
    if (!cur) bad('付款记录不存在');
    if (cur.status === 'paid' && !cur.automaticRefundRequired && !cur.lateResolution)
      bad('这笔付款已经入账，请按订单退款处理');
    if (cur.status === 'paid') return cur;
    // 评审4 P3-4：微信实收与本地记录不一致时，现金流水按微信实收（查单 total_fee）记，付款记录原金额不改、另存 wxAmount。
    const wxAmount = mismatchedAmount(q, cur);
    const data = {
      status: 'paid',
      paidAt: now(),
      transactionId: q.transactionId || cur.transactionId || '',
      method: 'wechat',
      mock: false,
      automaticRefundRequired: resolution === 'refund',
      lateResolution: resolution,
      ...(q.wxPaidAt ? { wxPaidAt: q.wxPaidAt } : {}),
      ...(wxAmount === null ? {} : { wxAmount }),
    };
    await tx.collection('payments').doc(p._id).update({ data });
    await finance.latePaymentLedger(
      tx,
      { ...cur, ...data, amount: wxAmount === null ? cur.amount : wxAmount },
      data.transactionId,
      CUSTOMER_NOTE.late_resolution,
      '店主结案：' + LABELS[resolution] + amountNote(cur.amount, wxAmount) + '（' + note.slice(0, 60) + '）',
    );
    return { ...cur, ...data };
  });
}

/** 线下已处理：建一笔晚到退款并立即按「线下已退」落账（现金流 −金额，标 offline）；租约与远期核对时间防止维护任务向微信再提交。 */
async function offlineLateRefund(p, operator, note) {
  const id = lateRefundNo(p._id);
  const token = finance.newId('pi');
  // 评审4 P3-4：线下退出的也是微信实收金额（金额不一致结案时 markLate 记下的 wxAmount）。
  const amount = Number.isSafeInteger(p.wxAmount) ? p.wxAmount : p.amount;
  await txn((tx) =>
    finance.reserveRefund(tx, {
      id,
      signature: p._id,
      amount,
      purpose: 'late',
      openid: p.openid,
      orderId: p.orderId || '',
      operator,
      reason: '店主结案线下已处理',
      items: [],
      goodsAmount: 0,
      shippingAmount: 0,
      mock: false,
      paymentIds: [p._id],
      processingUntil: now() + 60e3,
      processingToken: token,
      nextCheckAt: now() + 7 * DAY_MS,
      needsAttention: true,
      error: '店主线下结案中',
    }),
  );
  const r = await getDoc('refunds', id);
  if (r.status !== 'processing' || r.processingToken !== token)
    bad('这笔付款已有退款在处理，请到「需要处理的退款」结案');
  for (let i = 0; i < r.allocations.length; i++) await finance.completeAllocation(id, i, { operator, note });
  await finance.finishRefund(id);
  await C('refunds')
    .doc(id)
    .update({ data: { resolution: 'offline', resolutionNote: note, resolvedBy: operator, resolvedAt: now() } });
}

async function resolvePaid(p, q, ctx) {
  const amountOk = q.amount === p.amount && q.paymentNo === p.paymentNo;
  if (amountOk && q.openid && q.openid === p.openid) {
    // 现在核对一致（例如之前查单字段缺失）：照常入账。
    await finance.verifyPayment(p._id);
    await recordResolution(p, { ...ctx, resolution: 'verified', state: q.state });
    return 'verified';
  }
  if (!amountOk && ctx.resolution !== 'offline')
    bad('微信金额或单号与记录不一致，只能到商户平台处理后选择「线下已处理」');
  if (p.purpose === 'change' && ctx.resolution !== 'confirm') {
    const c = await getDoc('order_changes', p.targetId);
    if (c && c.status === 'awaiting_payment') bad('改单补款尚未撤销：请选择「确认入账」，或等改单撤销后再处理');
  }
  if (ctx.resolution === 'confirm') {
    // 店主确认付款归属：按记录的下单人入账（金额、单号已核对一致）。
    await finance.markPaymentPaid(p._id, q.transactionId, { amount: p.amount, openid: p.openid, wxPaidAt: q.wxPaidAt });
    await recordResolution(p, { ...ctx, state: q.state });
    return 'confirmed';
  }
  await releaseTarget(p, ctx.operator);
  const late = await markLate(p, q, ctx);
  await recordResolution(late, { ...ctx, state: q.state });
  if (ctx.resolution === 'refund') await finance.refundLatePayment(late);
  else await offlineLateRefund(late, ctx.operator, ctx.note);
  return ctx.resolution === 'refund' ? 'refunding' : 'offline';
}

/** 店主已在商户平台退款（trade_state=REFUND）：钱进出都已发生，补记收款与线下退款，取消订单返库。 */
async function resolveRefundedInWechat(p, q, ctx) {
  if (ctx.resolution !== 'offline') bad('微信显示这笔付款已在商户平台退款，请选择「线下已处理」并填写说明');
  if (p.purpose === 'change') {
    const c = await getDoc('order_changes', p.targetId);
    if (c && c.status === 'awaiting_payment') bad('改单补款仍在等待付款，请等改单撤销后再结案');
  }
  await releaseTarget(p, ctx.operator);
  const late = await markLate(p, q, ctx);
  await recordResolution(late, { ...ctx, state: q.state });
  await offlineLateRefund(late, ctx.operator, '商户平台已退款：' + ctx.note);
  return 'offline';
}

/** 微信未收款（未支付/已关闭/不存在）：关单后取消订单返库、关闭充值单。 */
async function resolveUnpaid(p, q, ctx) {
  if (q.state === 'USERPAYING') bad('顾客正在付款，请稍后再结案');
  if (ctx.resolution !== 'offline')
    bad('微信显示这笔没有付款（' + (q.state || '未知') + '），请选择「线下已处理」关闭');
  const c = await pay.close(p.paymentNo || p._id);
  if (c.paid) bad('微信显示该单已付款，请稍后重新核对');
  await releaseTarget(p, ctx.operator);
  await C('payments')
    .doc(p._id)
    .update({
      data: {
        sweptAt: now(),
        wxClosedAt: now(),
        ...(p.purpose === 'topup' && p.status === 'unpaid' ? { status: 'closed' } : {}),
      },
    });
  await recordResolution(p, { ...ctx, state: q.state });
  return 'closed';
}

/** 已入账但付款人待人工核实（评审3 P2-4 降级入账）：店主核对后确认，退款走订单退款。 */
async function resolveReview(p, ctx) {
  if (ctx.resolution !== 'confirm') bad('这笔付款已入账，核对付款人后请选择「确认入账」；需要退款请在订单里退款');
  await recordResolution(p, { ...ctx, resolution: 'reviewed' });
  return 'reviewed';
}

/**
 * 店主结案一笔卡住的付款（参数 resolution）：
 * - confirm：微信已收款、金额单号一致但付款人对不上（或待核实）：确认归属后按下单人入账；
 * - refund：微信已收款：取消订单返库，按晚到付款原路退回付款人；
 * - offline：已在商户平台/线下处理：微信已收款或已在商户平台退款的，补记收款并按「线下已退」落账；微信未收款的关单取消。
 * confirm、offline 必须填写说明。先向微信查单，按真实状态只放行对应的处理方式。
 */
async function resolvePaymentIssue(operator, { id, resolution, note } = {}) {
  await requireOwner(operator);
  if (!RESOLUTIONS.includes(resolution)) bad('请选择确认入账、原路退回或线下已处理');
  note = str(note, 200);
  if (resolution !== 'refund' && note.length < 2) bad('请填写结案说明（核对依据、线下处理方式或凭证号）');
  const p = await findPayment(str(id, 64));
  if ((p.resolution && p.resolution !== 'reviewed') || p.lateResolution) return publicIssue(p, { result: 'already' });
  if (!finance.isLivePayment(p) || !isWechat(p)) bad('只有正式微信付款需要在这里结案');
  const ctx = { operator, note, resolution };
  let result;
  if (p.status === 'paid') {
    if (!p.reviewRequired) bad('这笔付款已正常入账，无需结案');
    result = await resolveReview(p, ctx);
  } else {
    if (!['unpaid', 'cancelled', 'closed'].includes(p.status)) bad('付款处理中，请稍后再结案');
    const q = await pay.query(p.paymentNo || p._id);
    if (q.paid) result = await resolvePaid(p, q, ctx);
    else if (q.state === 'REFUND') result = await resolveRefundedInWechat(p, q, ctx);
    else result = await resolveUnpaid(p, q, ctx);
  }
  return publicIssue(await getDoc('payments', p._id), { result });
}

/** 后台「需要核实的付款」：核验不一致未入账、超时取消多次失败的订单、降级入账待核实付款人。 */
async function paymentIssues(operator) {
  await requireOwner(operator);
  const [verify, stuck, review] = await Promise.all([
    C('payments')
      .where({ verifyErrorAt: _.gt(0), status: _.neq('paid') })
      .orderBy('verifyErrorAt', 'desc')
      .limit(ISSUE_LIMIT)
      .get(),
    C('orders')
      .where({ status: 'unpaid', expireCheckFails: _.gte(EXPIRE_STUCK_FAILS) })
      .limit(ISSUE_LIMIT)
      .get(),
    C('payments').where({ status: 'paid', reviewRequired: true }).orderBy('paidAt', 'desc').limit(ISSUE_LIMIT).get(),
  ]);
  const out = new Map();
  verify.data.forEach((p) =>
    out.set(p._id, publicIssue(p, { kind: 'verify', reason: p.verifyError || '付款核验不一致' })),
  );
  for (const o of stuck.data) {
    const pid = o.currentPaymentId || o.orderNo || o._id;
    if (out.has(pid)) continue;
    const p = await getDoc('payments', pid);
    out.set(
      pid,
      publicIssue(p || { _id: pid, orderId: o._id, purpose: 'order', amount: o.total, status: 'unpaid' }, {
        kind: 'expire',
        orderId: o._id,
        reason: '超时取消失败 ' + o.expireCheckFails + ' 次：' + (o.expireCheckError || '查单或关单失败'),
      }),
    );
  }
  review.data.forEach((p) =>
    out.set(p._id, publicIssue(p, { kind: 'review', reason: p.reviewReason || '付款人待核实' })),
  );
  return { issues: [...out.values()] };
}

module.exports = { resolvePaymentIssue, paymentIssues, RESOLUTIONS };
