// 付款、储值、退款及追加式流水。外部微信调用不放进数据库事务。
const crypto = require('crypto');
const { C, _, bad, now, txn, cnDate, getDoc, txGet, getAll, getSettings, str } = require('./common');
const pay = require('./pay');
const shop = require('../shop.config');
const newId = (prefix) => prefix + now().toString(36) + crypto.randomBytes(6).toString('hex');
// 只把「文档不存在」当 null；读失败（网络、限流）让事务整体失败，避免把空档案写回覆盖用户。
const read = (tx, coll, id) => txGet(tx, coll, id);
const timeLeft = (deadline) => !deadline || now() < deadline;
// 付款记录自身的环境决定是否走微信查单/关单，不跟当前全局模拟开关变化。
const isLivePayment = (p) => !!p && (p.environment ? p.environment === 'live' : !p.mock && p.transactionId !== 'MOCK');
const paymentMayExist = (p) => isLivePayment(p) && (p.method || 'wechat') === 'wechat' && !!(p.initiatedAt || p.initiatingAt);
const money = (v, allowZero = false) => {
  if (!Number.isSafeInteger(Number(v)) || Number(v) < (allowZero ? 0 : 1)) bad('金额必须为有效的分');
  return Number(v);
};
const operationId = (kind, openid, target, requestId) => requestId
  ? kind + crypto.createHash('sha256').update([openid, target, str(requestId, 100)].join(':')).digest('hex').slice(0, 28) : newId(kind);
