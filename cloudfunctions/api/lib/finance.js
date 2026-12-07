// 付款、储值、退款及追加式流水。外部微信调用不放进数据库事务。
const crypto = require('crypto');
const { C, _, bad, now, txn, cnDate, getDoc, getAll, getSettings, str } = require('./common');
const pay = require('./pay');
const shop = require('../shop.config');
const newId = (prefix) => prefix + now().toString(36) + crypto.randomBytes(6).toString('hex');
const read = async (tx, coll, id) =>
  (
    await tx
      .collection(coll)
      .doc(String(id))
      .get()
      .catch(() => ({}))
  ).data || null;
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
const { requireAdmin, requireOwner } = require('./auth');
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
async function userIn(tx, openid) {
  const u = (await read(tx, 'users', openid)) || { _id: openid, role: 'customer', createdAt: now() };
  u.balance = Number(u.balance) || 0;
  u.frozenBalance = Number(u.frozenBalance) || 0;
  u.netConsumption = Number(u.netConsumption) || 0;
  u.walletLots = Array.isArray(u.walletLots) ? u.walletLots.map((l) => ({ ...l })) : [];
  const assigned = u.walletLots.reduce((s, l) => s + (l.available || 0), 0);
  if (u.balance - u.frozenBalance > assigned)
    u.walletLots.push({ topupId: '', available: u.balance - u.frozenBalance - assigned, mock: true });
  return u;
}
async function saveUser(tx, u) {
  u.walletVersion = (u.walletVersion || 0) + 1;
  const { _id, ...data } = u;
  await tx.collection('users').doc(_id).set({ data });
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
async function consumeWallet(tx, u, amount) {
  const eligible = u.walletLots.filter((l) => !!l.mock === pay.isMock());
  if (eligible.reduce((sum, l) => sum + (l.available || 0), 0) < amount)
    bad('余额不足，模拟余额不能用于正式订单，请微信全额支付或先充值');
  let left = amount;
  const allocations = [];
  for (const l of eligible) {
    const n = Math.min(left, l.available || 0);
    if (!n) continue;
    l.available -= n;
    left -= n;
    allocations.push({ topupId: l.topupId || '', amount: n, mock: !!l.mock });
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
async function paidOrderIn(tx, order, payment, levels, { revived = false } = {}) {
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
  if (o.status === 'cancelled') {
    if (revived)
      Object.assign(data, { revivedAfterCancel: true, stockReturned: false, cancelReason: '' }); // 已重新占用库存，按正常订单处理
    else data.paidAfterCancel = true;
  }
  const f = require('./orders').orderShape(o).fulfillment;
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
/** 已取消订单重新占用库存：先检查全部可用再扣，不足返回 false（不抛错，避免回滚付款记账） */
async function reReserve(tx, o) {
  if (o.cancelReason === 'user') return false;
  const ordersLib = require('./orders');
  const shape = ordersLib.orderShape(o);
  const lines = o.items.map((l) => ({ ...l, qty: l.qty - (l.refundedQty || 0) })).filter((l) => l.qty > 0);
  if (shape.source === 'group') {
    const g = await read(tx, 'groups', o.groupId);
    if (!g || g.closed || now() >= g.endAt) return false;
    for (const l of lines) {
      const gi = (g.items || []).find((x) => x.productId === l.productId && x.skuId === l.skuId);
      if (!gi || (gi.stock != null && gi.stock - (gi.sold || 0) < l.qty)) return false;
    }
  } else {
    const placedAt = o.createdAt || 0;
    for (const l of lines) {
      const prod = await read(tx, 'products', l.productId);
      if (!prod || prod.archived || !prod.onSale) return false;
      const sku = (prod.skus || []).find((x) => x.id === l.skuId && !x.archived);
      if (!sku) return false;
      if (sku.dailyStock != null && sku.restockedAt && sku.restockedAt > placedAt) return false;
      const need = lines
        .filter((x) => x.productId === l.productId && x.skuId === l.skuId)
        .reduce((n, x) => n + x.qty, 0);
      if (sku.stock != null && sku.stock < need) return false;
    }
  }
  await ordersLib.adjustStock(tx, o, lines, 'reserve');
  if (shape.source === 'group') {
    const g = await read(tx, 'groups', o.groupId);
    await tx
      .collection('groups')
      .doc(g._id)
      .update({ data: { joined: (g.joined || 0) + 1 } });
  }
  return true;
}
/** 晚到款记账：余额付款记余额扣减，微信付款记现金收入，模拟交易都不计 */
function lateDeltas(p, transactionId) {
  const balance = p.method === 'balance' || transactionId === 'BALANCE';
  return { cashDelta: balance || transactionId === 'MOCK' ? 0 : p.amount, walletDelta: balance ? -p.amount : 0 };
}
async function markPaymentPaid(paymentNo, transactionId, verified) {
  const settings = await getSettings();
  const result = await txn(async (tx) => {
    const p = await read(tx, 'payments', paymentNo);
    if (!p) bad('付款记录不存在');
    if (p.status === 'paid') return { changed: false, payment: p };
    if (verified && (verified.amount !== p.amount || (verified.openid && verified.openid !== p.openid)))
      bad('付款金额或付款人不一致，请核对');
    const data = {
      status: 'paid',
      paidAt: now(),
      transactionId,
      method: p.method || 'wechat',
      mock: p.environment === 'mock' || transactionId === 'MOCK',
    };
    await tx.collection('payments').doc(paymentNo).update({ data });
    Object.assign(p, data);
    if (p.purpose === 'order') {
      const o = await read(tx, 'orders', p.orderId);
      // 已取消并返库的订单收到晚到付款：库存够就重新占用后入账；不够则按晚到款原路退，避免超卖
      const revived =
        o && o.status === 'cancelled' && o.stockReturned && (!o.currentPaymentId || o.currentPaymentId === p._id)
          ? await reReserve(tx, o)
          : null;
      if (o && (!o.currentPaymentId || o.currentPaymentId === p._id) && revived !== false)
        await paidOrderIn(tx, o, p, settings.memberLevels, { revived: revived === true });
      else {
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { automaticRefundRequired: true } });
        await ledger(tx, 'late-payment-' + p._id, {
          type: 'payment',
          openid: p.openid,
          orderId: p.orderId || '',
          paymentId: p._id,
          amount: p.amount,
          paymentMethod: p.method,
          ...lateDeltas(p, transactionId),
          note: '已撤销付款晚到待退',
        });
        return { changed: true, payment: p, late: true };
      }
    } else if (p.purpose === 'topup') {
      const topup = await read(tx, 'topups', p.targetId);
      if (!topup || topup.status !== 'unpaid') {
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { automaticRefundRequired: true } });
        await ledger(tx, 'late-payment-' + p._id, {
          type: 'payment',
          openid: p.openid,
          paymentId: p._id,
          amount: p.amount,
          paymentMethod: p.method,
          ...lateDeltas(p, transactionId),
          note: '充值晚到待退',
        });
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
        await ledger(tx, 'late-payment-' + p._id, {
          type: 'payment',
          openid: p.openid,
          orderId: p.orderId,
          paymentId: p._id,
          amount: p.amount,
          paymentMethod: p.method,
          ...lateDeltas(p, transactionId),
          note: '改单补款晚到待退',
        });
        return { changed: true, payment: p, late: true };
      }
      if (!['awaiting_payment', 'paid'].includes(change.status)) bad('改单状态需要核对');
      const o = await read(tx, 'orders', p.orderId);
      if (!o || o.pendingChangeId !== change._id) {
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { automaticRefundRequired: true } });
        await ledger(tx, 'late-payment-' + p._id, {
          type: 'payment',
          openid: p.openid,
          orderId: p.orderId,
          paymentId: p._id,
          amount: p.amount,
          paymentMethod: p.method,
          ...lateDeltas(p, transactionId),
          note: '改单补款晚到待退',
        });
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
  else if (result.payment.purpose === 'change') await require('./changes').commitChange(result.payment.targetId);
  return result.changed;
}
async function verifyPayment(paymentNo) {
  let p = await getDoc('payments', paymentNo);
  if (!p) {
    const o = await getDoc('orders', paymentNo);
    if (!o) return { ok: false };
    p = await txn((tx) => ensureLegacyPayment(tx, o));
  }
  if (p.status === 'balance_reserved') {
    await markPaymentPaid(p._id, 'BALANCE');
    if (p.purpose === 'change') await require('./changes').commitChange(p.targetId);
    return { ok: true };
  }
  if (p.status === 'paid') {
    if (p.automaticRefundRequired) await refundLatePayment(p);
    if (p.purpose === 'change') await require('./changes').commitChange(p.targetId);
    return { ok: true };
  }
  if (pay.isMock()) return { ok: false };
  if (p.environment === 'mock') bad('模拟付款不能用于正式微信查单');
  const q = await pay.query(paymentNo);
  if (!q.paid) return { ok: false, state: q.state };
  if (
    !Number.isSafeInteger(q.amount) ||
    q.amount !== p.amount ||
    q.paymentNo !== p.paymentNo ||
    (q.openid && q.openid !== p.openid)
  )
    bad('微信付款金额或归属不一致，请核对');
  await markPaymentPaid(paymentNo, q.transactionId, q);
  await C('payment_alerts')
    .doc('A' + paymentNo)
    .update({ data: { resolved: true, resolvedAt: now() } })
    .catch(() => {});
  return { ok: true };
}
async function switchPayment(openid, p, method) {
  if (p.purpose === 'topup') bad('充值只能使用微信付款');
  if (p.method === 'wechat' && p.initiatedAt && !pay.isMock()) {
    const q = await pay.query(p.paymentNo);
    if (q.paid) {
      await verifyPayment(p._id);
      return { paid: true };
    }
    if (!pay.isClosedState(q.state)) await pay.close(p.paymentNo);
  }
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
        .update({ data: { method: 'balance', walletAllocations: allocations, status: 'balance_reserved' } });
    });
    try {
      await markPaymentPaid(paymentNo, 'BALANCE');
    } catch (e) {
      /* 不释放已扣资金；maintenance 将完成已占用付款，避免重复扣款。 */ throw e;
    }
    return { paid: true, balance: walletSummary(await getDoc('users', openid)).balance };
  }
  let wxExpireAt = 0;
  await txn(async (tx) => {
    const current = await read(tx, 'payments', paymentNo);
    if (!current || current.status !== 'unpaid' || current.expireAt <= now()) bad('付款单已关闭或超时');
    if (current.method && current.method !== 'wechat') bad('请继续使用已选择的付款方式');
    // 首次拉起时固定微信失效时间，之后重新拉起复用同一参数（同一商户单号参数需一致）
    wxExpireAt = current.wxExpireAt || Math.max(current.expireAt || 0, now() + 5.5 * 60e3);
    await tx
      .collection('payments')
      .doc(paymentNo)
      .update({ data: { method: 'wechat', initiatedAt: now(), wxExpireAt } });
  });
  p = { ...p, method: 'wechat', wxExpireAt };
  if (pay.isMock()) {
    await markPaymentPaid(paymentNo, 'MOCK');
    return { mock: true, paid: true };
  }
  return { payment: await pay.unifiedPayment(p, openid, ctx) };
}
async function payOrder(openid, { id, method = 'wechat' }, ctx) {
  const o = await getDoc('orders', id);
  if (!o || o.openid !== openid) bad('订单不存在');
  if (o.status !== 'unpaid') bad('订单已支付或已关闭');
  if (o.expireAt <= now() + 10000) {
    // 临近超时：顾客可能刚在微信付完款，先查单/关单再取消，避免已付款订单被取消后又“复活”造成超卖。
    if ((await require('./orders').expireOrder(o)) === 'paid') return { paid: true };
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
async function allRows(query) {
  const rows = new Map();
  for (let skip = 0; ; skip += 100) {
    const r = await query.skip(skip).limit(100).get();
    r.data.forEach((row) => rows.set(row._id, row));
    if (r.data.length < 100) return [...rows.values()];
  }
}
async function wallet(openid) {
  const [u, s, rows, topups] = await Promise.all([
    getDoc('users', openid),
    getSettings(),
    C('ledger').where({ openid }).orderBy('createdAt', 'desc').limit(50).get(),
    C('topups').where({ openid }).orderBy('createdAt', 'desc').limit(30).get(),
  ]);
  const summary = walletSummary(u || {});
  const { balance, frozenBalance, availableBalance } = summary;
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
    // 不向顾客暴露操作店员的微信标识
    ledger: rows.data.map(({ openid: _, operator, createdBy, ...r }) => r),
    topups: topups.data.map(({ openid: _, ...t }) => t),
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
      return { ...old, id };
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
    return { _id: id, id, ...t };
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
  const { openid: _, ...out } = await getDoc('topups', id);
  return out;
}
async function reserveRefund(tx, spec) {
  const old = await read(tx, 'refunds', spec.id);
  if (old) {
    if (old.signature !== spec.signature) bad('同一次退款请求内容不一致');
    return old;
  }
  const payments = [];
  for (const id of spec.paymentIds) {
    const p = await read(tx, 'payments', id);
    if (p && p.status === 'paid') payments.push(p);
  }
  payments.sort((a, b) => (b.paidAt || 0) - (a.paidAt || 0) || b._id.localeCompare(a._id));
  let left = spec.amount;
  const allocations = [];
  for (const p of payments) {
    const n = Math.min(left, p.amount - (p.refundedAmount || 0) - (p.reservedRefundAmount || 0));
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
    if (o.pendingChangeId || o.pendingRefundId || o.financialLock) bad('订单有进行中的改单或退款，请先完成');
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
async function completeAllocation(refundId, index) {
  await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    const a = r && r.allocations[index];
    if (!r || !a || a.status === 'success') return;
    const p = await read(tx, 'payments', a.paymentId);
    if (!p) bad('退款付款记录需要核对');
    let walletReturned = p.walletReturned || {};
    if (a.method === 'balance') walletReturned = await restoreWallet(tx, p, a.amount);
    const allocations = r.allocations.map((x, i) => (i === index ? { ...x, status: 'success', finishedAt: now() } : x));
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
    await ledger(tx, 'refund-' + refundId + '-' + index, {
      type: 'refund',
      openid: r.openid,
      orderId: r.orderId || '',
      topupId: r.topupId || '',
      paymentId: p._id,
      refundId,
      paymentMethod: a.method,
      amount: a.amount,
      cashDelta: a.method === 'wechat' && p.transactionId !== 'MOCK' ? -a.amount : 0,
      walletDelta: a.method === 'balance' ? a.amount : 0,
      mock: !!p.mock || p.transactionId === 'MOCK',
      note: r.reason || (r.purpose === 'topup' ? '充值本金退款' : '订单退款'),
    });
  });
}
async function inventoryReturnAvailable(tx, o, items) {
  if (require('./orders').orderShape(o).source === 'group') {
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
/** 资金锁期间物流回调只记了 logisticsStatus；解锁时按运单进度补写订单状态，避免订单永远停在已付款 */
function logisticsCatchUp(o) {
  if (o.status !== 'paid' || !o.shipmentId) return {};
  if (o.logisticsStatus === 'completed')
    return { status: 'completed', finishedAt: o.finishedAt || now(), shippedAt: o.shippedAt || now() };
  if (o.logisticsStatus === 'in_transit') return { status: 'shipped', shippedAt: o.shippedAt || now() };
  return {};
}
/** 按每日数量补过货的规格：补货前下的单退款不再返库（当天库存已重置为出炉数），避免超出当天出炉量 */
async function sameDayItems(tx, o, items) {
  if (require('./orders').orderShape(o).source === 'group') return items;
  const placedAt = o.createdAt || o.paidAt || 0;
  const out = [];
  for (const l of items) {
    const p = await read(tx, 'products', l.productId);
    const sku = p && (p.skus || []).find((x) => x.id === l.skuId);
    if (sku && sku.dailyStock != null && sku.restockedAt && sku.restockedAt > placedAt) continue;
    out.push(l);
  }
  return out;
}
async function finishRefund(refundId) {
  const s = await getSettings();
  await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    if (!r || r.status === 'success' || !r.allocations.every((a) => a.status === 'success')) return;
    if (r.purpose === 'late') {
      for (const a of r.allocations)
        await tx
          .collection('payments')
          .doc(a.paymentId)
          .update({ data: { automaticRefundRequired: false } });
    } else if (r.purpose === 'topup') {
      const topup = await read(tx, 'topups', r.topupId);
      const u = await userIn(tx, r.openid);
      u.balance -= r.amount;
      u.frozenBalance = Math.max(0, u.frozenBalance - r.amount);
      u.walletFrozenLots = (u.walletFrozenLots || []).filter((l) => l.topupId !== r.topupId);
      await saveUser(tx, u);
      await tx
        .collection('topups')
        .doc(r.topupId)
        .update({
          data: {
            refundedAmount: (topup.refundedAmount || 0) + r.amount,
            pendingRefundAmount: 0,
            status: (topup.refundedAmount || 0) + r.amount === topup.amount ? 'refunded' : 'paid',
          },
        });
      await ledger(tx, 'topup-wallet-refund-' + refundId, {
        type: 'balance_refund',
        openid: r.openid,
        topupId: r.topupId,
        refundId,
        mock: !!r.mock,
        amount: r.amount,
        walletDelta: -r.amount,
        note: '扣回已原路退还的充值本金',
      });
    } else if (r.orderId && r.purpose !== 'late') {
      const o = await read(tx, 'orders', r.orderId);
      if (!o) bad('退款原订单需要核对');
      const data = { refundAmount: (o.refundAmount || 0) + r.amount };
      if (r.purpose === 'order') {
        const items = o.items.map((l) => {
          const selected = r.items.find((x) => x.lineId === (l.lineId || l.productId + ':' + l.skuId));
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
        data.pendingRefundId = '';
        data.financialLock = !!o.shippingRefundBatchId;
        data.version = (o.version || 0) + 1;
        if (
          items.every((l) => l.qty === (l.refundedQty || 0)) ||
          (r.unallocated && data.refundAmount >= (o.paidAmount || o.total))
        ) {
          data.status = 'refunded';
          data.finishedAt = now();
          // 团购整单退款：参团人数同步减一（幂等标记，防止重复减）
          if (require('./orders').orderShape(o).source === 'group' && !o.joinReleased) {
            const g = await read(tx, 'groups', o.groupId);
            if (g)
              await tx
                .collection('groups')
                .doc(g._id)
                .update({ data: { joined: Math.max(0, (g.joined || 0) - 1) } });
            data.joinReleased = true;
          }
        }
        if (r.items.length && !r.requiresReturn && !o.stockReturned && !o.paidAfterCancel) {
          if (await inventoryReturnAvailable(tx, o, r.items)) {
            const back = await sameDayItems(tx, o, r.items);
            if (back.length) await require('./orders').adjustStock(tx, o, back, 'return');
            await tx
              .collection('refunds')
              .doc(refundId)
              .update({ data: { stockReturned: true, items: r.items.map((l) => ({ ...l, returnedQty: l.qty })) } });
          } else {
            // 历史库存被删除不能让已到账退款停在处理中；钱和数量先落账，返库单独核对。
            await tx
              .collection('refunds')
              .doc(refundId)
              .update({ data: { requiresReturn: true, stockReturnError: '原库存记录缺失，退款已成功，请核对返库存' } });
          }
        }
        if (r.goodsAmount) {
          await changeConsumption(tx, o.openid, -r.goodsAmount, s.memberLevels, !!r.mock);
          await ledger(tx, 'sales-refund-' + refundId, {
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
      if (!data.financialLock && !data.status) Object.assign(data, logisticsCatchUp(o));
      await tx.collection('orders').doc(o._id).update({ data });
    }
    await tx
      .collection('refunds')
      .doc(refundId)
      .update({ data: { status: 'success', finishedAt: now(), processingUntil: 0, error: '' } });
  });
  const r = await getDoc('refunds', refundId);
  if (r && r.status === 'success' && r.purpose === 'change') await require('./changes').commitChange(r.changeId);
}
/** 退款未确认：指数退避复查（最长1小时）；连续失败8次在后台首页提示核对，仍保留自动复查 */
async function backoffRefund(refundId, msg) {
  const r = await getDoc('refunds', refundId);
  const fails = ((r && r.failCount) || 0) + 1;
  await C('refunds')
    .doc(refundId)
    .update({
      data: {
        error: msg,
        status: 'processing',
        failCount: fails,
        nextCheckAt: now() + Math.min(60, 2 ** Math.min(fails, 6)) * 60e3,
      },
    });
}
async function markManualAllocation(refundId, i) {
  await txn(async (tx) => {
    const current = await read(tx, 'refunds', refundId);
    if (!current || current.allocations[i].status === 'success') return;
    await tx
      .collection('refunds')
      .doc(refundId)
      .update({
        data: {
          needsManual: true,
          status: 'processing',
          nextCheckAt: now() + 6 * 3600e3,
          error: '微信退款异常（原支付卡可能已失效），请在微信支付商户平台处理后，由店主在订单页确认结案',
          allocations: current.allocations.map((x, j) => (j === i ? { ...x, status: 'manual' } : x)),
        },
      });
  });
}
async function processRefund(refundId) {
  const token = newId('lease');
  const claimed = await txn(async (tx) => {
    const r = await read(tx, 'refunds', refundId);
    if (!r || r.status === 'success' || r.processingUntil > now()) return false;
    await tx
      .collection('refunds')
      .doc(refundId)
      .update({ data: { processingUntil: now() + 60000, processingToken: token } });
    return true;
  });
  if (!claimed) return;
  try {
    let r = await getDoc('refunds', refundId);
    for (let i = 0; i < r.allocations.length; i++) {
      let a = r.allocations[i];
      if (a.status === 'success') continue;
      const p = await getDoc('payments', a.paymentId);
      if (a.method === 'balance' || p.transactionId === 'MOCK') {
        await completeAllocation(refundId, i);
        r = await getDoc('refunds', refundId);
        continue;
      }
      try {
        let q = a.submittedAt ? await pay.queryRefund(a.refundNo) : { status: 'NOT_FOUND' };
        // 微信退款异常（CHANGE，如原卡已注销）：同号重发不会成功，转人工，在商户平台处理后低频复查或由店主确认结案。
        if (q.status === 'CHANGE' || a.status === 'manual') {
          if (q.status === 'SUCCESS') {
            await completeAllocation(refundId, i);
            r = await getDoc('refunds', refundId);
            continue;
          }
          await markManualAllocation(refundId, i);
          r = await getDoc('refunds', refundId);
          continue;
        }
        if (q.status === 'REFUNDCLOSE' || q.status === 'CLOSED') {
          // 微信已确认原退款关闭，才能换子退款号；不确定/处理中仍沿用原号。
          a = await txn(async (tx) => {
            const current = await read(tx, 'refunds', refundId);
            const part = current.allocations[i];
            if (part.status === 'success' || part.refundNo !== a.refundNo) return part;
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
              previousRefundNos: [...(part.previousRefundNos || []), part.refundNo],
            };
            await tx
              .collection('refunds')
              .doc(refundId)
              .update({ data: { allocations: current.allocations.map((x, j) => (j === i ? next : x)) } });
            return next;
          });
          if (a.status === 'success') continue;
          q = { status: 'NOT_FOUND' };
        }
        if (q.status !== 'SUCCESS' && q.status !== 'PROCESSING') {
          await txn(async (tx) => {
            const current = await read(tx, 'refunds', refundId);
            if (!current || current.allocations[i].status === 'success') return;
            const allocations = current.allocations.map((x, j) =>
              j === i ? { ...x, submittedAt: x.submittedAt || now() } : x,
            );
            await tx.collection('refunds').doc(refundId).update({ data: { allocations } });
          });
          // 查询未确定受理时，用同一退款号补发；微信按退款号幂等。
          try {
            await pay.refund({
              orderNo: p.paymentNo,
              refundNo: a.refundNo,
              total: p.amount,
              amount: a.amount,
              reason: r.reason,
            });
          } catch (e) {}
          q = await pay.queryRefund(a.refundNo);
        }
        if (q.status === 'SUCCESS') await completeAllocation(refundId, i);
        else if (q.status === 'CHANGE') await markManualAllocation(refundId, i);
        else if (q.status === 'PROCESSING')
          await C('refunds')
            .doc(refundId)
            .update({ data: { error: '微信退款处理中', status: 'processing', nextCheckAt: now() + 2 * 60e3 } });
        else await backoffRefund(refundId, '微信退款待核对');
      } catch (e) {
        await backoffRefund(refundId, '退款待核对，请稍后查询');
      }
      r = await getDoc('refunds', refundId);
    }
    await finishRefund(refundId);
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
/** 资金异常明细（店主）：超时单查单失败、微信退款异常、付款回调核对失败 */
async function financeAlerts(operator) {
  await requireOwner(operator);
  const [orders, refunds, alerts] = await Promise.all([
    C('orders').where({ status: 'unpaid', needsReview: true }).limit(20).get(),
    C('refunds')
      .where(
        _.or([
          { status: 'processing', needsManual: true },
          { status: 'processing', failCount: _.gte(8) },
        ]),
      )
      .limit(20)
      .get(),
    C('payment_alerts').where({ resolved: false }).limit(20).get(),
  ]);
  return {
    items: [
      ...orders.data.map((o) => ({
        kind: 'order',
        id: o._id,
        text: '超时单' + o._id + '查单失败：' + (o.expireError || ''),
      })),
      ...refunds.data.map((r) => ({
        kind: 'refund',
        id: r._id,
        orderId: r.orderId,
        text: '订单' + (r.orderId || '') + '退款异常：' + (r.error || ''),
      })),
      ...alerts.data.map((a) => ({ kind: 'payment', id: a._id, text: '付款' + a.paymentNo + '核对失败：' + a.msg })),
    ],
  };
}
/** 店主在商户平台核对后，将付款回调告警标记为已处理 */
async function resolvePaymentAlerts(operator, { note }) {
  await requireOwner(operator);
  const memo = str(note, 200) || '店主已核对';
  const list = await C('payment_alerts').where({ resolved: false }).limit(100).get();
  for (const a of list.data)
    await C('payment_alerts')
      .doc(a._id)
      .update({ data: { resolved: true, resolvedAt: now(), resolvedBy: operator, note: memo } });
  return { resolved: list.data.length };
}
/** 店主确认：微信退款异常已在商户平台线下处理完毕（如转账退回），本系统按已退款结案。 */
async function confirmManualRefund(operator, { id, note }) {
  await requireOwner(operator);
  const memo = str(note, 200);
  if (!memo) bad('请填写线下处理说明，如商户平台处理单号');
  const r0 = await getDoc('refunds', id);
  if (!r0 || r0.status === 'success') bad('退款不存在或已完成');
  const indexes = r0.allocations.map((a, i) => (a.status === 'manual' ? i : -1)).filter((i) => i >= 0);
  if (!indexes.length) bad('这笔退款没有待人工处理的部分');
  for (const i of indexes) {
    await txn(async (tx) => {
      const r = await read(tx, 'refunds', id);
      const a = r && r.allocations[i];
      if (!a || a.status !== 'manual') return;
      await tx
        .collection('refunds')
        .doc(id)
        .update({
          data: {
            allocations: r.allocations.map((x, j) =>
              j === i ? { ...x, manualConfirmedBy: operator, manualConfirmedAt: now(), manualNote: memo } : x,
            ),
          },
        });
    });
    await completeAllocation(id, i);
  }
  await C('refunds')
    .doc(id)
    .update({ data: { needsManual: false, nextCheckAt: 0, error: '' } });
  await finishRefund(id);
  const out = await getDoc('refunds', id);
  return { status: out.status };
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
      paymentIds: [p._id],
    }),
  );
  await processRefund(r._id);
}
async function financeLedger(operator, { from, to, openid } = {}) {
  await requireOwner(operator);
  if ((from && !Number.isFinite(Number(from))) || (to && !Number.isFinite(Number(to)))) bad('日期范围无效');
  const filters = [];
  if (openid) filters.push({ openid });
  if (from) filters.push({ createdAt: _.gte(Number(from)) });
  if (to) filters.push({ createdAt: _.lt(Number(to)) });
  let query = C('ledger');
  if (filters.length)
    query = query.where(_.and ? _.and(filters) : Object.assign({}, ...filters.slice(0, from && to ? -1 : undefined)));
  const [all, topups, users] = await Promise.all([
    allRows(query.orderBy('createdAt', 'desc')),
    allRows(
      openid ? C('topups').where({ openid }).orderBy('createdAt', 'desc') : C('topups').orderBy('createdAt', 'desc'),
    ),
    allRows(C('users')),
  ]);
  const rows = all.filter(
    (r) =>
      (!from || r.createdAt >= Number(from)) && (!to || r.createdAt < Number(to)) && (!openid || r.openid === openid),
  );
  return {
    ledger: rows,
    topups,
    users: users.map((u) => ({
      _id: u._id,
      nickname: u.nickname || '',
      ...walletSummary(u),
      netConsumption: u[pay.isMock() ? 'mockNetConsumption' : 'netConsumption'] || 0,
      level: u[pay.isMock() ? 'mockMemberLevel' : 'memberLevel'] || { id: 'base', name: '普通会员', threshold: 0 },
    })),
  };
}
async function memberAccounts(operator, { openid } = {}) {
  await requireOwner(operator);
  const [topups, users] = await Promise.all([
    allRows(
      openid ? C('topups').where({ openid }).orderBy('createdAt', 'desc') : C('topups').orderBy('createdAt', 'desc'),
    ),
    allRows(C('users')),
  ]);
  return {
    topups,
    users: users.map((u) => ({
      _id: u._id,
      nickname: u.nickname || '',
      ...walletSummary(u),
      netConsumption: u[pay.isMock() ? 'mockNetConsumption' : 'netConsumption'] || 0,
      level: u[pay.isMock() ? 'mockMemberLevel' : 'memberLevel'] || { id: 'base', name: '普通会员', threshold: 0 },
    })),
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
    if (delta < 0) await consumeWallet(tx, u, -delta);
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
/**
 * 余额对账（增量、可续跑）：按用户分页逐个核对「账户余额 = 该用户流水合计」，进度存 counters/wallet-reconcile，
 * 受时间预算限制，跑不完下一轮接着跑；没有钱包变动的用户直接跳过。核对期间余额有变动的用户列为待复核。
 */
async function walletReconcile(operator, hasTime) {
  if (operator) await requireOwner(operator);
  hasTime = hasTime || require('./common').budget(40e3);
  const today = cnDate();
  let c = await getDoc('counters', 'wallet-reconcile');
  const fresh = !c || c.day !== today || c.done === undefined || (operator && c.done);
  if (fresh) c = { day: today, skip: 0, checked: 0, differences: [], pending: [], done: false };
  const save = () =>
    C('counters')
      .doc('wallet-reconcile')
      .set({
        data: {
          at: now(),
          day: c.day,
          skip: c.skip,
          checked: c.checked,
          differences: c.differences.slice(0, 200),
          pending: c.pending.slice(0, 500),
          done: c.done,
        },
      });
  const checkOne = async (u) => {
    if (!u || (!u.walletVersion && !u.balance)) return 'ok';
    const rows = await allRows(C('ledger').where({ openid: u._id }).orderBy('createdAt', 'asc'));
    const sum = rows.reduce((n, r) => n + (r.walletDelta || r.balanceDelta || 0), 0);
    const last = await getDoc('users', u._id);
    if (!last || (last.walletVersion || 0) !== (u.walletVersion || 0) || last.balance !== u.balance) return 'pending';
    return (u.balance || 0) === sum ? 'ok' : { openid: u._id, balance: u.balance || 0, ledgerBalance: sum };
  };
  if (c.done) {
    // 已完成今天的全量核对：只复核待复核用户
    const still = [];
    for (const id of c.pending) {
      if (!hasTime()) {
        still.push(id);
        continue;
      }
      const r = await checkOne(await getDoc('users', id));
      if (r === 'pending') still.push(id);
      else if (r !== 'ok') c.differences.push(r);
    }
    c.pending = still;
    await save();
    return { checked: c.checked, pending: c.pending, differences: c.differences, done: true };
  }
  while (hasTime()) {
    const page = (await C('users').orderBy('_id', 'asc').skip(c.skip).limit(100).get()).data;
    for (const u of page) {
      const r = await checkOne(u);
      if (r === 'pending') c.pending.push(u._id);
      else {
        c.checked++;
        if (r !== 'ok') c.differences.push(r);
      }
    }
    c.skip += page.length;
    if (page.length < 100) {
      c.done = true;
      break;
    }
    await save();
  }
  await save();
  return { checked: c.checked, pending: c.pending, differences: c.differences, done: c.done };
}
async function orderFinance(o) {
  const [payments, refunds] = await Promise.all([
    C('payments').where({ orderId: o._id }).get(),
    C('refunds').where({ orderId: o._id }).get(),
  ]);
  const c = o.pendingChangeId ? await getDoc('order_changes', o.pendingChangeId) : null;
  return {
    paymentRecords: payments.data.map(publicPayment),
    refunds: refunds.data.map(({ openid, signature, processingToken, allocations, paymentIds, operator, ...r }) => r),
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
    require('./orders').orderShape(o).fulfillment,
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
async function refundMergedShipping(operator, { orderIds, expectedShippingAmount, requestId }) {
  await requireAdmin(operator);
  expectedShippingAmount = money(expectedShippingAmount, true);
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
    const list = [];
    for (const orderId of orderIds) {
      const o = await read(tx, 'orders', orderId);
      const shape = o && require('./orders').orderShape(o);
      if (
        !o ||
        shape.source !== 'group' ||
        !['courier', 'express'].includes(shape.fulfillment) ||
        !['paid', 'shipped', 'completed', 'refunded'].includes(o.status)
      )
        bad('只能处理已付款的同团配送订单');
      if (o.financialLock || o.pendingRefundId || o.pendingChangeId || o.shippingRefundBatchId)
        bad('订单有进行中的改单或退款');
      if (!o.address || !o.address.name || !o.address.phone || !o.address.detail) bad('合并订单地址不完整');
      if (
        list.length &&
        (shippingAddressKey(o) !== shippingAddressKey(list[0]) || (o.shipmentId || '') !== (list[0].shipmentId || ''))
      )
        bad('合并退邮费要求同用户、同团、同地址、同方式，且属于同一包裹或均未打包');
      await ensureLegacyPayment(tx, o);
      list.push(o);
    }
    const totalShippingAmount = list.reduce(
      (sum, o) => sum + Math.max(0, o.shippingFee - (o.shippingRefundedAmount || 0)),
      0,
    );
    if (expectedShippingAmount > totalShippingAmount) bad('应收邮费不能高于当前已收邮费');
    const refundAmount = totalShippingAmount - expectedShippingAmount;
    let left = refundAmount;
    const results = [];
    list.sort((a, b) => b.createdAt - a.createdAt || b._id.localeCompare(a._id));
    for (const o of list) {
      const amount = Math.min(left, Math.max(0, o.shippingFee - (o.shippingRefundedAmount || 0)));
      left -= amount;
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
    const pending = b.results.filter((r) => r.refundId && r.status !== 'success').slice(0, 5);
    for (const row of pending) await processRefund(row.refundId).catch(() => {});
    await txn(async (tx) => {
      const current = await read(tx, 'shipping_refund_batches', id);
      if (!current || current.status === 'success') return;
      const results = [];
      for (const row of current.results) {
        const r = row.refundId ? await read(tx, 'refunds', row.refundId) : null;
        results.push({ ...row, status: r ? r.status : 'success', error: (r && r.error) || '' });
      }
      const done = results.every((r) => r.status === 'success');
      if (done)
        for (const orderId of current.orderIds) {
          const o = await read(tx, 'orders', orderId);
          if (!o || o.shippingRefundBatchId !== id) bad('合并邮费状态需要核对');
          await tx
            .collection('orders')
            .doc(orderId)
            .update({
              data: { shippingRefundBatchId: '', financialLock: false, pendingRefundId: '', ...logisticsCatchUp(o) },
            });
        }
      await tx
        .collection('shipping_refund_batches')
        .doc(id)
        .update({ data: { results, status: done ? 'success' : 'processing', updatedAt: now() } });
    });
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
async function maintenance(hasTime = () => true) {
  const t = now();
  // 按创建先后处理；失败或转人工的退款按 nextCheckAt 退避复查，不占满每轮批次。
  const pending = await C('refunds')
    .where(
      _.or([
        { status: 'processing', nextCheckAt: _.exists(false) },
        { status: 'processing', nextCheckAt: _.lt(t) },
      ]),
    )
    .orderBy('createdAt', 'asc')
    .limit(20)
    .get();
  for (const r of pending.data) {
    if (!hasTime()) break;
    await processRefund(r._id).catch(() => {});
  }
  // 余额已扣但生效事务中断时，完成原付款，不再扣第二次。
  if (hasTime()) {
    const held = await C('payments').where({ status: 'balance_reserved' }).limit(20).get();
    for (const p of held.data) {
      if (!hasTime()) break;
      if (p.walletAllocations) await markPaymentPaid(p._id, 'BALANCE').catch(() => {});
    }
  }
  if (hasTime()) {
    const late = await C('payments').where({ automaticRefundRequired: true }).limit(20).get();
    for (const p of late.data) {
      if (!hasTime()) break;
      await refundLatePayment(p).catch(() => {});
    }
  }
  if (hasTime()) {
    const shipping = await C('shipping_refund_batches').where({ status: 'processing' }).limit(10).get();
    for (const b of shipping.data) {
      if (!hasTime()) break;
      await processShippingRefundBatch(b._id).catch(() => {});
    }
  }
  // 余额对账按用户分页增量续跑：每天一轮，未跑完的下一轮接着跑；有待复核用户时至多每30分钟复核一次。
  const c = await getDoc('counters', 'wallet-reconcile');
  const due = !c || c.day !== cnDate() || !c.done || (c.pending && c.pending.length && c.at < now() - 30 * 60e3);
  if (due && hasTime()) await walletReconcile(null, hasTime);
  return { refundsChecked: pending.data.length };
}
module.exports = {
  newId,
  read,
  money,
  operationId,
  requireAdmin,
  requireOwner,
  ledger,
  userIn,
  saveUser,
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
  confirmManualRefund,
  sameDayItems,
  financeAlerts,
  resolvePaymentAlerts,
  refundTopup,
  financeLedger,
  memberAccounts,
  adjustBalance,
  walletReconcile,
  orderFinance,
  maintenance,
  hasStarted,
  publicPayment,
  refundMergedShipping,
  shippingRefundBatch,
  processShippingRefundBatch,
};
