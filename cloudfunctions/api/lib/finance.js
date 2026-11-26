// 付款、储值、退款及追加式流水。外部微信调用不放进数据库事务。
const crypto = require('crypto');
const {
  C,
  _,
  bad,
  BizError,
  now,
  txn,
  cnDate,
  cnDayStart,
  getDoc,
  txGet,
  getAllCapped,
  getSettings,
  str,
  logError,
  logFail,
} = require('./common');
const pay = require('./pay');
const wxbill = require('./wxbill');
const model = require('./order-model'); // 订单形状/锁后补状态只依赖 order-model，不经 orders（减少循环）
const shop = require('../shop.config');
const newId = (prefix) => prefix + now().toString(36) + crypto.randomBytes(6).toString('hex');
// 只把「文档不存在」当 null；读失败（网络、限流）让事务整体失败，避免把空档案写回覆盖用户。
const read = (tx, coll, id) => txGet(tx, coll, id);
const timeLeft = (deadline) => !deadline || now() < deadline;
// RO2：开始一项可能调用微信的工作前，剩余时间必须够它的最坏耗时（每次支付接口有 PAY_TIMEOUT_MS 显式超时）。
const hasTime = (deadline, ms) => !deadline || deadline - now() >= ms;
const WECHAT_STEP_MS = () => pay.PAY_TIMEOUT_MS || 8e3;
const REFUND_RESERVE_MS = () => 3 * WECHAT_STEP_MS() + 3e3; // 查退款 + 申请退款 + 复查
// 维护队列退避（RM2/RC8）：第 1 次失败下一轮（约 2 分钟后）再查，之后 2、4、8… 分钟，最长 6 小时；连续失败 5 次标记需要关注。
const RETRY_BASE_MS = 2 * 60e3;
const RETRY_MAX_MS = 6 * 3600e3;
const ATTENTION_FAILS = 5;
const backoff = (fails) => (fails <= 1 ? 0 : Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (fails - 2)));
const due = (t) => _.or([{ nextCheckAt: _.exists(false) }, { nextCheckAt: _.lte(t) }]);
// 付款记录自身的环境决定是否走微信查单/关单，不跟当前全局模拟开关变化。
const isLivePayment = (p) => !!p && (p.environment ? p.environment === 'live' : !p.mock && p.transactionId !== 'MOCK');
/** 事务里读到的付款记录在事务外读取之后才被发起微信支付（R2 P3-1）：取消/撤销必须先重新查单关单。 */
const initiatedSince = (seen, p) =>
  !seen && isLivePayment(p) && (p.method || 'wechat') === 'wechat' && !!(p.initiatedAt || p.initiatingAt);
const paymentMayExist = (p) =>
  isLivePayment(p) && (p.method || 'wechat') === 'wechat' && !!(p.initiatedAt || p.initiatingAt);
const money = (v, allowZero = false) => {
  if (!Number.isSafeInteger(Number(v)) || Number(v) < (allowZero ? 0 : 1)) bad('金额必须为有效的分');
  return Number(v);
};
const operationId = (kind, openid, target, requestId) =>
  requestId
    ? kind +
      crypto
        .createHash('sha256')
        .update([openid, target, str(requestId, 100)].join(':'))
        .digest('hex')
        .slice(0, 28)
    : newId(kind);
// 店员/店主判断统一在 lib/auth.js（评审2 P2-8），这里不再各写一份。
const { requireAdmin, requireOwner, isOwner: isOwnerOperator } = require('./auth');
const staffLimit = () => Number(shop.STAFF_REFUND_LIMIT) || 0;
const staffDailyLimit = () =>
  shop.STAFF_DAILY_REFUND_LIMIT === undefined ? staffLimit() * 3 : Number(shop.STAFF_DAILY_REFUND_LIMIT) || 0;
const yuan = (fen) => '¥' + fen / 100;
/** 店员单笔退款超过 STAFF_REFUND_LIMIT 需要店主操作；0 或未配置 = 不限制。返回 code:'NEED_OWNER'（RM10）。 */
function assertRefundAllowed(amount, ownerOk) {
  const limit = staffLimit();
  if (limit > 0 && amount > limit && !ownerOk) bad('单笔退款超过 ' + yuan(limit) + '，需要店主操作', 'NEED_OWNER');
}
/**
 * RM3：店员退款三道限额（店主不受限）：单笔、同一订单店员累计、店员当日累计（北京时间）。
 * 在预留退款的同一事务里累加计数，返回 staffCharge 记到退款单上，撤销退款时扣回。
 * parts：[{ order, amount }]，合并退邮费时一次传多单。
 */