async function requireAdmin(openid) {
  const u = await getDoc('users', openid);
  if (!u || u.role !== 'admin') bad('没有管理权限', 403);
}
async function requireOwner(openid) {
  const admin = require('./admin');
  if (admin.requireOwner) return admin.requireOwner(openid);
  const list = await getAll(C('users').where({ role: 'admin' }));
  const owner = list.find((u) => u.owner) || list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0];
  if (!owner || owner._id !== openid) bad('只有店主可以操作资金', 403);
}
async function isOwnerOperator(openid) {
  try { await requireOwner(openid); return true; } catch (e) { if (e && e.code === 403) return false; throw e; }
}
/** 店员单笔退款超过 STAFF_REFUND_LIMIT 需要店主操作；0 或未配置 = 不限制（旧行为）。 */
function assertRefundAllowed(amount, ownerOk) {
  const limit = Number(shop.STAFF_REFUND_LIMIT) || 0;
  if (limit > 0 && amount > limit && !ownerOk) bad('单笔退款超过 ¥' + (limit / 100) + '，需要店主操作', 403);
}
function publicPayment(p) {
  return { _id: p._id, paymentNo: p.paymentNo, purpose: p.purpose, amount: p.amount, method: p.method,
    status: p.status, paidAt: p.paidAt || 0, refundedAmount: p.refundedAmount || 0 };
}
const WALLET_FIELDS = ['balance', 'frozenBalance', 'walletLots', 'walletFrozenLots', 'netConsumption', 'mockNetConsumption', 'memberLevel', 'mockMemberLevel', 'walletVersion'];
async function userIn(tx, openid) {
  const found = await read(tx, 'users', openid);
  const u = found || { _id: openid, role: 'customer', createdAt: now() };
  Object.defineProperty(u, 'existing', { value: !!found, enumerable: false });
  u.balance = Number(u.balance) || 0; u.frozenBalance = Number(u.frozenBalance) || 0;
  u.netConsumption = Number(u.netConsumption) || 0;
  u.walletLots = Array.isArray(u.walletLots) ? u.walletLots.map((l) => ({ ...l })) : [];
  const assigned = u.walletLots.reduce((s, l) => s + (l.available || 0), 0);
  if (u.balance - u.frozenBalance > assigned) u.walletLots.push({ topupId: '', available: u.balance - u.frozenBalance - assigned, mock: true });
  return u;
}
async function saveUser(tx, u) {
  u.walletVersion = (u.walletVersion || 0) + 1;
  if (!u.existing) { const { _id, ...data } = u; await tx.collection('users').doc(_id).set({ data }); return; }
  // 已有用户只更新钱包相关字段，不整文档覆盖角色、店主标记等。
  const data = {}; WALLET_FIELDS.forEach((k) => { if (u[k] !== undefined) data[k] = u[k]; });
  await tx.collection('users').doc(u._id).update({ data });
}
async function ledger(tx, id, row) {
  if (await read(tx, 'ledger', id)) return;
  const walletDelta = row.walletDelta || row.balanceDelta || 0;
  await tx.collection('ledger').doc(id).set({ data: { createdAt: now(), amount: 0, cashDelta: 0, salesDelta: 0, mock: pay.isMock(),
    walletDelta, balanceDelta: walletDelta, ...row } });
}
async function changeConsumption(tx, openid, delta, levels, mockMode = pay.isMock()) {
  const u = await userIn(tx, openid);
  const consumptionKey = mockMode ? 'mockNetConsumption' : 'netConsumption';
  const levelKey = mockMode ? 'mockMemberLevel' : 'memberLevel';
  u[consumptionKey] = Math.max(0, (u[consumptionKey] || 0) + delta);
  const reached = (levels || []).filter((l) => l.threshold <= u[consumptionKey]).sort((a, b) => b.threshold - a.threshold)[0];
  if (reached && (!u[levelKey] || reached.threshold > u[levelKey].threshold)) u[levelKey] = { ...reached };
  await saveUser(tx, u);
}
async function consumeWallet(tx, u, amount) {
  const eligible = u.walletLots.filter((l) => !!l.mock === pay.isMock());
  if (eligible.reduce((sum, l) => sum + (l.available || 0), 0) < amount) bad('余额不足，模拟余额不能用于正式订单，请微信全额支付或先充值');
  let left = amount; const allocations = [];
  for (const l of eligible) {
    const n = Math.min(left, l.available || 0); if (!n) continue;
    l.available -= n; left -= n; allocations.push({ topupId: l.topupId || '', amount: n, mock: !!l.mock });
    if (l.topupId) {
      const t = await read(tx, 'topups', l.topupId);
      if (!t) bad('充值来源需要核对');
      await tx.collection('topups').doc(t._id).update({ data: { consumedAmount: (t.consumedAmount || 0) + n } });
    }
    if (!left) break;
  }
  if (left) bad('余额来源需要核对');
  u.balance -= amount; await saveUser(tx, u);
  const merged = new Map(); allocations.forEach((a) => merged.set(a.topupId, (merged.get(a.topupId) || 0) + a.amount));
  return [...merged].map(([topupId, amount]) => ({ topupId, amount, mock: pay.isMock() }));
}
async function restoreWallet(tx, payment, amount) {
  const u = await userIn(tx, payment.openid);
  const returned = { ...(payment.walletReturned || {}) }; let left = amount;
  const lots = Array.isArray(payment.walletAllocations) ? [...payment.walletAllocations].reverse() : [{ topupId: '', amount: payment.amount }];
  for (const l of lots) {
    const mockLot = l.mock === undefined ? !!payment.mock : !!l.mock;
    const key = (l.topupId || 'unassigned') + ':' + mockLot;
    const n = Math.min(left, l.amount - (returned[key] || 0)); if (n <= 0) continue;
    returned[key] = (returned[key] || 0) + n; left -= n;
    let target = u.walletLots.find((x) => (x.topupId || '') === (l.topupId || '') && !!x.mock === mockLot);
    if (!target) { target = { topupId: l.topupId || '', available: 0, mock: mockLot }; u.walletLots.push(target); }
    target.available += n;
    if (l.topupId) {
      const t = await read(tx, 'topups', l.topupId);
      if (!t) bad('充值退款来源需要核对');
      await tx.collection('topups').doc(t._id).update({ data: { consumedAmount: Math.max(0, (t.consumedAmount || 0) - n) } });
    }
    if (!left) break;
  }
  if (left) bad('余额退款构成需要核对');
  u.balance += amount; await saveUser(tx, u); return returned;
}
async function ensurePayment(tx, spec) {
  const id = spec.id;
  const old = await read(tx, 'payments', id);
  if (old) {
    if (old.amount !== spec.amount || old.openid !== spec.openid || old.purpose !== spec.purpose) bad('付款记录不一致，请核对');
    return old;
  }
  const p = { _id: id, paymentNo: id, amount: spec.amount, openid: spec.openid, purpose: spec.purpose,
    targetId: spec.targetId, orderId: spec.orderId || '', title: spec.title || '十一的面包', expireAt: spec.expireAt,
    method: spec.method || '', status: 'unpaid', environment: pay.isMock() ? 'mock' : 'live', mock: pay.isMock(), createdAt: now(),
    firstCreatedAt: spec.firstCreatedAt || now(), refundedAmount: 0, reservedRefundAmount: 0 };
  const { _id, ...data } = p; await tx.collection('payments').doc(id).set({ data }); return p;
}
async function ensureLegacyPayment(tx, order) {
  const id = order.paymentIds && order.paymentIds[0] || order.orderNo || order._id;
  let p = await read(tx, 'payments', id);
  if (!p) {
    p = await ensurePayment(tx, { id, amount: order.paidAmount || order.total, openid: order.openid, purpose: 'order',
      targetId: order._id, orderId: order._id, expireAt: order.expireAt || now(), title: '十一的面包订单' });
    if (['paid', 'shipped', 'completed', 'refunded'].includes(order.status)) {
      const data = { status: 'paid', method: order.paymentMethod || 'wechat', transactionId: order.transactionId || '',
        paidAt: order.paidAt || order.createdAt, refundedAmount: order.refundAmount || 0, legacy: true,
        mock: !!order.mock || order.transactionId === 'MOCK', environment: order.mock || order.transactionId === 'MOCK' ? 'mock' : 'live' };
      await tx.collection('payments').doc(id).update({ data }); Object.assign(p, data);
    }
  }
  return p;
}
async function paidOrderIn(tx, order, payment, levels) {
  const o = await read(tx, 'orders', order._id);
  if (!o || !['unpaid', 'cancelled'].includes(o.status)) return false;
  const data = { status: 'paid', paidAt: now(), transactionId: payment.transactionId || '', paymentMethod: payment.method,
    paidAmount: (o.paidAmount || 0) + payment.amount, refundAmount: o.refundAmount || 0,
    paymentIds: [...new Set([...(o.paymentIds || []), payment._id])], mock: !!payment.mock, preparationStatus: 'queued', verificationCode: crypto.randomBytes(8).toString('hex') };
  if (o.status === 'cancelled') data.paidAfterCancel = true;
  const f = require('./orders').orderShape(o).fulfillment;
  if (f === 'dinein' || f === 'pickup') {
    const key = 'pickup-' + cnDate(); const c = await read(tx, 'counters', key); const seq = (c && c.seq || 0) + 1;
    await tx.collection('counters').doc(key).set({ data: { seq } }); data.pickupNo = String(seq).padStart(3, '0');
  }
  await tx.collection('orders').doc(o._id).update({ data });
  const goodsNet = o.goodsAmount - (o.discountAmount || 0);
  await changeConsumption(tx, o.openid, goodsNet, levels, !!payment.mock);
  await ledger(tx, 'payment-' + payment._id, { type: payment.method === 'balance' ? 'balance_consume' : 'payment',
    openid: o.openid, orderId: o._id, paymentId: payment._id, paymentMethod: payment.method, amount: payment.amount,
    cashDelta: payment.method === 'wechat' && payment.transactionId !== 'MOCK' ? payment.amount : 0,
    walletDelta: payment.method === 'balance' ? -payment.amount : 0, salesDelta: goodsNet, mock: !!payment.mock, note: '订单付款' });
  return true;
}
async function markPaymentPaid(paymentNo, transactionId, verified) {
  const settings = await getSettings();
  const result = await txn(async (tx) => {
    const p = await read(tx, 'payments', paymentNo); if (!p) bad('付款记录不存在');
    if (p.status === 'paid') return { changed: false, payment: p };
    if (verified && (verified.amount !== p.amount || verified.openid && verified.openid !== p.openid)) bad('付款金额或付款人不一致，请核对');
    const data = { status: 'paid', paidAt: now(), transactionId, method: p.method || 'wechat', mock: p.environment === 'mock' || transactionId === 'MOCK' };
    await tx.collection('payments').doc(paymentNo).update({ data }); Object.assign(p, data);
    if (p.purpose === 'order') {
      const o = await read(tx, 'orders', p.orderId);
      // 已取消（库存已返还）的订单不再改成已付款，晚到付款自动原路退回，避免超卖。
      if (o && o.status !== 'cancelled' && (!o.currentPaymentId || o.currentPaymentId === p._id)) await paidOrderIn(tx, o, p, settings.memberLevels);
      else {
        await tx.collection('payments').doc(p._id).update({ data: { automaticRefundRequired: true } });
        await ledger(tx, 'late-payment-' + p._id, { type: 'payment', openid: p.openid, orderId: p.orderId || '', paymentId: p._id, amount: p.amount, paymentMethod: p.method, cashDelta: transactionId === 'MOCK' ? 0 : p.amount, note: o && o.status === 'cancelled' ? '订单已取消付款晚到待退' : '已撤销付款晚到待退' });
        return { changed: true, payment: p, late: true };
      }
    } else if (p.purpose === 'topup') {
      const topup = await read(tx, 'topups', p.targetId);
      if (!topup || topup.status !== 'unpaid') {
        await tx.collection('payments').doc(p._id).update({ data: { automaticRefundRequired: true } });
        await ledger(tx, 'late-payment-' + p._id, { type: 'payment', openid: p.openid, paymentId: p._id, amount: p.amount, paymentMethod: p.method, cashDelta: transactionId === 'MOCK' ? 0 : p.amount, note: '充值晚到待退' });
        return { changed: true, payment: p, late: true };
      }
      const u = await userIn(tx, p.openid); u.balance += p.amount;
      u.walletLots.push({ topupId: topup._id, available: p.amount, mock: !!p.mock }); await saveUser(tx, u);
      await tx.collection('topups').doc(topup._id).update({ data: { status: 'paid', paidAt: now(), paymentId: p._id, mock: !!p.mock } });
      await ledger(tx, 'payment-' + p._id, { type: 'topup', openid: p.openid, topupId: topup._id, paymentId: p._id,
        paymentMethod: 'wechat', amount: p.amount, walletDelta: p.amount, cashDelta: transactionId === 'MOCK' ? 0 : p.amount,
        mock: !!p.mock, note: '等额充值' });
    } else if (p.purpose === 'change') {
      const change = await read(tx, 'order_changes', p.targetId);
      if (!change || change.status === 'cancelled') {
        await tx.collection('payments').doc(p._id).update({ data: { automaticRefundRequired: true } });
        await ledger(tx, 'late-payment-' + p._id, { type: 'payment', openid: p.openid, orderId: p.orderId, paymentId: p._id, amount: p.amount, paymentMethod: p.method, cashDelta: transactionId === 'MOCK' ? 0 : p.amount, note: '改单补款晚到待退' });
        return { changed: true, payment: p, late: true };
      }
      if (!['awaiting_payment', 'paid'].includes(change.status)) bad('改单状态需要核对');
      const o = await read(tx, 'orders', p.orderId);
      if (!o || o.pendingChangeId !== change._id) {
        await tx.collection('payments').doc(p._id).update({ data: { automaticRefundRequired: true } });
        await ledger(tx, 'late-payment-' + p._id, { type: 'payment', openid: p.openid, orderId: p.orderId, paymentId: p._id, amount: p.amount, paymentMethod: p.method, cashDelta: transactionId === 'MOCK' ? 0 : p.amount, note: '改单补款晚到待退' });
        return { changed: true, payment: p, late: true };
      }
      await tx.collection('orders').doc(o._id).update({ data: { paidAmount: (o.paidAmount || o.total) + p.amount,
        paymentIds: [...new Set([...(o.paymentIds || [o.orderNo]), p._id])] } });
      await tx.collection('order_changes').doc(change._id).update({ data: { status: 'paid', paidAt: now() } });
      await ledger(tx, 'payment-' + p._id, { type: p.method === 'balance' ? 'balance_consume' : 'payment', openid: p.openid,
        orderId: p.orderId, paymentId: p._id, paymentMethod: p.method, amount: p.amount,
        cashDelta: p.method === 'wechat' && transactionId !== 'MOCK' ? p.amount : 0,
        walletDelta: p.method === 'balance' ? -p.amount : 0, mock: !!p.mock, note: '改单补款' });
    }
    return { changed: true, payment: p };
  });
  if (result.late) await refundLatePayment(result.payment);
  else if (result.payment.purpose === 'change') await require('./changes').commitChange(result.payment.targetId);
  return result.changed;
}
async function verifyPayment(paymentNo) {
  let p = await getDoc('payments', paymentNo);
  if (!p) {
    const o = await getDoc('orders', paymentNo); if (!o) return { ok: false };
    p = await txn((tx) => ensureLegacyPayment(tx, o));
  }
  if (p.status === 'paid') {
    if (p.automaticRefundRequired) await refundLatePayment(p);
    if (p.purpose === 'change') await require('./changes').commitChange(p.targetId);
    return { ok: true };
  }
  // 模拟付款记录从不向微信查单；正式付款记录无论当前是否切到模拟模式都必须查单，不能吞掉真实付款。
  if (!isLivePayment(p)) return { ok: false };
  const q = await pay.query(p.paymentNo || paymentNo); if (!q.paid) return { ok: false, state: q.state };
  if (!Number.isSafeInteger(q.amount) || q.amount !== p.amount || q.paymentNo !== p.paymentNo || q.openid && q.openid !== p.openid) bad('微信付款金额或归属不一致，请核对');
  await markPaymentPaid(paymentNo, q.transactionId, q); return { ok: true };
}
/** 微信侧可能已有此付款单时先查单再关单；已付款则入账并返回 paid，调用方不得取消。 */
async function closeWechatPayment(p) {
  if (!paymentMayExist(p)) return { skipped: true };
  const q = await pay.query(p.paymentNo);
  if (q.paid) { await verifyPayment(p._id); return { paid: true }; }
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
  if (p && p.status === 'balance_reserved') { await markPaymentPaid(p._id, 'BALANCE'); return { paid: true }; }
  if (p && p.status === 'paid') { await verifyPayment(p._id); return { paid: true }; }
  if (p) { const w = await closeWechatPayment(p); if (w.paid) return { paid: true }; }
  else if (!pay.isMock()) {
    // 早期订单没有独立付款记录：沿用旧逻辑按当前正式模式查单关单。
    const q = await pay.query(paymentId);
    if (q.paid) { await verifyPayment(paymentId); return { paid: true }; }
    const c = await pay.close(paymentId); if (c.paid) bad('微信显示该单已付款，正在核对，请稍后刷新');
  }
  return { cancelled: await require('./orders').cancelUnpaid(o._id, reason, paymentId) };
}
// 每轮最多 30 单：每单可能查单+关单两次外部请求，配合 deadline 不超出定时任务 60 秒上限。
const EXPIRE_BATCH = 30;
const EXPIRE_RETRY_MS = 5 * 60e3;
/** 超时未付款订单按到期先后处理；失败的单推迟 5 分钟再查，不会让同一批卡死单堵住后面的订单。 */
async function expireUnpaidOrders({ deadline } = {}) {
  const t = now();
  const list = await C('orders').where(_.and([{ status: 'unpaid' }, { expireAt: _.lt(t) },
    _.or([{ expireCheckAt: _.exists(false) }, { expireCheckAt: _.lte(t) }])])).orderBy('expireAt', 'asc').orderBy('_id', 'asc').limit(EXPIRE_BATCH).get();
  let cancelled = 0, deferred = 0, paid = 0;
  for (const o of list.data) {
    if (!timeLeft(deadline)) break;
    try {
      const r = await settleUnpaidOrder(o, 'timeout');
      if (r.paid) paid++; else if (r.cancelled) cancelled++;
    } catch (e) {
      deferred++;
      console.error('expire order deferred', o._id, e && e.message);
      await C('orders').doc(o._id).update({ data: { expireCheckAt: now() + EXPIRE_RETRY_MS, expireCheckFails: (o.expireCheckFails || 0) + 1,
        expireCheckError: String(e && e.message || '查单失败').slice(0, 100) } }).catch(() => {});
    }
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
    const next = await ensurePayment(tx, { id, openid, method, amount: current.amount, purpose: current.purpose,
      targetId: current.targetId, orderId: current.orderId, expireAt: current.expireAt, title: current.title,
      firstCreatedAt: current.firstCreatedAt || current.createdAt });
    if (current.purpose === 'order') {
      const o = await read(tx, 'orders', current.orderId);
      if (!o || o.status !== 'unpaid' || (o.currentPaymentId || o.orderNo) !== current._id) bad('订单付款状态已变化');
      await tx.collection('orders').doc(o._id).update({ data: { currentPaymentId: id, paymentIds: [...new Set([...(o.paymentIds || [o.orderNo]), id])] } });
    } else {
      const c = await read(tx, 'order_changes', current.targetId);
      if (!c || c.status !== 'awaiting_payment' || c.paymentId !== current._id) bad('改单付款状态已变化');
      await tx.collection('order_changes').doc(c._id).update({ data: { paymentId: id } });
    }
    await tx.collection('payments').doc(current._id).update({ data: { status: 'cancelled', replacedBy: id } });
    return { payment: next };
  });
}
async function payRecord(openid, paymentNo, method, ctx) {
  if (!['wechat', 'balance'].includes(method)) bad('请选择微信或余额支付');
  let p = await getDoc('payments', paymentNo);
  if (!p || p.openid !== openid) bad('付款记录不存在');
  if (p.status === 'paid') return { paid: true };
  if (p.status === 'balance_reserved') { await markPaymentPaid(p._id, 'BALANCE'); return { paid: true, balance: walletSummary(await getDoc('users', openid)).balance }; }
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
      const u = await userIn(tx, openid); const allocations = await consumeWallet(tx, u, current.amount);
      await tx.collection('payments').doc(paymentNo).update({ data: { method: 'balance', walletAllocations: allocations, status: 'balance_reserved' } });
    });
    try { await markPaymentPaid(paymentNo, 'BALANCE'); }
    catch (e) { /* 不释放已扣资金；maintenance 将完成已占用付款，避免重复扣款。 */ throw e; }
    return { paid: true, balance: walletSummary(await getDoc('users', openid)).balance };
  }
  if (pay.isMock()) {
    await txn(async (tx) => {
      const current = await read(tx, 'payments', paymentNo);
      if (!current || current.status !== 'unpaid' || current.expireAt <= now()) bad('付款单已关闭或超时');
      if (current.method && current.method !== 'wechat') bad('请继续使用已选择的付款方式');
      await tx.collection('payments').doc(paymentNo).update({ data: { method: 'wechat', initiatedAt: now() } });
    });
    await markPaymentPaid(paymentNo, 'MOCK'); return { mock: true, paid: true };
  }
  // 先标记「发起中」并把付款期限补足到微信要求的至少5分钟（每笔最多比原期限多6分钟，不能无限续占库存）；
  // 统一下单成功后才写 initiatedAt，失败不会留下「已发起」的假记录。
  const prepared = await txn(async (tx) => {
    const current = await read(tx, 'payments', paymentNo);
    if (!current || current.status !== 'unpaid' || current.expireAt <= now()) bad('付款单已关闭或超时');
    if (current.method && current.method !== 'wechat') bad('请继续使用已选择的付款方式');
    if (current.initiatedAt && current.wxPayment) return { reuse: current.wxPayment };
    const cap = (current.firstCreatedAt || current.createdAt || now()) + shop.UNPAID_TIMEOUT_MIN * 60e3 + pay.MIN_PAY_WINDOW_MS;
    const needed = now() + pay.MIN_PAY_WINDOW_MS;
    if (needed > cap) bad('付款时间不足，订单即将超时，请重新下单');
    const expireAt = Math.max(current.expireAt, needed);
    await tx.collection('payments').doc(paymentNo).update({ data: { method: 'wechat', initiatingAt: now(), expireAt } });
    if (expireAt > current.expireAt) await extendTargetExpire(tx, current, expireAt);
    return { payment: { ...current, method: 'wechat', expireAt } };
  });
  if (prepared.reuse) return { payment: prepared.reuse };
  let payment;
  try { payment = await pay.unifiedPayment(prepared.payment, openid, ctx); } catch (e) {
    await C('payments').doc(paymentNo).update({ data: { initiateFailedAt: now(), initiateError: String(e && e.message || '').slice(0, 100) } }).catch(() => {});
    throw e;
  }
  const still = await txn(async (tx) => {
    const current = await read(tx, 'payments', paymentNo);
    if (!current || current.status !== 'unpaid') return false;
    await tx.collection('payments').doc(paymentNo).update({ data: { initiatedAt: now(), wxPayment: payment } });
    return true;
  });
  if (!still) { await pay.close(prepared.payment.paymentNo).catch(() => {}); bad('付款单已关闭或超时'); }
  return { payment };
}
async function extendTargetExpire(tx, p, expireAt) {
  const target = p.purpose === 'order' ? ['orders', p.orderId || p.targetId] : p.purpose === 'change' ? ['order_changes', p.targetId] : ['topups', p.targetId];
  const doc = target[1] && await read(tx, target[0], target[1]);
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
  const lots = Array.isArray(u.walletLots) ? u.walletLots : [{ available: Math.max(0, (u.balance || 0) - (u.frozenBalance || 0)), mock: true }];
  const frozen = Array.isArray(u.walletFrozenLots) ? u.walletFrozenLots : [{ amount: u.frozenBalance || 0, mock: true }];
  const mockMode = pay.isMock();
  const availableBalance = lots.filter((l) => !!l.mock === mockMode).reduce((s, l) => s + (l.available || 0), 0);
  const frozenBalance = frozen.filter((l) => !!l.mock === mockMode).reduce((s, l) => s + (l.amount || 0), 0);
  const testBalance = lots.filter((l) => l.mock).reduce((s, l) => s + (l.available || 0), 0) + frozen.filter((l) => l.mock).reduce((s, l) => s + (l.amount || 0), 0);
  return { balance: availableBalance + frozenBalance, availableBalance, frozenBalance, totalBalance: u.balance || 0, testBalance };
}
async function allRows(query) {
  const rows = new Map();
  for (let skip = 0; ; skip += 100) {
    const r = await query.skip(skip).limit(100).get(); r.data.forEach((row) => rows.set(row._id, row));
    if (r.data.length < 100) return [...rows.values()];
  }
}
// 顾客侧只返回白名单字段，不带店员/店主 openid（operator 等）。
function publicLedgerRow(r) {
  return { _id: r._id, type: r.type, amount: r.amount || 0, walletDelta: r.walletDelta || 0, balanceDelta: r.balanceDelta || r.walletDelta || 0,
    note: r.note || '', createdAt: r.createdAt, orderId: r.orderId || '', topupId: r.topupId || '', paymentMethod: r.paymentMethod || '', mock: !!r.mock };
}
function publicRefund(r) {
  return { _id: r._id, status: r.status, purpose: r.purpose || '', amount: r.amount, goodsAmount: r.goodsAmount || 0, shippingAmount: r.shippingAmount || 0,
    reason: r.reason || '', requiresReturn: !!r.requiresReturn, stockReturned: !!r.stockReturned, stockReturnError: r.stockReturnError || '',
    items: (r.items || []).map((l) => ({ lineId: l.lineId, productId: l.productId, skuId: l.skuId, qty: l.qty, amount: l.amount, returnedQty: l.returnedQty || 0 })),
    error: r.error || '', createdAt: r.createdAt, finishedAt: r.finishedAt || 0 };
}
async function wallet(openid) {
  const [u, s, rows, topups] = await Promise.all([getDoc('users', openid), getSettings(),
    C('ledger').where({ openid }).orderBy('createdAt', 'desc').limit(50).get(), C('topups').where({ openid }).orderBy('createdAt', 'desc').limit(30).get()]);
  const summary = walletSummary(u || {});
  const { balance, frozenBalance, availableBalance } = summary; const netConsumption = u && u[pay.isMock() ? 'mockNetConsumption' : 'netConsumption'] || 0;
  const level = u && u[pay.isMock() ? 'mockMemberLevel' : 'memberLevel'] || { id: 'base', name: '普通会员', threshold: 0 };
  return { ...summary, mock: pay.isMock(), netConsumption, level, levels: s.memberLevels,
    nextLevel: s.memberLevels.find((l) => l.threshold > Math.max(netConsumption, level.threshold)) || null,
    rechargeOpen: s.rechargeOpen && s.topupTiers.length > 0 && !pay.unavailable(), topupTiers: s.topupTiers,
    ledger: rows.data.map(publicLedgerRow), topups: topups.data.map(({ _id, amount, status, mock, consumedAmount, refundedAmount, pendingRefundAmount, createdAt, paidAt, expireAt }) =>
      ({ _id, amount, status, mock: !!mock, consumedAmount: consumedAmount || 0, refundedAmount: refundedAmount || 0, pendingRefundAmount: pendingRefundAmount || 0, createdAt, paidAt: paidAt || 0, expireAt: expireAt || 0 })) };
}
async function createTopup(openid, { amount, requestId }) {
  const s = await getSettings(); amount = money(amount);
  if (!s.rechargeOpen || !s.topupTiers.includes(amount) || pay.unavailable()) bad('充值尚未开放或档位无效');
  const id = operationId('T', openid, '', requestId);
  return txn(async (tx) => {
    const old = await read(tx, 'topups', id);
    if (old) { if (old.amount !== amount) bad('同一次充值请求金额不一致'); return { ...old, id }; }
    const t = { openid, amount, mock: pay.isMock(), status: 'unpaid', consumedAmount: 0, refundedAmount: 0, createdAt: now(),
      expireAt: now() + shop.UNPAID_TIMEOUT_MIN * 60e3, paymentId: id };
    await tx.collection('topups').doc(id).set({ data: t });
    await ensurePayment(tx, { id, openid, amount, purpose: 'topup', targetId: id, expireAt: t.expireAt, title: '十一的面包余额充值' });
    return { _id: id, id, ...t };
  });
}
async function payTopup(openid, { id }, ctx) {
  const t = await getDoc('topups', id); if (!t || t.openid !== openid) bad('充值单不存在');
  return payRecord(openid, t.paymentId, 'wechat', ctx);
}
async function confirmTopup(openid, { id }) {
  const t = await getDoc('topups', id); if (!t || t.openid !== openid) bad('充值单不存在');
  if (t.status === 'unpaid') await verifyPayment(t.paymentId);
  const { openid: _, ...out } = await getDoc('topups', id); return out;
}
async function reserveRefund(tx, spec) {
  const old = await read(tx, 'refunds', spec.id);
  if (old) { if (old.signature !== spec.signature) bad('同一次退款请求内容不一致'); return old; }
  const payments = [];
  for (const id of spec.paymentIds) { const p = await read(tx, 'payments', id); if (p && p.status === 'paid') payments.push(p); }
  payments.sort((a, b) => (b.paidAt || 0) - (a.paidAt || 0) || b._id.localeCompare(a._id));
  let left = spec.amount; const allocations = [];
  for (const p of payments) {
    const n = Math.min(left, p.amount - (p.refundedAmount || 0) - (p.reservedRefundAmount || 0));
    if (n <= 0) continue;
    const refundNo = 'R' + crypto.createHash('sha256').update(spec.id + p._id).digest('hex').slice(0, 27);
    allocations.push({ paymentId: p._id, amount: n, method: p.method || 'wechat', status: 'pending', refundNo, attempt: 0 });
    await tx.collection('payments').doc(p._id).update({ data: { reservedRefundAmount: (p.reservedRefundAmount || 0) + n } });
    left -= n; if (!left) break;
  }
  if (left) bad('退款超过尚可退金额');
  const r = { ...spec, allocations, status: 'processing', createdAt: now(), stockReturned: false };
  delete r.paymentIds; const { id, ...data } = r;
  await tx.collection('refunds').doc(id).set({ data }); return { _id: id, ...data };
}
function lineRefundAmount(l, qty) {
  const old = l.refundedQty || 0; const net = l.netAmount === undefined ? l.price * l.qty - (l.discountAmount || 0) : l.netAmount;
  return Math.floor(net * (old + qty) / l.qty) - Math.floor(net * old / l.qty);
}
function hasStarted(o) {
  return !!(o.preparingAt || o.readyAt || o.shippedAt || o.verifiedAt || o.verificationAt || o.finishedAt || o.preparationStatus && o.preparationStatus !== 'queued' || ['shipped', 'completed'].includes(o.status));
}
async function refundOrder(operator, params) {
  await requireAdmin(operator); const ownerOk = await isOwnerOperator(operator);
  const id = operationId('F', operator, params.id, params.requestId);
  const signature = JSON.stringify({ id: params.id, items: params.items || [], amount: params.amount, shippingAmount: params.shippingAmount, reason: str(params.reason) });
  const r = await txn(async (tx) => {
    const previous = await read(tx, 'refunds', id); if (previous) { if (previous.signature !== signature) bad('同一次退款内容不一致'); return previous; }
    const o = await read(tx, 'orders', params.id);
    if (!o || !['paid', 'shipped', 'completed', 'refunded'].includes(o.status)) bad('订单状态不支持退款');
    if (o.pendingChangeId || o.pendingRefundId || o.financialLock) bad('订单有进行中的改单或退款，请先完成');
    await ensureLegacyPayment(tx, o);
    const items = []; let goodsAmount = 0;
    const selectedItems = params.items === undefined && params.shippingAmount === undefined && params.amount === undefined
      ? o.items.map((l) => ({ lineId: l.lineId || l.productId + ':' + l.skuId, qty: l.qty - (l.refundedQty || 0) })).filter((l) => l.qty > 0) : params.items;
    if (Array.isArray(selectedItems)) {
      const seen = new Set();
      for (const selected of selectedItems) {
        if (seen.has(selected.lineId)) bad('退款商品重复'); seen.add(selected.lineId);
        const l = o.items.find((x) => (x.lineId || x.productId + ':' + x.skuId) === selected.lineId);
        const qty = Number(selected.qty);
        if (!l || !Number.isInteger(qty) || qty <= 0 || qty > l.qty - (l.refundedQty || 0)) bad('退款商品或数量超过可退数量');
        if (o.refundAmount && o.schemaVersion !== 3 && !o.items.some((x) => x.refundedQty)) bad('历史退款未分配到商品，请先核对');
        const amount = lineRefundAmount(l, qty); goodsAmount += amount;
        items.push({ lineId: selected.lineId, productId: l.productId, skuId: l.skuId, qty, amount, returnedQty: 0 });
      }
    }
    if (items.length && o.shipmentId && o.fulfillmentLocked && !['shipped', 'completed'].includes(o.status)) bad('请先取消配送任务再退商品');
    let shippingAmount = params.shippingAmount === undefined ? 0 : money(params.shippingAmount, true);
    const remainingShipping = Math.max(0, o.shippingFee - (o.shippingRefundedAmount || 0));
    const allGoods = items.length && o.items.every((l) => (l.refundedQty || 0) + (items.find((x) => x.lineId === (l.lineId || l.productId + ':' + l.skuId)) || { qty: 0 }).qty === l.qty);
    if (allGoods && !o.deliveryCostIncurred && !o.deliveryFeeIncurred && !o.shippedAt && !o.shipmentId) shippingAmount = remainingShipping;
    if (shippingAmount > remainingShipping) bad('运费退款超过可退运费');
    let amount = goodsAmount + shippingAmount;
    let unallocated = false;
    if (!items.length && !shippingAmount && params.amount !== undefined) {
      if (o.schemaVersion === 3) bad('请按商品数量退款，运费请单独选择');
      amount = money(params.amount); unallocated = true;
    }
    if (!amount && !items.length) bad('请选择退款商品或运费');
    assertRefundAllowed(amount, ownerOk);
    const requiresReturn = hasStarted(o) || !!o.paidAfterCancel;
    const refund = await reserveRefund(tx, { id, signature, amount, purpose: 'order', openid: o.openid, orderId: o._id,
      operator, reason: str(params.reason, 200), items, goodsAmount, shippingAmount, requiresReturn, unallocated, mock: !!o.mock || o.transactionId === 'MOCK', legacy: o.schemaVersion !== 3,
      paymentIds: o.paymentIds || [o.orderNo || o._id] });
    await tx.collection('orders').doc(o._id).update({ data: { pendingRefundId: id, financialLock: true } });
    return refund;
  });
  await processRefund(r._id); return getDoc('refunds', r._id);
}
async function completeAllocation(refundId, index) {
  await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId); const a = r && r.allocations[index];
    if (!r || !a || a.status === 'success') return;
    const p = await read(tx, 'payments', a.paymentId); if (!p) bad('退款付款记录需要核对');
    let walletReturned = p.walletReturned || {};
    if (a.method === 'balance') walletReturned = await restoreWallet(tx, p, a.amount);
    const allocations = r.allocations.map((x, i) => i === index ? { ...x, status: 'success', finishedAt: now() } : x);
    await tx.collection('payments').doc(p._id).update({ data: { refundedAmount: (p.refundedAmount || 0) + a.amount,
      reservedRefundAmount: Math.max(0, (p.reservedRefundAmount || 0) - a.amount), walletReturned } });
    await tx.collection('refunds').doc(refundId).update({ data: { allocations } });
    await ledger(tx, 'refund-' + refundId + '-' + index, { type: 'refund', openid: r.openid, orderId: r.orderId || '',
      topupId: r.topupId || '', paymentId: p._id, refundId, paymentMethod: a.method, amount: a.amount,
      cashDelta: a.method === 'wechat' && p.transactionId !== 'MOCK' ? -a.amount : 0,
      walletDelta: a.method === 'balance' ? a.amount : 0,
      mock: !!p.mock || p.transactionId === 'MOCK', note: r.reason || (r.purpose === 'topup' ? '充值本金退款' : '订单退款') });
  });
}
async function inventoryReturnAvailable(tx, o, items) {
  if (require('./orders').orderShape(o).source === 'group') {
    const g = await read(tx, 'groups', o.groupId);
    return !!g && items.every((l) => (g.items || []).some((x) => x.productId === l.productId && x.skuId === l.skuId));
  }
  for (const id of new Set(items.map((l) => l.productId))) {
    const p = await read(tx, 'products', id);
    if (!p || !items.filter((l) => l.productId === id).every((l) => (p.skus || []).some((x) => x.id === l.skuId))) return false;
  }
  return true;
}
async function finishRefund(refundId) {
  const s = await getSettings();
  await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    if (!r || r.status === 'success' || !r.allocations.every((a) => a.status === 'success')) return;
    if (r.purpose === 'late') {
      for (const a of r.allocations) await tx.collection('payments').doc(a.paymentId).update({ data: { automaticRefundRequired: false } });
    } else if (r.purpose === 'topup') {
      const topup = await read(tx, 'topups', r.topupId); const u = await userIn(tx, r.openid);
      u.balance -= r.amount; u.frozenBalance = Math.max(0, u.frozenBalance - r.amount); u.walletFrozenLots = (u.walletFrozenLots || []).filter((l) => l.topupId !== r.topupId); await saveUser(tx, u);
      await tx.collection('topups').doc(r.topupId).update({ data: { refundedAmount: (topup.refundedAmount || 0) + r.amount,
        pendingRefundAmount: 0, status: (topup.refundedAmount || 0) + r.amount === topup.amount ? 'refunded' : 'paid' } });
      await ledger(tx, 'topup-wallet-refund-' + refundId, { type: 'balance_refund', openid: r.openid, topupId: r.topupId, refundId, mock: !!r.mock, amount: r.amount, walletDelta: -r.amount, note: '扣回已原路退还的充值本金' });
    } else if (r.orderId && r.purpose !== 'late') {
      const o = await read(tx, 'orders', r.orderId);
      if (!o) bad('退款原订单需要核对');
      const data = { refundAmount: (o.refundAmount || 0) + r.amount };
      if (r.purpose === 'order') {
        const items = o.items.map((l) => {
          const selected = r.items.find((x) => x.lineId === (l.lineId || l.productId + ':' + l.skuId));
          return selected ? { ...l, refundedQty: (l.refundedQty || 0) + selected.qty, refundedAmount: (l.refundedAmount || 0) + selected.amount } : l;
        });
        data.items = items; data.shippingRefundedAmount = (o.shippingRefundedAmount || 0) + r.shippingAmount;
        data.pendingRefundId = ''; data.financialLock = !!o.shippingRefundBatchId; data.version = (o.version || 0) + 1;
        if (items.every((l) => l.qty === (l.refundedQty || 0)) || r.unallocated && data.refundAmount >= (o.paidAmount || o.total)) {
          data.status = 'refunded'; data.finishedAt = now();
        }
        Object.assign(data, require('./orders').statusAfterUnlock(o, data)); // O13：锁期间已交寄的单补齐状态
        if (r.items.length && !r.requiresReturn && !o.stockReturned && !o.paidAfterCancel) {
          if (await inventoryReturnAvailable(tx, o, r.items)) {
            await require('./orders').adjustStock(tx, o, r.items, 'return');
            await tx.collection('refunds').doc(refundId).update({ data: { stockReturned: true,
              items: r.items.map((l) => ({ ...l, returnedQty: l.qty })) } });
          } else {
            // 历史库存被删除不能让已到账退款停在处理中；钱和数量先落账，返库单独核对。
            await tx.collection('refunds').doc(refundId).update({ data: { requiresReturn: true, stockReturnError: '原库存记录缺失，退款已成功，请核对返库存' } });
          }
        }
        if (r.goodsAmount) {
          await changeConsumption(tx, o.openid, -r.goodsAmount, s.memberLevels, !!r.mock);
          await ledger(tx, 'sales-refund-' + refundId, { type: 'sale_adjustment', openid: o.openid, orderId: o._id,
            amount: r.goodsAmount, mock: !!r.mock, salesDelta: -r.goodsAmount, note: '退商品减少净消费' });
        }
      }
      await tx.collection('orders').doc(o._id).update({ data });
    }
    await tx.collection('refunds').doc(refundId).update({ data: { status: 'success', finishedAt: now(), processingUntil: 0, error: '' } });
  });
  const r = await getDoc('refunds', refundId);
  if (r && r.status === 'success' && r.purpose === 'change') await require('./changes').commitChange(r.changeId);
}
async function processRefund(refundId) {
  const token = newId('lease');
  const claimed = await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    if (!r || r.status === 'success' || r.processingUntil > now()) return false;
    await tx.collection('refunds').doc(refundId).update({ data: { processingUntil: now() + 60000, processingToken: token } }); return true;
  });
  if (!claimed) return;
  try {
    let r = await getDoc('refunds', refundId);
    for (let i = 0; i < r.allocations.length; i++) {
      let a = r.allocations[i]; if (a.status === 'success') continue;
      const p = await getDoc('payments', a.paymentId);
      if (a.method === 'balance' || p.transactionId === 'MOCK') { await completeAllocation(refundId, i); r = await getDoc('refunds', refundId); continue; }
      try {
        let q = a.submittedAt ? await pay.queryRefund(a.refundNo) : { status: 'NOT_FOUND' };
        if (q.status === 'REFUNDCLOSE' || q.status === 'CLOSED') {
          // 微信已确认原退款关闭，才能换子退款号；不确定/处理中仍沿用原号。
          a = await txn(async (tx) => {
            const current = await read(tx, 'refunds', refundId); const part = current.allocations[i];
            if (part.status === 'success' || part.refundNo !== a.refundNo) return part;
            const attempt = (part.attempt || 0) + 1;
            const refundNo = 'R' + crypto.createHash('sha256').update(refundId + part.paymentId + ':retry:' + attempt).digest('hex').slice(0, 27);
            const next = { ...part, refundNo, attempt, submittedAt: 0, previousRefundNos: [...(part.previousRefundNos || []), part.refundNo] };
            await tx.collection('refunds').doc(refundId).update({ data: { allocations: current.allocations.map((x, j) => j === i ? next : x) } });
            return next;
          });
          if (a.status === 'success') continue;
          q = { status: 'NOT_FOUND' };
        }
        if (q.status !== 'SUCCESS' && q.status !== 'PROCESSING') {
          await txn(async (tx) => {
            const current = await read(tx, 'refunds', refundId);
            if (!current || current.allocations[i].status === 'success') return;
            const allocations = current.allocations.map((x, j) => j === i ? { ...x, submittedAt: x.submittedAt || now() } : x);
            await tx.collection('refunds').doc(refundId).update({ data: { allocations } });
          });
          // 查询未确定受理时，用同一退款号补发；微信按退款号幂等。
          try { await pay.refund({ orderNo: p.paymentNo, refundNo: a.refundNo, total: p.amount, amount: a.amount, reason: r.reason }); } catch (e) {}
          q = await pay.queryRefund(a.refundNo);
        }
        if (q.status === 'SUCCESS') await completeAllocation(refundId, i);
        else await C('refunds').doc(refundId).update({ data: { error: q.status === 'PROCESSING' ? '微信退款处理中' : '微信退款待核对', status: 'processing' } });
      } catch (e) {
        await C('refunds').doc(refundId).update({ data: { error: '退款待核对，请稍后查询', status: 'processing' } });
      }
      r = await getDoc('refunds', refundId);
    }
    await finishRefund(refundId);
  } finally {
    await txn(async (tx) => {
      const r = await read(tx, 'refunds', refundId);
      if (r && r.processingToken === token) await tx.collection('refunds').doc(refundId).update({ data: { processingUntil: 0 } });
    });
  }
}
async function returnRefundStock(operator, { id, refundId, items }) {
  await requireAdmin(operator); id = refundId || id;
  return txn(async (tx) => {
    const r = await read(tx, 'refunds', id); if (!r || r.status !== 'success' || !r.items.length) bad('请选择已成功的商品退款');
    if (r.stockReturned) return { ok: true, alreadyReturned: true };
    const o = await read(tx, 'orders', r.orderId); if (!o || o.paidAfterCancel || o.stockReturned) bad('此单库存已经释放或需要核对');
    const back = r.items.map((l) => {
      const requested = Array.isArray(items) ? items.find((x) => x.lineId === l.lineId) : { qty: l.qty - (l.returnedQty || 0) };
      const qty = requested ? Number(requested.qty) : 0;
      if (!Number.isInteger(qty) || qty < 0 || qty > l.qty - (l.returnedQty || 0)) bad('返库存数量超过尚未返还数量');
      return { ...l, qty };
    }).filter((l) => l.qty > 0);
    if (!back.length) bad('没有需要返还的库存');
    await require('./orders').adjustStock(tx, o, back, 'return');
    const next = r.items.map((l) => ({ ...l, returnedQty: (l.returnedQty || 0) + (back.find((x) => x.lineId === l.lineId) || { qty: 0 }).qty }));
    await tx.collection('refunds').doc(id).update({ data: { items: next, stockReturned: next.every((l) => l.qty === l.returnedQty), stockReturnedAt: now(), stockReturnedBy: operator } });
    return { ok: true };
  });
}
async function refundTopup(operator, { id: topupId, amount, requestId, reason }) {
  await requireOwner(operator); amount = money(amount);
  const id = operationId('F', operator, topupId, requestId); const signature = JSON.stringify({ topupId, amount, reason: str(reason) });
  const refund = await txn(async (tx) => {
    const old = await read(tx, 'refunds', id); if (old) { if (old.signature !== signature) bad('同一次退款内容不一致'); return old; }
    const topup = await read(tx, 'topups', topupId);
    if (!topup || topup.status !== 'paid' || topup.pendingRefundAmount) bad('充值单状态不支持退款');
    const u = await userIn(tx, topup.openid); const lot = u.walletLots.find((l) => l.topupId === topupId);
    if (!lot || lot.available < amount || u.balance - u.frozenBalance < amount) bad('退款超过该笔尚未消费的本金');
    lot.available -= amount; u.frozenBalance += amount; u.walletFrozenLots = [...(u.walletFrozenLots || []), { topupId, amount, mock: !!lot.mock }]; await saveUser(tx, u);
    await tx.collection('topups').doc(topupId).update({ data: { pendingRefundAmount: amount } });
    return reserveRefund(tx, { id, signature, amount, purpose: 'topup', topupId, openid: topup.openid, operator,
      reason: str(reason, 200), mock: !!topup.mock, items: [], goodsAmount: 0, shippingAmount: 0, paymentIds: [topup.paymentId] });
  });
  await processRefund(refund._id); return getDoc('refunds', refund._id);
}
async function refundLatePayment(p) {
  const id = 'L' + crypto.createHash('sha256').update(p._id).digest('hex').slice(0, 28);
  const r = await txn((tx) => reserveRefund(tx, { id, signature: p._id, amount: p.amount, purpose: 'late',
    openid: p.openid, orderId: p.orderId || '', operator: 'system', reason: '已撤销付款的晚到回调自动退回',
    items: [], goodsAmount: 0, shippingAmount: 0, paymentIds: [p._id] }));
  await processRefund(r._id);
}
async function financeLedger(operator, { from, to, openid } = {}) {
  await requireOwner(operator);
  if (from && !Number.isFinite(Number(from)) || to && !Number.isFinite(Number(to))) bad('日期范围无效');
  const filters = []; if (openid) filters.push({ openid });
  if (from) filters.push({ createdAt: _.gte(Number(from)) }); if (to) filters.push({ createdAt: _.lt(Number(to)) });
  let query = C('ledger');
  if (filters.length) query = query.where(_.and ? _.and(filters) : Object.assign({}, ...filters.slice(0, from && to ? -1 : undefined)));
  const [all, topups, users] = await Promise.all([allRows(query.orderBy('createdAt', 'desc')),
    allRows(openid ? C('topups').where({ openid }).orderBy('createdAt', 'desc') : C('topups').orderBy('createdAt', 'desc')), allRows(C('users'))]);
  const rows = all.filter((r) => (!from || r.createdAt >= Number(from)) && (!to || r.createdAt < Number(to)) && (!openid || r.openid === openid));
  return { ledger: rows, topups, users: users.map((u) => ({ _id: u._id, nickname: u.nickname || '', ...walletSummary(u),
    netConsumption: u[pay.isMock() ? 'mockNetConsumption' : 'netConsumption'] || 0,
    level: u[pay.isMock() ? 'mockMemberLevel' : 'memberLevel'] || { id: 'base', name: '普通会员', threshold: 0 } })) };
}
async function adjustBalance(operator, { openid, delta, reason, requestId }) {
  await requireOwner(operator); openid = str(openid, 128); if (!openid) bad('请选择要调整余额的会员'); delta = Number(delta);
  if (!Number.isSafeInteger(delta) || !delta || !str(reason)) bad('请填写有效调整金额和原因');
  const id = operationId('A', operator, openid, requestId);
  return txn(async (tx) => {
    const old = await read(tx, 'ledger', id); if (old) { if (old.walletDelta !== delta) bad('同一次调整金额不一致'); return { ok: true }; }
    const u = await userIn(tx, openid);
    if (delta < 0) await consumeWallet(tx, u, -delta);
    else { u.balance += delta; u.walletLots.push({ topupId: '', available: delta, mock: pay.isMock() }); await saveUser(tx, u); }
    await ledger(tx, id, { type: 'adjustment', openid, operator, amount: Math.abs(delta), walletDelta: delta, note: str(reason, 200) });
    return { ok: true };
  });
}
const RECONCILE_BATCH = 50;
const RECONCILE_MAX_DIFFERENCES = 200;
/** 一批会员对账：先读会员，再汇总这批会员的余额流水，最后复读会员；期间余额有变动的记为待复核。 */
async function reconcileUsers(users) {
  if (!users.length) return { pending: [], differences: [] };
  const ids = users.map((u) => u._id);
  const rows = await allRows(C('ledger').where({ openid: _.in(ids) }).orderBy('createdAt', 'asc'));
  const after = new Map((await C('users').where({ _id: _.in(ids) }).limit(ids.length).get()).data.map((u) => [u._id, u]));
  const sums = new Map(); rows.forEach((r) => sums.set(r.openid, (sums.get(r.openid) || 0) + (r.walletDelta || r.balanceDelta || 0)));
  const pending = [], differences = [];
  for (const u of users) {
    const last = after.get(u._id);
    if (!last || (last.walletVersion || 0) !== (u.walletVersion || 0) || last.balance !== u.balance) { pending.push(u._id); continue; }
    if ((u.balance || 0) !== (sums.get(u._id) || 0)) differences.push({ openid: u._id, balance: u.balance || 0, ledgerBalance: sums.get(u._id) || 0 });
  }
  return { pending, differences };
}
/**
 * 每日余额对账：按会员 _id 游标分批，进度存在 counters/wallet-reconcile，可跨多次定时任务续跑。
 * 店主手动核对时：当天已完成则重新开始一轮，未完成则接着上次进度。
 */