async function chargeStaffRefund(tx, { operator, ownerOk, parts }) {
  const limit = staffLimit();
  const daily = staffDailyLimit();
  // R2 P3-3：单笔/单订单（STAFF_REFUND_LIMIT）与当日累计（STAFF_DAILY_REFUND_LIMIT）各自独立生效，任一为 0 只关掉它自己。
  if (ownerOk || (limit <= 0 && daily <= 0)) return null;
  const total = parts.reduce((s, x) => s + x.amount, 0);
  assertRefundAllowed(total, false);
  for (const { order, amount } of parts) {
    if (limit > 0 && order && (order.opRefundTotal || 0) + amount > limit) {
      bad('本单店员累计退款将超过 ' + yuan(limit) + '，需要店主操作', 'NEED_OWNER');
    }
  }
  const day = cnDate();
  const dayId =
    'staff-refund-' + day + '-' + crypto.createHash('sha256').update(String(operator)).digest('hex').slice(0, 16);
  const c = await read(tx, 'counters', dayId);
  const dayTotal = ((c && c.amount) || 0) + total;
  if (daily > 0 && dayTotal > daily) bad('今日店员累计退款将超过 ' + yuan(daily) + '，需要店主操作', 'NEED_OWNER');
  await tx
    .collection('counters')
    .doc(dayId)
    .set({ data: { amount: dayTotal, day, at: now() } });
  for (const { order, amount } of parts) {
    if (order)
      await tx
        .collection('orders')
        .doc(order._id)
        .update({ data: { opRefundTotal: (order.opRefundTotal || 0) + amount } });
  }
  return { dayId, amount: total };
}
/** 撤销退款时扣回店员累计（只扣本单份额与当日计数，不影响已成功的退款）。 */
async function releaseStaffCharge(tx, r, order) {
  const charge = r.staffCharge;
  if (!charge) return;
  const c = await read(tx, 'counters', charge.dayId);
  if (c)
    await tx
      .collection('counters')
      .doc(charge.dayId)
      .update({ data: { amount: Math.max(0, (c.amount || 0) - r.amount) } });
  if (order)
    await tx
      .collection('orders')
      .doc(order._id)
      .update({ data: { opRefundTotal: Math.max(0, (order.opRefundTotal || 0) - r.amount) } });
}
function publicPayment(p) {
  return {
    _id: p._id,
    paymentNo: p.paymentNo,
    purpose: p.purpose,
    amount: p.amount,
    method: p.method,
    status: p.status,
    paidAt: p.paidAt || 0,
    refundedAmount: p.refundedAmount || 0,
  };
}
const WALLET_FIELDS = [
  'balance',
  'frozenBalance',
  'walletLots',
  'walletFrozenLots',
  'netConsumption',
  'mockNetConsumption',
  'memberLevel',
  'mockMemberLevel',
  'walletVersion',
];
async function userIn(tx, openid) {
  const found = await read(tx, 'users', openid);
  const u = found || { _id: openid, role: 'customer', createdAt: now() };
  Object.defineProperty(u, 'existing', { value: !!found, enumerable: false });
  u.balance = Number(u.balance) || 0;
  u.frozenBalance = Number(u.frozenBalance) || 0;
  u.netConsumption = Number(u.netConsumption) || 0;
  u.walletLots = Array.isArray(u.walletLots) ? u.walletLots.map((l) => ({ ...l })) : [];
  const assigned = u.walletLots.reduce((s, l) => s + (l.available || 0), 0);
  // RM14：旧格式余额没有充值批次，来源不明：暂按测试余额隔离（正式订单不能用），同时标 legacy 让对账报出来由店主核对。
  if (u.balance - u.frozenBalance > assigned)
    u.walletLots.push({ topupId: '', available: u.balance - u.frozenBalance - assigned, mock: true, legacy: true });
  return u;
}
async function saveUser(tx, u) {
  u.walletVersion = (u.walletVersion || 0) + 1;
  if (!u.existing) {
    const { _id, ...data } = u;
    await tx.collection('users').doc(_id).set({ data });
    return;
  }
  // 已有用户只更新钱包相关字段，不整文档覆盖角色、店主标记等。
  const data = {};
  WALLET_FIELDS.forEach((k) => {
    if (u[k] !== undefined) data[k] = u[k];
  });
  await tx.collection('users').doc(u._id).update({ data });
}
async function ledger(tx, id, row) {
  if (await read(tx, 'ledger', id)) return;
  const walletDelta = row.walletDelta || row.balanceDelta || 0;
  await tx
    .collection('ledger')
    .doc(id)
    .set({
      data: {
        createdAt: now(),
        amount: 0,
        cashDelta: 0,
        salesDelta: 0,
        mock: pay.isMock(),
        walletDelta,
        balanceDelta: walletDelta,
        ...row,
      },
    });
}
async function changeConsumption(tx, openid, delta, levels, mockMode = pay.isMock()) {
  const u = await userIn(tx, openid);
  const consumptionKey = mockMode ? 'mockNetConsumption' : 'netConsumption';
  const levelKey = mockMode ? 'mockMemberLevel' : 'memberLevel';
  u[consumptionKey] = Math.max(0, (u[consumptionKey] || 0) + delta);
  const reached = (levels || [])
    .filter((l) => l.threshold <= u[consumptionKey])
    .sort((a, b) => b.threshold - a.threshold)[0];
  if (reached && (!u[levelKey] || reached.threshold > u[levelKey].threshold)) u[levelKey] = { ...reached };
  await saveUser(tx, u);
}
/** 余额不足的提示按实际原因区分（评审4-code P3-4）：只有正式订单而另一种余额够付时才提示模拟余额不能用于正式订单。 */
function walletShortMessage(u, amount) {
  const other = u.walletLots
    .filter((l) => !!l.mock !== pay.isMock() && !l.legacy)
    .reduce((sum, l) => sum + (l.available || 0), 0);
  if (!pay.isMock() && other >= amount) return '余额不足：模拟余额不能用于正式订单，请微信全额支付或先充值';
  return '余额不足，请微信全额支付或先充值';
}
async function consumeWallet(tx, u, amount, { includeLegacy = false } = {}) {
  // 店主调减余额（includeLegacy）可以扣旧格式余额，用于把核对过的旧余额转成正式余额。
  const eligible = u.walletLots.filter((l) => !!l.mock === pay.isMock() || (includeLegacy && l.legacy));
  if (includeLegacy) eligible.sort((a, b) => (b.legacy ? 1 : 0) - (a.legacy ? 1 : 0)); // 先扣待核对的旧格式余额
  if (eligible.reduce((sum, l) => sum + (l.available || 0), 0) < amount) bad(walletShortMessage(u, amount));
  let left = amount;
  const allocations = [];
  for (const l of eligible) {
    const n = Math.min(left, l.available || 0);
    if (!n) continue;
    l.available -= n;
    left -= n;
    allocations.push({ topupId: l.topupId || '', amount: n, mock: !!l.mock, ...(l.legacy ? { legacy: true } : {}) });
    if (l.topupId) {
      const t = await read(tx, 'topups', l.topupId);
      if (!t) bad('充值来源需要核对');
      await tx
        .collection('topups')
        .doc(t._id)
        .update({ data: { consumedAmount: (t.consumedAmount || 0) + n } });
    }
    if (!left) break;
  }
  if (left) bad('余额来源需要核对');
  u.balance -= amount;
  await saveUser(tx, u);
  const merged = new Map();
  allocations.forEach((a) => merged.set(a.topupId, (merged.get(a.topupId) || 0) + a.amount));
  return [...merged].map(([topupId, amount]) => ({ topupId, amount, mock: pay.isMock() }));
}
/** RM9：晚到付款按付款方式记账：微信记现金流（模拟单为 0），余额付款记余额扣减；mock 取付款记录自身。 */
function latePaymentLedger(tx, p, transactionId, note) {
  const wechat = (p.method || 'wechat') === 'wechat';
  return ledger(tx, 'late-payment-' + p._id, {
    type: wechat ? 'payment' : 'balance_consume',
    openid: p.openid,
    orderId: p.orderId || '',
    paymentId: p._id,
    amount: p.amount,
    paymentMethod: p.method || 'wechat',
    mock: !!p.mock,
    cashDelta: wechat && transactionId !== 'MOCK' && !p.mock ? p.amount : 0,
    walletDelta: wechat ? 0 : -p.amount,
    note,
  });
}
async function restoreWallet(tx, payment, amount) {
  const u = await userIn(tx, payment.openid);
  const returned = { ...(payment.walletReturned || {}) };
  let left = amount;
  const lots = Array.isArray(payment.walletAllocations)
    ? [...payment.walletAllocations].reverse()
    : [{ topupId: '', amount: payment.amount }];
  for (const l of lots) {
    const mockLot = l.mock === undefined ? !!payment.mock : !!l.mock;
    const key = (l.topupId || 'unassigned') + ':' + mockLot;
    const n = Math.min(left, l.amount - (returned[key] || 0));
    if (n <= 0) continue;
    returned[key] = (returned[key] || 0) + n;
    left -= n;
    let target = u.walletLots.find((x) => (x.topupId || '') === (l.topupId || '') && !!x.mock === mockLot);
    if (!target) {
      target = { topupId: l.topupId || '', available: 0, mock: mockLot };
      u.walletLots.push(target);
    }
    target.available += n;
    if (l.topupId) {
      const t = await read(tx, 'topups', l.topupId);
      if (!t) bad('充值退款来源需要核对');
      await tx
        .collection('topups')
        .doc(t._id)
        .update({ data: { consumedAmount: Math.max(0, (t.consumedAmount || 0) - n) } });
    }
    if (!left) break;
  }
  if (left) bad('余额退款构成需要核对');
  u.balance += amount;
  await saveUser(tx, u);
  return returned;
}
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
  if (f === 'dinein' || f === 'pickup') {
    const key = 'pickup-' + cnDate();
    const c = await read(tx, 'counters', key);
    const seq = ((c && c.seq) || 0) + 1;
    await tx.collection('counters').doc(key).set({ data: { seq } });
    data.pickupNo = String(seq).padStart(3, '0');
  }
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
async function markPaymentPaid(paymentNo, transactionId, verified) {
  const settings = await getSettings();
  const result = await txn(async (tx) => {
    const p = await read(tx, 'payments', paymentNo);
    if (!p) bad('付款记录不存在');
    if (p.status === 'paid') return { changed: false, payment: p };
    if (verified && (verified.amount !== p.amount || verified.openid !== p.openid))
      bad('付款金额或付款人不一致，请核对'); // R2 P3-7：正式付款必须有付款人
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
    await tx.collection('payments').doc(paymentNo).update({ data });
    Object.assign(p, data);
    if (p.purpose === 'order') {
      const o = await read(tx, 'orders', p.orderId);
      // 已取消（库存已返还）的订单不再改成已付款，晚到付款自动原路退回，避免超卖。
      if (o && o.status !== 'cancelled' && (!o.currentPaymentId || o.currentPaymentId === p._id))
        await paidOrderIn(tx, o, p, settings.memberLevels);
      else {
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { automaticRefundRequired: true } });
        await latePaymentLedger(
          tx,
          p,
          transactionId,
          o && o.status === 'cancelled' ? '订单已取消付款晚到待退' : '已撤销付款晚到待退',
        );
        return { changed: true, payment: p, late: true };
      }
    } else if (p.purpose === 'topup') {
      const topup = await read(tx, 'topups', p.targetId);
      if (!topup || topup.status !== 'unpaid') {
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { automaticRefundRequired: true } });
        await latePaymentLedger(tx, p, transactionId, '充值晚到待退');
        return { changed: true, payment: p, late: true };
      }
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
    } else if (p.purpose === 'change') {
      const change = await read(tx, 'order_changes', p.targetId);
      if (!change || change.status === 'cancelled') {
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { automaticRefundRequired: true } });
        await latePaymentLedger(tx, p, transactionId, '改单补款晚到待退');
        return { changed: true, payment: p, late: true };
      }
      if (!['awaiting_payment', 'paid'].includes(change.status)) bad('改单状态需要核对');
      const o = await read(tx, 'orders', p.orderId);
      if (!o || o.pendingChangeId !== change._id) {
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { automaticRefundRequired: true } });
        await latePaymentLedger(tx, p, transactionId, '改单补款晚到待退');
        return { changed: true, payment: p, late: true };
      }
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
    }
    return { changed: true, payment: p };
  });
  if (result.late) await refundLatePayment(result.payment);
  // 评审4 P3-3：钱已入账，生效失败记 commitError 退避重试，不抛给回调/顾客
  else if (result.payment.purpose === 'change') await require('./changes').commitOrDefer(result.payment.targetId);
  return result.changed;
}
/**
 * 评审3 P2-4：付款人核对。返回 ''（一致）、false（明确不一致：sub_openid 与下单人不同）或待核实原因（字符串）：
 * 查单没有付款人，或只有 openid 且对不上（服务商模式下可能是服务商 appid 的 openid）。
 */