async function walletReconcile(operator, params, { deadline } = {}) {
  if (operator) await requireOwner(operator);
  if (!deadline) deadline = now() + 40e3;
  const day = cnDate();
  let st = await getDoc('counters', 'wallet-reconcile');
  const recheck = st && st.day === day && st.done && (st.pending || []).length && !operator;
  if (!st || st.day !== day || st.done && !recheck || st.cursor === undefined) {
    st = { day, cursor: '', checked: 0, pending: [], differences: [], done: false, startedAt: now() };
  }
  if (recheck) {
    const ids = st.pending.slice(0, RECONCILE_BATCH);
    const users = (await C('users').where({ _id: _.in(ids) }).limit(ids.length).get()).data;
    const r = await reconcileUsers(users);
    st.pending = [...st.pending.slice(ids.length), ...r.pending];
    st.differences = [...st.differences.filter((d) => !ids.includes(d.openid)), ...r.differences].slice(0, RECONCILE_MAX_DIFFERENCES);
    st.checked += users.length - r.pending.length;
  }
  while (!st.done && timeLeft(deadline)) {
    const batch = (await C('users').where({ _id: _.gt(st.cursor) }).orderBy('_id', 'asc').limit(RECONCILE_BATCH).get()).data;
    const r = await reconcileUsers(batch);
    st.pending = [...st.pending, ...r.pending]; st.differences = [...st.differences, ...r.differences].slice(0, RECONCILE_MAX_DIFFERENCES);
    st.checked += batch.length - r.pending.length;
    if (batch.length) st.cursor = batch[batch.length - 1]._id;
    if (batch.length < RECONCILE_BATCH) st.done = true;
    const { _id, ...data } = st; data.at = now();
    await C('counters').doc('wallet-reconcile').set({ data });
  }
  const { _id, ...data } = st; data.at = now();
  await C('counters').doc('wallet-reconcile').set({ data });
  return { checked: st.checked, pending: st.pending, differences: st.differences, done: !!st.done };
}
async function orderFinance(o) {
  const [payments, refunds] = await Promise.all([C('payments').where({ orderId: o._id }).get(), C('refunds').where({ orderId: o._id }).get()]);
  const c = o.pendingChangeId ? await getDoc('order_changes', o.pendingChangeId) : null;
  return { paymentRecords: payments.data.map(publicPayment), refunds: refunds.data.map(publicRefund),
    pendingChange: c ? require('./changes').publicChange(c) : null };
}
function shippingAddressKey(o) {
  const a = o.address || {};
  const normalize = (v) => String(v || '').replace(/\s+/g, '').trim();
  return [o.openid, o.groupId, require('./orders').orderShape(o).fulfillment, a.name, a.phone, a.province, a.city, a.district, a.detail].map(normalize).join('|');
}
function publicShippingRefundBatch(b) {
  return { _id: b._id, id: b._id, status: b.status, totalShippingAmount: b.totalShippingAmount,
    expectedShippingAmount: b.expectedShippingAmount, refundAmount: b.refundAmount, results: b.results, updatedAt: b.updatedAt || b.createdAt };
}
async function refundMergedShipping(operator, { orderIds, expectedShippingAmount, requestId }) {
  await requireAdmin(operator); expectedShippingAmount = money(expectedShippingAmount, true); const ownerOk = await isOwnerOperator(operator);
  if (!Array.isArray(orderIds) || orderIds.length < 2 || orderIds.length > 20 || new Set(orderIds).size !== orderIds.length) bad('请选择2至20笔不同的合并订单');
  orderIds = orderIds.map((id) => str(id, 64)).sort();
  const id = operationId('SB', operator, 'merged-shipping', requestId);
  const signature = JSON.stringify({ orderIds, expectedShippingAmount });
  const batch = await txn(async (tx) => {
    const old = await read(tx, 'shipping_refund_batches', id);
    if (old) { if (old.signature !== signature) bad('同一次合并邮费确认内容不一致'); return old; }
    const list = [];
    for (const orderId of orderIds) {
      const o = await read(tx, 'orders', orderId); const shape = o && require('./orders').orderShape(o);
      if (!o || shape.source !== 'group' || !['courier', 'express'].includes(shape.fulfillment) || !['paid', 'shipped', 'completed', 'refunded'].includes(o.status)) bad('只能处理已付款的同团配送订单');
      if (o.financialLock || o.pendingRefundId || o.pendingChangeId || o.shippingRefundBatchId) bad('订单有进行中的改单或退款');
      if (!o.address || !o.address.name || !o.address.phone || !o.address.detail) bad('合并订单地址不完整');
      if (list.length && (shippingAddressKey(o) !== shippingAddressKey(list[0]) || (o.shipmentId || '') !== (list[0].shipmentId || ''))) bad('合并退邮费要求同用户、同团、同地址、同方式，且属于同一包裹或均未打包');
      await ensureLegacyPayment(tx, o); list.push(o);
    }
    const totalShippingAmount = list.reduce((sum, o) => sum + Math.max(0, o.shippingFee - (o.shippingRefundedAmount || 0)), 0);
    if (expectedShippingAmount > totalShippingAmount) bad('应收邮费不能高于当前已收邮费');
    const refundAmount = totalShippingAmount - expectedShippingAmount; let left = refundAmount; const results = [];
    assertRefundAllowed(refundAmount, ownerOk);
    list.sort((a, b) => b.createdAt - a.createdAt || b._id.localeCompare(a._id));
    for (const o of list) {
      const amount = Math.min(left, Math.max(0, o.shippingFee - (o.shippingRefundedAmount || 0))); left -= amount;
      let refundId = '';
      if (amount) {
        refundId = 'F' + crypto.createHash('sha256').update(id + o._id).digest('hex').slice(0, 28);
        await reserveRefund(tx, { id: refundId, signature: id + ':' + o._id, amount, purpose: 'order', openid: o.openid, orderId: o._id,
          operator, reason: '合并发货退多收邮费', items: [], goodsAmount: 0, shippingAmount: amount, requiresReturn: false,
          shippingRefundBatchId: id, paymentIds: o.paymentIds || [o.orderNo || o._id] });
      }
      results.push({ orderId: o._id, refundId, amount, status: amount ? 'processing' : 'success', error: '' });
      if (refundAmount) await tx.collection('orders').doc(o._id).update({ data: { shippingRefundBatchId: id,
        financialLock: true, ...(refundId ? { pendingRefundId: refundId } : {}) } });
    }
    const data = { signature, operator, orderIds, status: refundAmount ? 'processing' : 'success', totalShippingAmount,
      expectedShippingAmount, refundAmount, results, createdAt: now(), updatedAt: now() };
    await tx.collection('shipping_refund_batches').doc(id).set({ data }); return { _id: id, ...data };
  });
  await processShippingRefundBatch(batch._id);
  return publicShippingRefundBatch(await getDoc('shipping_refund_batches', batch._id));
}
async function processShippingRefundBatch(id) {
  const token = newId('sb');
  const claimed = await txn(async (tx) => {
    const b = await read(tx, 'shipping_refund_batches', id);
    if (!b || b.status === 'success' || b.processingUntil > now()) return false;
    await tx.collection('shipping_refund_batches').doc(id).update({ data: { processingUntil: now() + 60000, processingToken: token } }); return true;
  });
  if (!claimed) return;
  try {
    const b = await getDoc('shipping_refund_batches', id);
    const pending = b.results.filter((r) => r.refundId && r.status !== 'success').slice(0, 5);
    for (const row of pending) await processRefund(row.refundId).catch(() => {});
    await txn(async (tx) => {
      const current = await read(tx, 'shipping_refund_batches', id); if (!current || current.status === 'success') return;
      const results = [];
      for (const row of current.results) {
        const r = row.refundId ? await read(tx, 'refunds', row.refundId) : null;
        results.push({ ...row, status: r ? r.status : 'success', error: r && r.error || '' });
      }
      const done = results.every((r) => r.status === 'success');
      if (done) for (const orderId of current.orderIds) {
        const o = await read(tx, 'orders', orderId);
        if (!o || o.shippingRefundBatchId !== id) bad('合并邮费状态需要核对');
        const unlock = { shippingRefundBatchId: '', financialLock: false, pendingRefundId: '' };
        await tx.collection('orders').doc(orderId).update({ data: { ...unlock, ...require('./orders').statusAfterUnlock(o, unlock) } });
      }
      await tx.collection('shipping_refund_batches').doc(id).update({ data: { results, status: done ? 'success' : 'processing', updatedAt: now() } });
    });
  } finally {
    await txn(async (tx) => { const b = await read(tx, 'shipping_refund_batches', id);
      if (b && b.processingToken === token) await tx.collection('shipping_refund_batches').doc(id).update({ data: { processingUntil: 0 } }); });
  }
}
async function shippingRefundBatch(operator, { id }) {
  await requireAdmin(operator); const b = await getDoc('shipping_refund_batches', id);
  if (!b) bad('合并邮费任务不存在'); return publicShippingRefundBatch(b);
}
const logFail = (scope, id) => (e) => console.error('finance maintenance', scope, id, e && e.message);
/** 资金维护：每一步前检查剩余时间，处理不完的留给下一轮。 */
async function maintenance({ deadline } = {}) {
  const out = { refundsChecked: 0 };
  const pending = await C('refunds').where({ status: 'processing' }).orderBy('createdAt', 'asc').limit(20).get();
  for (const r of pending.data) { if (!timeLeft(deadline)) return { ...out, partial: true }; await processRefund(r._id).catch(logFail('refund', r._id)); out.refundsChecked++; }
  // 余额已扣但生效事务中断时，完成原付款，不再扣第二次。
  const held = await C('payments').where({ status: 'balance_reserved' }).limit(20).get();
  for (const p of held.data) { if (!timeLeft(deadline)) return { ...out, partial: true }; if (p.walletAllocations) await markPaymentPaid(p._id, 'BALANCE').catch(logFail('balance', p._id)); }
  const late = await C('payments').where({ automaticRefundRequired: true }).limit(20).get();
  for (const p of late.data) { if (!timeLeft(deadline)) return { ...out, partial: true }; await refundLatePayment(p).catch(logFail('late', p._id)); }
  const shipping = await C('shipping_refund_batches').where({ status: 'processing' }).limit(10).get();
  for (const b of shipping.data) { if (!timeLeft(deadline)) return { ...out, partial: true }; await processShippingRefundBatch(b._id).catch(logFail('shipping', b._id)); }
  if (!timeLeft(deadline)) return { ...out, partial: true };
  const c = await getDoc('counters', 'wallet-reconcile');
  if (!c || c.day !== cnDate() || !c.done || c.pending && c.pending.length) {
    const r = await walletReconcile('', {}, { deadline: deadline || now() + 40e3 });
    out.reconcile = { checked: r.checked, done: r.done, differences: r.differences.length, pending: r.pending.length };
  }
  return out;
}
module.exports = { newId, read, money, operationId, requireAdmin, requireOwner, isOwnerOperator, assertRefundAllowed, ledger, userIn, saveUser,
  isLivePayment, paymentMayExist, closeWechatPayment, settleUnpaidOrder, expireUnpaidOrders, publicLedgerRow, publicRefund,
  changeConsumption, ensurePayment, ensureLegacyPayment, markPaymentPaid, verifyPayment, payRecord, payOrder,
  wallet, createTopup, payTopup, confirmTopup, reserveRefund, processRefund, refundOrder, returnRefundStock,
  refundTopup, financeLedger, adjustBalance, walletReconcile, orderFinance, maintenance, hasStarted, publicPayment, refundMergedShipping, shippingRefundBatch, processShippingRefundBatch };