function payerReview(q, p) {
  if (q.openid && q.openid === p.openid) return '';
  if (q.payerField === 'sub_openid') return false;
  return q.openid
    ? '微信查单只有 openid 且与下单人不同（可能是服务商 openid），待核实付款人'
    : '微信查单缺少付款人，待核实';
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
    if (p.purpose === 'change') await require('./changes').commitOrDefer(p.targetId); // 评审4 P3-3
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
    cancelled: await require('./orders').cancelUnpaid(o._id, reason, paymentId, {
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
function walletSummary(u) {
  const lots = Array.isArray(u.walletLots)
    ? u.walletLots
    : [{ available: Math.max(0, (u.balance || 0) - (u.frozenBalance || 0)), mock: true }];
  const frozen = Array.isArray(u.walletFrozenLots)
    ? u.walletFrozenLots
    : [{ amount: u.frozenBalance || 0, mock: true }];
  const mockMode = pay.isMock();
  const availableBalance = lots.filter((l) => !!l.mock === mockMode).reduce((s, l) => s + (l.available || 0), 0);
  const frozenBalance = frozen.filter((l) => !!l.mock === mockMode).reduce((s, l) => s + (l.amount || 0), 0);
  const testBalance =
    lots.filter((l) => l.mock).reduce((s, l) => s + (l.available || 0), 0) +
    frozen.filter((l) => l.mock).reduce((s, l) => s + (l.amount || 0), 0);
  return {
    balance: availableBalance + frozenBalance,
    availableBalance,
    frozenBalance,
    totalBalance: u.balance || 0,
    testBalance,
  };
}
// 顾客侧只返回白名单字段，不带店员/店主 openid（operator 等）。
function publicLedgerRow(r) {
  return {
    _id: r._id,
    type: r.type,
    amount: r.amount || 0,
    walletDelta: r.walletDelta || 0,
    balanceDelta: r.balanceDelta || r.walletDelta || 0,
    note: r.note || '',
    createdAt: r.createdAt,
    orderId: r.orderId || '',
    topupId: r.topupId || '',
    paymentMethod: r.paymentMethod || '',
    mock: !!r.mock,
  };
}
function publicRefund(r) {
  return {
    _id: r._id,
    status: r.status,
    purpose: r.purpose || '',
    amount: r.amount,
    goodsAmount: r.goodsAmount || 0,
    shippingAmount: r.shippingAmount || 0,
    orderId: r.orderId || '',
    topupId: r.topupId || '',
    changeId: r.changeId || '',
    reason: r.reason || '',
    requiresReturn: !!r.requiresReturn,
    stockReturned: !!r.stockReturned,
    stockReturnError: r.stockReturnError || '',
    items: (r.items || []).map((l) => ({
      lineId: l.lineId,
      productId: l.productId,
      skuId: l.skuId,
      qty: l.qty,
      amount: l.amount,
      returnedQty: l.returnedQty || 0,
    })),
    error: r.error || '',
    errCode: (r.lastError && r.lastError.code) || '',
    needsAttention: !!r.needsAttention,
    checkFails: r.checkFails || 0,
    nextCheckAt: r.nextCheckAt || 0,
    failedAt: r.failedAt || 0,
    resolution: r.resolution || '',
    resolutionNote: r.resolutionNote || '',
    createdAt: r.createdAt,
    finishedAt: r.finishedAt || 0,
  };
}
function publicTopup(t) {
  return {
    _id: t._id,
    amount: t.amount,
    status: t.status,
    mock: !!t.mock,
    consumedAmount: t.consumedAmount || 0,
    refundedAmount: t.refundedAmount || 0,
    pendingRefundAmount: t.pendingRefundAmount || 0,
    createdAt: t.createdAt,
    paidAt: t.paidAt || 0,
    expireAt: t.expireAt || 0,
  };
}
async function wallet(openid) {
  const [u, s, rows, topups] = await Promise.all([
    getDoc('users', openid),
    getSettings(),
    C('ledger').where({ openid }).orderBy('createdAt', 'desc').limit(50).get(),
    C('topups').where({ openid }).orderBy('createdAt', 'desc').limit(30).get(),
  ]);
  const summary = walletSummary(u || {});
  const netConsumption = (u && u[pay.isMock() ? 'mockNetConsumption' : 'netConsumption']) || 0;
  const level = (u && u[pay.isMock() ? 'mockMemberLevel' : 'memberLevel']) || {
    id: 'base',
    name: '普通会员',
    threshold: 0,
  };
  return {
    ...summary,
    mock: pay.isMock(),
    netConsumption,
    level,
    levels: s.memberLevels,
    nextLevel: s.memberLevels.find((l) => l.threshold > Math.max(netConsumption, level.threshold)) || null,
    rechargeOpen: s.rechargeOpen && s.topupTiers.length > 0 && !pay.unavailable(),
    topupTiers: s.topupTiers,
    ledger: rows.data.map(publicLedgerRow),
    topups: topups.data.map(publicTopup),
  };
}
async function createTopup(openid, { amount, requestId }) {
  const s = await getSettings();
  amount = money(amount);
  if (!s.rechargeOpen || !s.topupTiers.includes(amount) || pay.unavailable()) bad('充值尚未开放或档位无效');
  const id = operationId('T', openid, '', requestId);
  return txn(async (tx) => {
    const old = await read(tx, 'topups', id);
    if (old) {
      if (old.amount !== amount) bad('同一次充值请求金额不一致');
      return { ...publicTopup({ ...old, _id: id }), id, paymentId: old.paymentId };
    }
    const t = {
      openid,
      amount,
      mock: pay.isMock(),
      status: 'unpaid',
      consumedAmount: 0,
      refundedAmount: 0,
      createdAt: now(),
      expireAt: now() + shop.UNPAID_TIMEOUT_MIN * 60e3,
      paymentId: id,
    };
    await tx.collection('topups').doc(id).set({ data: t });
    await ensurePayment(tx, {
      id,
      openid,
      amount,
      purpose: 'topup',
      targetId: id,
      expireAt: t.expireAt,
      title: '十一的面包余额充值',
    });
    return { ...publicTopup({ _id: id, ...t }), id, paymentId: id };
  });
}
async function payTopup(openid, { id }, ctx) {
  const t = await getDoc('topups', id);
  if (!t || t.openid !== openid) bad('充值单不存在');
  return payRecord(openid, t.paymentId, 'wechat', ctx);
}
async function confirmTopup(openid, { id }) {
  const t = await getDoc('topups', id);
  if (!t || t.openid !== openid) bad('充值单不存在');
  if (t.status === 'unpaid') await verifyPayment(t.paymentId);
  return { ...publicTopup(await getDoc('topups', id)), id }; // 顾客侧白名单（P2-4）
}
/** 评审4 P3-4：付款实际进商户号的金额。金额不一致按「线下已处理」结案的晚到付款记了微信实收 wxAmount，其余就是记录金额。 */
const cashAmount = (p) => (Number.isSafeInteger(p.wxAmount) ? p.wxAmount : p.amount);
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
    const items = [];
    let goodsAmount = 0;
    const selectedItems =
      params.items === undefined && params.shippingAmount === undefined && params.amount === undefined
        ? o.items
            .map((l) => ({ lineId: l.lineId || l.productId + ':' + l.skuId, qty: l.qty - (l.refundedQty || 0) }))
            .filter((l) => l.qty > 0)
        : params.items;
    if (Array.isArray(selectedItems)) {
      const seen = new Set();
      for (const selected of selectedItems) {
        if (seen.has(selected.lineId)) bad('退款商品重复');
        seen.add(selected.lineId);
        const l = o.items.find((x) => (x.lineId || x.productId + ':' + x.skuId) === selected.lineId);
        const qty = Number(selected.qty);
        if (!l || !Number.isInteger(qty) || qty <= 0 || qty > l.qty - (l.refundedQty || 0))
          bad('退款商品或数量超过可退数量');
        if (o.refundAmount && o.schemaVersion !== 3 && !o.items.some((x) => x.refundedQty))
          bad('历史退款未分配到商品，请先核对');
        const amount = lineRefundAmount(l, qty);
        goodsAmount += amount;
        items.push({ lineId: selected.lineId, productId: l.productId, skuId: l.skuId, qty, amount, returnedQty: 0 });
      }
    }
    if (items.length && o.shipmentId && o.fulfillmentLocked && !['shipped', 'completed'].includes(o.status))
      bad('请先取消配送任务再退商品');
    let shippingAmount = params.shippingAmount === undefined ? 0 : money(params.shippingAmount, true);
    const remainingShipping = Math.max(0, o.shippingFee - (o.shippingRefundedAmount || 0));
    const allGoods =
      items.length &&
      o.items.every(
        (l) =>
          (l.refundedQty || 0) +
            (items.find((x) => x.lineId === (l.lineId || l.productId + ':' + l.skuId)) || { qty: 0 }).qty ===
          l.qty,
      );
    if (allGoods && !o.deliveryCostIncurred && !o.deliveryFeeIncurred && !o.shippedAt && !o.shipmentId)
      shippingAmount = remainingShipping;
    if (shippingAmount > remainingShipping) bad('运费退款超过可退运费');
    let amount = goodsAmount + shippingAmount;
    let unallocated = false;
    if (!items.length && !shippingAmount && params.amount !== undefined) {
      if (o.schemaVersion === 3) bad('请按商品数量退款，运费请单独选择');
      amount = money(params.amount);
      unallocated = true;
    }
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
const FINAL_ALLOC = ['success', 'offline'];
const allocDone = (a) => FINAL_ALLOC.includes(a.status);
const isWechatAlloc = (a, p) => a.method !== 'balance' && !!p && p.transactionId !== 'MOCK' && isLivePayment(p);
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
    if (!['processing', 'failed'].includes(r.status) || a.status === 'cancelled') return r.status;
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
      ...(offline ? { offline: true, operator: offline.operator } : {}),
      mock: !!p.mock || p.transactionId === 'MOCK',
      note: offline ? '线下已退：' + offline.note : r.reason || (r.purpose === 'topup' ? '充值本金退款' : '订单退款'),
    });
    return '';
  });
  if (closed && !offline) {
    await C('refunds')
      .doc(refundId)
      .update({ data: { wechatSuccessAfterClose: now(), wechatSuccessIndex: index } })
      .catch(logFail('refund-orphan', refundId));
    await logError('refund', refundId, {
      code: 'SUCCESS_AFTER_CLOSE',
      message: '退款单已' + closed + '，微信侧却显示成功，请到商户平台核对',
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
  if (!(r.items.length && !r.requiresReturn && !o.stockReturned && !o.paidAfterCancel)) return;
  if (await inventoryReturnAvailable(tx, o, r.items)) {
    await require('./orders').adjustStock(tx, o, r.items, 'return');
    await tx
      .collection('refunds')
      .doc(r._id)
      .update({ data: { stockReturned: true, items: r.items.map((l) => ({ ...l, returnedQty: l.qty })) } });
  } else {
    // 历史库存被删除不能让已到账退款停在处理中；钱和数量先落账，返库单独核对。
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
    const key = (l) => l.lineId || l.productId + ':' + l.skuId;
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
    if (r.purpose === 'change' && r.changeId) await require('./changes').markRefundedIn(tx, r.changeId, refundId);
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
  if (r && r.status === 'success' && r.purpose === 'change') await require('./changes').commitOrDefer(r.changeId);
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
    await tx
      .collection('refunds')
      .doc(refundId)
      .update({ data: { allocations: current.allocations.map((x, j) => (j === i ? next : x)) } });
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
  await patchAllocation(refundId, i, (x) => ({ submittedAt: x.submittedAt || now() }));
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
    await require('./orders').adjustStock(tx, o, back, 'return');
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
async function refundLatePayment(p) {
  const id = 'L' + crypto.createHash('sha256').update(p._id).digest('hex').slice(0, 28);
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

// ---------- 资金流水（RC1：按时间段分页，汇总用聚合） ----------
const DAY_MS = 24 * 3600e3;
const LEDGER_PAGE = 50;
const LEDGER_MAX_DAYS = 93;
/** 汇总现金流/余额/商品净销售：优先聚合；不支持聚合时分页累加至多 READ_CAP 条并返回 truncated。 */
async function sumLedger(where) {
  const coll = C('ledger');
  if (typeof coll.aggregate === 'function') {
    const $ = _.aggregate;
    const r = await coll
      .aggregate()
      .match(where)
      .group({ _id: null, cash: $.sum('$cashDelta'), wallet: $.sum('$walletDelta'), sales: $.sum('$salesDelta') })
      .end();
    const x = (r.list && r.list[0]) || {};
    return { cash: x.cash || 0, wallet: x.wallet || 0, sales: x.sales || 0, truncated: false };
  }
  const { rows, truncated } = await getAllCapped(
    coll.where(where).orderBy('createdAt', 'asc').orderBy('_id', 'asc'),
    5000,
  );
  return rows.reduce(
    (s, r) => ({
      ...s,
      cash: s.cash + (r.cashDelta || 0),
      wallet: s.wallet + (r.walletDelta || r.balanceDelta || 0),
      sales: s.sales + (r.salesDelta || 0),
    }),
    { cash: 0, wallet: 0, sales: 0, truncated },
  );
}
function ledgerRange({ from, to }) {
  from = Number(from) || 0;
  to = Number(to) || 0;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < 0) bad('日期范围无效');
  if (!from && !to) return { from: cnDayStart() - 6 * DAY_MS, to: now() + 1, defaulted: true }; // 默认近 7 天（北京时间）
  if (!to) to = now() + 1;
  if (to <= from) bad('结束日期要晚于开始日期');
  if (to - from > LEDGER_MAX_DAYS * DAY_MS) bad('一次最多查询 ' + LEDGER_MAX_DAYS + ' 天的流水');
  return { from, to, defaulted: false };
}
function memberSummary(u) {
  return {
    _id: u._id,
    nickname: u.nickname || '',
    ...walletSummary(u),
    netConsumption: u[pay.isMock() ? 'mockNetConsumption' : 'netConsumption'] || 0,
    level: u[pay.isMock() ? 'mockMemberLevel' : 'memberLevel'] || { id: 'base', name: '普通会员', threshold: 0 },
  };
}
/**
 * 资金流水（店主）：按时间段（默认近 7 天）分页，每页 50 条，hasMore 表示还有下一页；
 * summary 为整个时间段的汇总（聚合求和）；topups 为该时间段/该顾客最近 50 笔充值；
 * users 只返回本页涉及的顾客（不再读取全部用户）。includeMock=false 排除模拟流水。
 */
async function financeLedger(operator, params = {}) {
  await requireOwner(operator);
  const range = ledgerRange(params);
  const openid = str(params.openid, 128);
  const page = Math.max(0, Math.floor(Number(params.page) || 0));
  const size = Math.min(100, Math.max(10, Math.floor(Number(params.pageSize) || LEDGER_PAGE)));
  const conds = [{ createdAt: _.gte(range.from) }, { createdAt: _.lt(range.to) }];
  if (openid) conds.push({ openid });
  if (params.includeMock === false) conds.push({ mock: _.neq(true) });
  const where = _.and(conds);
  const topupWhere = openid ? { openid } : _.and([{ createdAt: _.gte(range.from) }, { createdAt: _.lt(range.to) }]);
  const [rowsRes, summary, topups] = await Promise.all([
    C('ledger')
      .where(where)
      .orderBy('createdAt', 'desc')
      .orderBy('_id', 'desc')
      .skip(page * size)
      .limit(size + 1)
      .get(),
    sumLedger(where),
    C('topups').where(topupWhere).orderBy('createdAt', 'desc').limit(50).get(),
  ]);
  const rows = rowsRes.data.slice(0, size);
  const ids = [
    ...new Set([openid, ...rows.map((r) => r.openid), ...topups.data.map((t) => t.openid)].filter(Boolean)),
  ].slice(0, 100);
  const users = ids.length
    ? (
        await C('users')
          .where({ _id: _.in(ids) })
          .limit(ids.length)
          .get()
      ).data
    : [];
  return {
    ledger: rows,
    page,
    pageSize: size,
    hasMore: rowsRes.data.length > size,
    from: range.from,
    to: range.to,
    defaultRange: range.defaulted,
    summary,
    topups: topups.data,
    users: users.map(memberSummary),
  };
}
async function adjustBalance(operator, { openid, delta, reason, requestId }) {
  await requireOwner(operator);
  openid = str(openid, 128);
  if (!openid) bad('请选择要调整余额的会员');
  delta = Number(delta);
  if (!Number.isSafeInteger(delta) || !delta || !str(reason)) bad('请填写有效调整金额和原因');
  const id = operationId('A', operator, openid, requestId);
  return txn(async (tx) => {
    const old = await read(tx, 'ledger', id);
    if (old) {
      if (old.walletDelta !== delta) bad('同一次调整金额不一致');
      return { ok: true };
    }
    const u = await userIn(tx, openid);
    if (delta < 0) await consumeWallet(tx, u, -delta, { includeLegacy: true });
    else {
      u.balance += delta;
      u.walletLots.push({ topupId: '', available: delta, mock: pay.isMock() });
      await saveUser(tx, u);
    }
    await ledger(tx, id, {
      type: 'adjustment',
      openid,
      operator,
      amount: Math.abs(delta),
      walletDelta: delta,
      note: str(reason, 200),
    });
    return { ok: true };
  });
}
const RECONCILE_BATCH = 50;
const RECONCILE_MAX_DIFFERENCES = 200;
/** 旧格式余额：没有按充值批次分配的部分（RM14），对账单独列出由店主核对，不默认当成正式余额。 */
function legacyAmount(u) {
  const assigned = (Array.isArray(u.walletLots) ? u.walletLots : [])
    .filter((l) => !l.legacy)
    .reduce((s, l) => s + (l.available || 0), 0);
  return Math.max(0, (u.balance || 0) - (u.frozenBalance || 0) - assigned);
}
/** 一批会员对账：先读会员，再汇总这批会员的余额流水，最后复读会员；期间余额有变动的记为待复核。 */
async function reconcileUsers(users) {
  if (!users.length) return { pending: [], differences: [], legacy: [] };
  const ids = users.map((u) => u._id);
  const { rows, truncated } = await getAllCapped(
    C('ledger')
      .where({ openid: _.in(ids) })
      .orderBy('createdAt', 'asc')
      .orderBy('_id', 'asc'),
    5000,
  );
  const sums = new Map();
  const unchecked = new Set();
  if (!truncated)
    rows.forEach((r) => sums.set(r.openid, (sums.get(r.openid) || 0) + (r.walletDelta || r.balanceDelta || 0)));
  else {
    // R2 P3-8：整批流水被截断时逐位会员汇总（优先聚合）；单人仍被截断就记为「未能核对」，不报误判的差异。
    for (const id of ids) {
      const one = await sumLedger({ openid: id });
      if (one.truncated) unchecked.add(id);
      else sums.set(id, one.wallet);
    }
  }
  const after = new Map(
    (
      await C('users')
        .where({ _id: _.in(ids) })
        .limit(ids.length)
        .get()
    ).data.map((u) => [u._id, u]),
  );
  const pending = [],
    differences = [],
    legacy = [];
  for (const u of users) {
    const last = after.get(u._id);
    if (!last || (last.walletVersion || 0) !== (u.walletVersion || 0) || last.balance !== u.balance) {
      pending.push(u._id);
      continue;
    }
    if (unchecked.has(u._id)) {
      differences.push({ openid: u._id, balance: u.balance || 0, ledgerBalance: null, unchecked: true });
      continue;
    }
    if ((u.balance || 0) !== (sums.get(u._id) || 0))
      differences.push({ openid: u._id, balance: u.balance || 0, ledgerBalance: sums.get(u._id) || 0 });
    if (legacyAmount(u)) legacy.push({ openid: u._id, amount: legacyAmount(u) });
  }
  return { pending, differences, legacy };
}
function mergeReconcile(st, r, ids) {
  const drop = (list) => list.filter((d) => !ids.includes(d.openid));
  st.differences = [...drop(st.differences), ...r.differences].slice(0, RECONCILE_MAX_DIFFERENCES);
  st.legacy = [...drop(st.legacy || []), ...r.legacy].slice(0, RECONCILE_MAX_DIFFERENCES);
}
/**
 * 每日余额对账：按会员 _id 游标分批，进度存在 counters/wallet-reconcile，可跨多次定时任务续跑。
 * 店主手动核对时：当天已完成则重新开始一轮，未完成则接着上次进度。legacy 为旧格式余额（RM14）。
 */
async function walletReconcile(operator, params, { deadline } = {}) {
  if (operator) await requireOwner(operator);
  if (!deadline) deadline = now() + 40e3;
  const day = cnDate();
  let st = await getDoc('counters', 'wallet-reconcile');
  const recheck = st && st.day === day && st.done && (st.pending || []).length && !operator;
  if (!st || st.day !== day || (st.done && !recheck) || st.cursor === undefined) {
    st = { day, cursor: '', checked: 0, pending: [], differences: [], legacy: [], done: false, startedAt: now() };
  }
  if (recheck) {
    const ids = st.pending.slice(0, RECONCILE_BATCH);
    const users = (
      await C('users')
        .where({ _id: _.in(ids) })
        .limit(ids.length)
        .get()
    ).data;
    const r = await reconcileUsers(users);
    st.pending = [...st.pending.slice(ids.length), ...r.pending];
    mergeReconcile(st, r, ids);
    st.checked += users.length - r.pending.length;
  }
  while (!st.done && timeLeft(deadline)) {
    const batch = (
      await C('users')
        .where({ _id: _.gt(st.cursor) })
        .orderBy('_id', 'asc')
        .limit(RECONCILE_BATCH)
        .get()
    ).data;
    const r = await reconcileUsers(batch);
    st.pending = [...st.pending, ...r.pending];
    mergeReconcile(st, r, []);
    st.checked += batch.length - r.pending.length;
    if (batch.length) st.cursor = batch[batch.length - 1]._id;
    if (batch.length < RECONCILE_BATCH) st.done = true;
    const { _id, ...data } = st;
    data.at = now();
    await C('counters').doc('wallet-reconcile').set({ data });
  }
  const { _id, ...data } = st;
  data.at = now();
  await C('counters').doc('wallet-reconcile').set({ data });
  return {
    checked: st.checked,
    pending: st.pending,
    differences: st.differences,
    legacy: st.legacy || [],
    done: !!st.done,
  };
}
// ---------- RM1/RM5：店主结案（重试 / 线下已退 / 撤销） ----------
const RESOLVE_ACTIONS = ['retry', 'offline', 'cancel'];
/** 结案前向微信确认每笔未完成的分配：已成功的直接落账；仍在处理或查不清的拒绝结案，避免一笔钱退两次。 */
async function confirmNoWechatRefund(refundId, action) {
  const r = await getDoc('refunds', refundId);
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
  }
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
const RETRY_COOLDOWN_MS = 10 * 60e3;
async function retryRefund(r) {
  const recent = r.allocations.find(
    (a) => a.status === 'failed' && a.submittedAt && now() - a.submittedAt < RETRY_COOLDOWN_MS,
  );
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
  await C('refunds')
    .doc(r._id)
    .update({ data: { resolution: 'offline', resolutionNote: note, resolvedBy: operator, resolvedAt: now() } });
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
      await require('./orders').adjustStock(tx, o, c.reservedItems || [], 'return');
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
    for (const a of cur.allocations) {
      const p = await read(tx, 'payments', a.paymentId);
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
  const [failed, attention] = await Promise.all([
    C('refunds').where({ status: 'failed' }).orderBy('failedAt', 'desc').limit(50).get(),
    C('refunds').where({ status: 'processing', needsAttention: true }).orderBy('createdAt', 'asc').limit(50).get(),
  ]);
  return { refunds: [...failed.data, ...attention.data].map(publicRefund) };
}
async function orderFinance(o) {
  const [payments, refunds] = await Promise.all([
    C('payments').where({ orderId: o._id }).get(),
    C('refunds').where({ orderId: o._id }).get(),
  ]);
  const c = o.pendingChangeId ? await getDoc('order_changes', o.pendingChangeId) : null;
  return {
    paymentRecords: payments.data.map(publicPayment),
    refunds: refunds.data.map(publicRefund),
    pendingChange: c ? require('./changes').publicChange(c) : null,
  };
}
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
// ---------- RM8：每日逐笔资金核对 ----------
// 前一天（北京时间）：每笔正式付款都有对应入账流水且金额一致；每笔成功退款分配都有退款流水；
// 每条现金流水都能对上付款记录或退款分配。异常计数与前 50 条明细写 counters/funds-reconcile，首页告警。
const FUNDS_MAX_ANOMALIES = 50;
const FUNDS_CAP = 3000;
async function docsByIds(coll, ids) {
  const map = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    (
      await C(coll)
        .where({ _id: _.in(chunk) })
        .limit(chunk.length)
        .get()
    ).data.forEach((d) => map.set(d._id, d));
  }
  return map;
}
const isLiveRecord = (x) => !x.mock && x.transactionId !== 'MOCK' && x.environment !== 'mock';
const expectedPaymentCash = (p) => ((p.method || 'wechat') === 'wechat' ? cashAmount(p) : 0);
async function checkPayments(range, add) {
  const where = _.and([{ status: 'paid' }, { paidAt: _.gte(range.from) }, { paidAt: _.lt(range.to) }]);
  const { rows, truncated } = await getAllCapped(
    C('payments').where(where).orderBy('paidAt', 'asc').orderBy('_id', 'asc'),
    FUNDS_CAP,
  );
  const list = rows.filter(
    (p) =>
      (isLiveRecord(p) && !p.legacy && p.transactionId !== 'BALANCE') || (p.method === 'balance' && isLiveRecord(p)),
  );
  const ledgers = await docsByIds(
    'ledger',
    list.flatMap((p) => ['payment-' + p._id, 'late-payment-' + p._id]),
  );
  for (const p of list) {
    const l = ledgers.get('payment-' + p._id) || ledgers.get('late-payment-' + p._id);
    if (!l) add('payment_missing_ledger', p._id, p.amount);
    else if ((l.cashDelta || 0) !== expectedPaymentCash(p))
      add('payment_amount_mismatch', p._id, p.amount, l.cashDelta || 0);
  }
  return { checked: list.length, truncated, orderIds: list.map((p) => p.orderId).filter(Boolean) };
}
async function checkRefunds(range, add) {
  const where = _.and([
    { status: 'success' },
    { finishedAt: _.gte(range.from) },
    { finishedAt: _.lt(range.to) },
    { mock: _.neq(true) },
  ]);
  const { rows, truncated } = await getAllCapped(
    C('refunds').where(where).orderBy('finishedAt', 'asc').orderBy('_id', 'asc'),
    FUNDS_CAP,
  );
  const ids = rows.flatMap((r) => (r.allocations || []).map((a, i) => 'refund-' + r._id + '-' + i));
  const ledgers = await docsByIds('ledger', ids);
  const payments = await docsByIds('payments', [
    ...new Set(rows.flatMap((r) => (r.allocations || []).map((a) => a.paymentId))),
  ]);
  for (const r of rows) {
    const sum = (r.allocations || []).reduce((s, a) => s + a.amount, 0);
    if (sum !== r.amount) add('refund_allocation_mismatch', r._id, r.amount, sum);
    (r.allocations || []).forEach((a, i) => {
      const l = ledgers.get('refund-' + r._id + '-' + i);
      const p = payments.get(a.paymentId);
      const expect = a.method === 'wechat' && p && isLiveRecord(p) ? -a.amount : 0;
      if (!l) add('refund_missing_ledger', r._id, a.amount);
      else if ((l.cashDelta || 0) !== expect) add('refund_amount_mismatch', r._id, expect, l.cashDelta || 0);
    });
  }
  return { checked: rows.length, truncated, orderIds: rows.map((r) => r.orderId).filter(Boolean) };
}
const ORDER_CHECK_CAP = 200;
/**
 * R2 P3-8：当天有付款或退款的订单，核对订单累计 paidAmount / refundAmount 与付款、退款记录的合计一致。
 * 付款只算 order/change 的已付记录（晚到付款 automaticRefundRequired 有值的不计入订单）；退款只算成功的非晚到退款。
 */
async function checkOrderTotals(orderIds, add) {
  const ids = [...new Set(orderIds)].slice(0, ORDER_CHECK_CAP);
  const orders = await docsByIds('orders', ids);
  const live = [...orders.values()].filter((o) => o.schemaVersion === 3 && !o.mock && o.transactionId !== 'MOCK');
  // 评审3 P3-5：按每批 100 单用 orderId in [...] 一次取出付款与退款，不再每单查 2 次
  const [payments, refunds] = await Promise.all([rowsByOrder('payments', live), rowsByOrder('refunds', live)]);
  for (const o of live) {
    const paid = (payments.map.get(o._id) || [])
      .filter(
        (p) =>
          p.status === 'paid' && ['order', 'change'].includes(p.purpose) && p.automaticRefundRequired === undefined,
      )
      .reduce((sum, p) => sum + p.amount, 0);
    const refunded = (refunds.map.get(o._id) || [])
      .filter((r) => r.status === 'success' && r.purpose !== 'late')
      .reduce((sum, r) => sum + r.amount, 0);
    if ((o.paidAmount || 0) !== paid) add('order_paid_mismatch', o._id, paid, o.paidAmount || 0);
    if ((o.refundAmount || 0) !== refunded) add('order_refund_mismatch', o._id, refunded, o.refundAmount || 0);
  }
  return {
    checked: live.length,
    truncated: new Set(orderIds).size > ORDER_CHECK_CAP || payments.truncated || refunds.truncated,
  };
}
/** 按订单分组取某集合的记录（每批 100 单，单批最多 1000 条，超出记 truncated）。 */
async function rowsByOrder(coll, orderList) {
  const map = new Map();
  let truncated = false;
  const ids = orderList.map((o) => o._id);
  for (let i = 0; i < ids.length; i += 100) {
    const r = await getAllCapped(
      C(coll)
        .where({ orderId: _.in(ids.slice(i, i + 100)) })
        .orderBy('_id', 'asc'),
      1000,
    );
    truncated = truncated || r.truncated;
    r.rows.forEach((d) => map.set(d.orderId, [...(map.get(d.orderId) || []), d]));
  }
  return { map, truncated };
}
async function checkCashLedger(range, add) {
  const where = _.and([
    { createdAt: _.gte(range.from) },
    { createdAt: _.lt(range.to) },
    { mock: _.neq(true) },
    { cashDelta: _.neq(0) },
  ]);
  const { rows, truncated } = await getAllCapped(
    C('ledger').where(where).orderBy('createdAt', 'asc').orderBy('_id', 'asc'),
    FUNDS_CAP,
  );
  const cash = rows.filter((l) => l.cashDelta);
  const payments = await docsByIds('payments', [
    ...new Set(
      cash
        .filter((l) => l.cashDelta > 0)
        .map((l) => l.paymentId)
        .filter(Boolean),
    ),
  ]);
  const refunds = await docsByIds('refunds', [
    ...new Set(
      cash
        .filter((l) => l.cashDelta < 0)
        .map((l) => l.refundId)
        .filter(Boolean),
    ),
  ]);
  for (const l of cash) {
    if (l.cashDelta > 0) {
      const p = payments.get(l.paymentId);
      if (!p || p.status !== 'paid' || cashAmount(p) !== l.cashDelta) add('ledger_without_payment', l._id, l.cashDelta);
    } else {
      const r = refunds.get(l.refundId);
      const a = r && (r.allocations || []).find((x) => x.paymentId === l.paymentId && allocDone(x));
      if (!r || !a) add('ledger_without_refund', l._id, l.cashDelta);
    }
  }
  return { checked: cash.length, truncated };
}
/** 逐笔核对一天的资金（默认昨天）；结果写 counters/funds-reconcile。operator 为空时由定时维护调用。 */
async function fundsReconcile(operator, { day } = {}) {
  if (operator) await requireOwner(operator);
  if (
    day !== undefined &&
    day !== '' &&
    (!Number.isSafeInteger(Number(day)) || Number(day) <= 0 || Number(day) > now())
  )
    bad('核对日期无效');
  const start = day ? cnDayStart(Number(day)) : cnDayStart() - DAY_MS;
  const range = { from: start, to: start + DAY_MS };
  const anomalies = [];
  let anomalyCount = 0;
  const add = (kind, ref, expected, actual) => {
    anomalyCount++;
    if (anomalies.length < FUNDS_MAX_ANOMALIES)
      anomalies.push({ kind, ref, expected, ...(actual === undefined ? {} : { actual }) });
  };
  const payments = await checkPayments(range, add);
  const refunds = await checkRefunds(range, add);
  const cash = await checkCashLedger(range, add);
  const orderTotals = await checkOrderTotals([...payments.orderIds, ...refunds.orderIds], add);
  const out = {
    day: cnDate(start),
    from: range.from,
    done: true,
    at: now(),
    anomalyCount,
    anomalies,
    checked: {
      payments: payments.checked,
      refunds: refunds.checked,
      cashLedger: cash.checked,
      orders: orderTotals.checked,
    },
    truncated: payments.truncated || refunds.truncated || cash.truncated || orderTotals.truncated,
  };
  // R2 P3-8：各天异常数保留近 7 天（补跑多天时前面的异常不被后一天覆盖）；定时补跑进度 lastDoneFrom。
  const prev = await getDoc('counters', 'funds-reconcile');
  const recent = { ...((prev && prev.recent) || {}) };
  if (anomalyCount) recent[out.day] = anomalyCount;
  else delete recent[out.day];
  const keep = cnDate(cnDayStart() - 7 * DAY_MS);
  Object.keys(recent).forEach((d) => {
    if (d < keep) delete recent[d];
  });
  const lastDoneFrom = Math.max((prev && prev.lastDoneFrom) || 0, operator ? 0 : range.from);
  await C('counters')
    .doc('funds-reconcile')
    .set({ data: { ...out, recent, lastDoneFrom } });
  if (anomalyCount)
    await logError(
      'funds-reconcile',
      out.day,
      { code: 'ANOMALY', message: anomalyCount + ' 项资金核对异常' },
      { kinds: anomalies.map((a) => a.kind).slice(0, 10) },
    );
  return out;
}
/** 首页资金告警（后端字段，前端只显示一条告警条）：需要处理的退款、长时间未完成、晚到待退、查单不一致、对账异常。 */
/** 逐笔核对告警：近 7 天各天异常数合计（旧计数器没有 recent 时用最近一次结果）。 */
function reconcileAlert(recon) {
  if (!recon) return { reconcileDay: '', reconcileAnomalies: 0 };
  const recent = recon.recent || (recon.anomalyCount ? { [recon.day]: recon.anomalyCount } : {});
  const days = Object.keys(recent).sort();
  const total = days.reduce((sum, d) => sum + recent[d], 0);
  return {
    reconcileDay: days.length > 1 ? days[0] + ' 至 ' + days[days.length - 1] : days[0] || recon.day || '',
    reconcileAnomalies: total,
  };
}
/** 首页资金告警文案：按轻重排序，每类一条。 */
function alertParts(alerts) {
  const parts = [];
  if (alerts.mockSuspicious)
    parts.push(
      '当前环境正在模拟收款（顾客付款不扣钱）且环境 ID 不像测试环境，若是正式环境请立即从 MOCK_ENVS 删除并填写商户号',
    );
  if (alerts.stuckChanges)
    parts.push(alerts.stuckChanges + ' 笔改单补款已付但改单未生效（含差价已退的改单，订单仍锁定）');
  if (alerts.balanceHeld) parts.push(alerts.balanceHeld + ' 笔余额已扣但订单未落账');
  if (alerts.expireStuck)
    parts.push(
      alerts.expireStuck + ' 笔超时订单多次取消失败（库存仍占用，可能已付款），请到资金页「需要核实的付款」结案',
    );
  if (alerts.unsettledPayments)
    parts.push(alerts.unsettledPayments + ' 笔已发起微信付款超时未核对（可能已收款未入账）');
  if (alerts.orphanRefunds)
    parts.push(alerts.orphanRefunds + ' 笔已撤销或已结束的退款微信仍显示成功（钱可能已退出），请到商户平台核对');
  if (alerts.callbackMissing)
    parts.push(
      '近 24 小时 ' +
        alerts.callbackMissing +
        ' 笔微信付款已入账但没收到支付回调（顾客付完直接关小程序时会晚入账），请按上线指南检查 payNotify 云函数与 INTERNAL_KEY',
    );
  if (alerts.failedRefunds) parts.push(alerts.failedRefunds + ' 笔退款失败待结案');
  if (alerts.attentionRefunds + alerts.stuckRefunds)
    parts.push(Math.max(alerts.attentionRefunds, alerts.stuckRefunds) + ' 笔退款长时间未完成');
  if (alerts.lateRefunds) parts.push(alerts.lateRefunds + ' 笔晚到付款待退回');
  if (alerts.verifyErrors)
    parts.push(alerts.verifyErrors + ' 笔付款金额或付款人不一致，请到资金页「需要核实的付款」结案');
  if (alerts.payerReview)
    parts.push(alerts.payerReview + ' 笔付款已入账但付款人待核实，请到资金页「需要核实的付款」确认');
  if (alerts.wechatBillError)
    parts.push(
      '微信对账单 ' +
        alerts.wechatBillDay +
        ' 未能自动核对（' +
        alerts.wechatBillError +
        '），请到微信支付商户平台下载对账单核对',
    );
  if (alerts.wechatBillAnomalies) parts.push('微信对账单核对 ' + alerts.wechatBillAnomalies + ' 项差异');
  if (alerts.reconcileAnomalies) parts.push(alerts.reconcileDay + ' 对账 ' + alerts.reconcileAnomalies + ' 项差异');
  if (alerts.walletDifferences) parts.push(alerts.walletDifferences + ' 位顾客余额与流水不一致');
  if (alerts.legacyBalances) parts.push(alerts.legacyBalances + ' 位顾客有旧格式余额待核对');
  return parts;
}
const CALLBACK_GRACE_MS = 10 * 60e3;
/** 评审4 P2-1：近 24 小时已入账（付款 10 分钟以上）的正式微信付款里，没收到过支付回调的笔数（只算新版发起、带 wxOrderParams 的付款）。 */
function callbackMissingCount(t) {
  return C('payments')
    .where(
      _.and([
        { status: 'paid' },
        { paidAt: _.gte(t - 24 * 3600e3) },
        { paidAt: _.lt(t - CALLBACK_GRACE_MS) },
        { environment: 'live' },
        { wxOrderParams: _.exists(true) },
        { notifiedAt: _.exists(false) },
      ]),
    )
    .count();
}
async function fundsAlerts() {
  const t = now();
  const [
    failed,
    attention,
    stuck,
    late,
    verify,
    recon,
    wallet,
    unsettled,
    paidChanges,
    held,
    expireStuck,
    bill,
    review,
    orphan,
    noCallback,
  ] = await Promise.all([
    C('refunds').where({ status: 'failed' }).count(),
    C('refunds').where({ status: 'processing', needsAttention: true }).count(),
    C('refunds')
      .where({ status: 'processing', createdAt: _.lt(t - 6 * 3600e3) })
      .count(),
    C('payments')
      .where({ automaticRefundRequired: true, createdAt: _.lt(t - 3600e3) })
      .count(),
    C('payments')
      .where({ verifyErrorAt: _.gt(0), status: _.neq('paid') })
      .count(),
    getDoc('counters', 'funds-reconcile'),
    getDoc('counters', 'wallet-reconcile'),
    // R2 P2-1：已发起微信支付、过期 30 分钟仍没核对（查单关单一直失败）的付款：钱可能已到商户号却没入账。
    C('payments')
      .where(
        _.and([
          { status: 'unpaid' },
          { environment: 'live' },
          { expireAt: _.lt(t - SWEEP_ALERT_MS) },
          { sweptAt: _.exists(false) },
          _.or([{ initiatedAt: _.gt(0) }, { initiatingAt: _.gt(0) }]),
        ]),
      )
      .count(),
    // R2 P2-3：「已收钱但卡住」：改单补款已付超过 30 分钟仍未生效、余额已扣 10 分钟仍未落账、超时取消连续失败 3 次以上。
    C('order_changes')
      .where({ status: _.in(['paid', 'ready', 'refunded']), createdAt: _.lt(t - 30 * 60e3) })
      .count(),
    C('payments')
      .where(
        _.and([
          { status: 'balance_reserved' },
          _.or([
            { reservedAt: _.lt(t - 10 * 60e3) },
            _.and([{ reservedAt: _.exists(false) }, { createdAt: _.lt(t - 10 * 60e3) }]),
          ]),
        ]),
      )
      .count(),
    C('orders')
      .where({ status: 'unpaid', expireCheckFails: _.gte(3) })
      .count(),
    wxbill.alert(),
    C('payments').where({ status: 'paid', reviewRequired: true }).count(),
    C('refunds')
      .where({ wechatSuccessAfterClose: _.gt(0) })
      .count(),
    callbackMissingCount(t),
  ]);
  const alerts = {
    failedRefunds: failed.total,
    attentionRefunds: attention.total,
    stuckRefunds: stuck.total,
    lateRefunds: late.total,
    verifyErrors: verify.total,
    ...reconcileAlert(recon),
    walletDifferences: (wallet && (wallet.differences || []).length) || 0,
    legacyBalances: (wallet && (wallet.legacy || []).length) || 0,
    unsettledPayments: unsettled.total,
    stuckChanges: paidChanges.total,
    balanceHeld: held.total,
    expireStuck: expireStuck.total,
    ...bill,
    payerReview: review.total,
    orphanRefunds: orphan.total,
    callbackMissing: noCallback.total,
  };
  // R2 P3-9：正在模拟收款、且环境 ID 不像测试环境（只靠 settings/secret 确认）时作为资金告警，提醒店主确认不是正式环境。
  alerts.mockPay = pay.isMock();
  alerts.mockSuspicious = alerts.mockPay && !pay.mockEnvLooksTest();
  const parts = alertParts(alerts);
  const notices = alerts.wechatBillUnsupported
    ? ['云支付没有提供对账单下载接口，已降级为定时重试；请每周到微信支付商户平台下载对账单核对']
    : [];
  return { ...alerts, count: parts.length, items: parts, text: parts.join('；'), notices };
}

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
// ---------- R2 P2-1：超时未付款单兜底查单（重点是充值：回调全部丢失、顾客也没回到页面确认时） ----------
// 付款期限过后 10 分钟仍是 unpaid 的付款记录：先给订单超时取消、改单撤销各自的流程处理；之后统一向微信查单，
// 已付款就入账（订单/充值/补款各按原规则，晚到的自动退回），未付款就关单；充值单同时标记 closed。
const SWEEP_GRACE_MS = 10 * 60e3;
const SWEEP_ALERT_MS = 30 * 60e3;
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
async function maintenance({ deadline } = {}) {
  const out = { refundsChecked: 0 };
  if (!(await maintainRefunds(deadline, out))) return { ...out, partial: true };
  if (!(await maintainPayments(deadline))) return { ...out, partial: true };
  out.sweptPaid = 0;
  out.sweptClosed = 0;
  if (!(await sweepExpiredPayments(deadline, out))) return { ...out, partial: true };
  if (!(await maintainBatches(deadline))) return { ...out, partial: true };
  if (!timeLeft(deadline)) return { ...out, partial: true };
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
/** 店主手动核对微信对账单（默认昨天）。 */
async function wechatBillReconcile(operator, { day } = {}) {
  await requireOwner(operator);
  if (
    day !== undefined &&
    day !== '' &&
    (!Number.isSafeInteger(Number(day)) || Number(day) <= 0 || Number(day) > now())
  )
    bad('核对日期无效');
  return wxbill.wechatBillReconcile({ day: day ? Number(day) : undefined });
}
module.exports = {
  wechatBillReconcile,
  newId,
  read,
  money,
  operationId,
  requireAdmin,
  requireOwner,
  isOwnerOperator,
  assertRefundAllowed,
  chargeStaffRefund,
  releaseStaffCharge,
  ledger,
  userIn,
  saveUser,
  isLivePayment,
  paymentMayExist,
  initiatedSince,
  closeWechatPayment,
  settleUnpaidOrder,
  expireUnpaidOrders,
  publicLedgerRow,
  publicRefund,
  changeConsumption,
  ensurePayment,
  ensureLegacyPayment,
  markPaymentPaid,
  verifyPayment,
  payRecord,
  payOrder,
  wallet,
  createTopup,
  payTopup,
  confirmTopup,
  reserveRefund,
  processRefund,
  refundOrder,
  returnRefundStock,
  resolveRefund,
  refundIssues,
  refundTopup,
  financeLedger,
  adjustBalance,
  walletReconcile,
  fundsReconcile,
  fundsAlerts,
  orderFinance,
  maintenance,
  hasStarted,
  publicPayment,
  refundMergedShipping,
  shippingRefundBatch,
  processShippingRefundBatch,
  backoff,
  latePaymentLedger,
  refundLatePayment,
  completeAllocation,
  finishRefund,
}; // 后四个供 payment-issues 店主结案复用（评审3 P2-3）
