const crypto = require('crypto');
// 单改作为独立申请：原订单、暂占库存、补退款全部完成后再生效。
const { C, _, bad, now, txn, getDoc, getSettings, str, logError, logFail } = require('./common');
const finance = require('./finance');
const { requireAdmin, isOwner } = require('./auth');
const orders = require('./orders');
const model = require('./order-model');
const pay = require('./pay');
const notify = require('./notify');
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
    commitError: c.commitError || '',
    notifyStatus: c.notifyStatus || '',
    notifyError: c.notifyError || '',
  };
}
function assertEditable(o) {
  if (!o || o.status !== 'paid' || o.paidAfterCancel || o.stockReturned) bad('此单不可修改，请走售后退款');
  if (model.hasFinancialLock(o)) bad('订单有进行中的改单或退款');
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
/**
 * P2-2：改单后的行按批次记录占用时间（行 reservations）。保留原行未退的批次；减量先去掉最早的几份；
 * 加量时新增的份数单独记为改单时间这一批，整行退款时补货前的旧批次不会被返还到今天。团购行不涉及每日补货，不记。
 */
function withBatches(o, next, previous) {
  if (next.inventorySource === 'group') return next;
  const kept = previous ? model.liveBatches(o, previous) : [];
  const keptQty = kept.reduce((n, b) => n + b.qty, 0);
  const reservations =
    next.qty <= keptQty
      ? model.takeBatches(kept, keptQty - next.qty, next.qty)
      : [...kept, { qty: next.qty - keptQty, at: next.reservedAt || now() }];
  return { ...next, reservations };
}
function batchOf(line, batches, qty) {
  const { reservations, ...rest } = line;
  return { ...rest, qty, ...(batches ? { batches } : {}) };
}
const lineKey = (l) => l.productId + '|' + l.skuId;
const remainingQty = (l) => l.qty - (l.refundedQty || 0);
/** 改单后的商品与原订单剩余商品完全一样（只改备注/地址）。 */
function goodsUnchanged(o, lines) {
  const remaining = new Map(o.items.filter((l) => remainingQty(l) > 0).map((l) => [lineKey(l), remainingQty(l)]));
  return lines.length === remaining.size && lines.every((l) => remaining.get(lineKey(l)) === l.qty);
}
/**
 * O5-P2-2（备注/地址部分）：商品没变时沿用原行已分摊的优惠（剩余净额 = 原行净额 − 已退金额），
 * 运费按原下单商品额判断包邮/免配送门槛；只改备注时运费不动，改地址时按新地址重算配送档位。
 * 这样部分退款后单纯改备注/地址不会因剩余商品不够满减或免配送门槛而向顾客要补款（与退款按行保留分摊优惠的口径一致）。
 */
function keepOriginalPricing(o, nextBill, selection, nextAddress, sameAddress) {
  const original = new Map(o.items.map((l) => [lineKey(l), l]));
  nextBill.items = nextBill.items.map((l) => {
    const prev = original.get(lineKey(l));
    const lineNet = prev.netAmount === undefined ? prev.price * prev.qty - (prev.discountAmount || 0) : prev.netAmount;
    const goods = l.price * l.qty,
      net = Math.min(goods, Math.max(0, lineNet - (prev.refundedAmount || 0)));
    return { ...l, goodsAmount: goods, discountAmount: goods - net, netAmount: net };
  });
  nextBill.goodsAmount = nextBill.items.reduce((s, l) => s + l.goodsAmount, 0);
  nextBill.discountAmount = nextBill.items.reduce((s, l) => s + l.discountAmount, 0);
  if (nextBill.discountAmount > 0 && !nextBill.promotion && o.promotion)
    Object.assign(nextBill, { promotion: o.promotion, discountLabel: o.discountLabel || '' });
  if (['courier', 'express'].includes(selection.fulfillment)) {
    if (sameAddress) nextBill.shippingFee = o.shippingFee || 0;
    else {
      const basis = orders.bill(o.items, o.pricingPolicy, selection, nextAddress);
      nextBill.shippingFee = basis.shippingFee;
      nextBill.delivery = basis.delivery || nextBill.delivery;
    }
  }
  nextBill.total = nextBill.goodsAmount - nextBill.discountAmount + nextBill.shippingFee;
}
/** 评审4 P3-7：收件人姓名、电话与完整地址（与合包分组同一口径） */
const addressKey = (a) => {
  const x = a || {};
  return [x.name, x.phone, x.province, x.city, x.district, x.detail]
    .map((v) => String(v || '').replace(/\s+/g, ''))
    .join('|');
};
const yuan = (cents) => (cents / 100).toFixed(2).replace(/\.00$/, '');
/**
 * O5-P2-2 满减口径 A（评审4 P3-6 定为正式口径：顾客已付款、店里主动改单，不应因先前退款让剩余件掉档而向顾客追补；
 * 口径B“按剩余商品重算并追补”会让同一单越退越贵，且需店员解释，故不采用。店主如要改，回退本函数即可）：订单退过商品后再改商品时，
 * 仍保留的那几件沿用原行已分摊的优惠（按件数比例取剩余优惠），新增/加量部分按原活动规则：
 * 整单优惠 = max(按规则重算的满减, 保留件的已分摊优惠)，后者不超过原订单优惠。
 * 这样不会因为退款后剩余商品不够门槛而向顾客追补款；减掉的商品按分摊后的净额退，与退款口径一致。
 * 没退过款的订单不受影响（仍按原活动规则重算，CLAUDE.md 约定）。返回给店员的提示，没调整时返回空串。
 */
function retainRefundedDiscount(o, nextBill) {
  if (!o.items.some((l) => (l.refundedQty || 0) > 0)) return '';
  const original = new Map(o.items.map((l) => [lineKey(l), l]));
  const kept = nextBill.items.map((l) => {
    const prev = original.get(lineKey(l)),
      left = prev ? remainingQty(prev) : 0;
    if (!prev || left <= 0) return 0;
    const lineNet = prev.netAmount === undefined ? prev.price * prev.qty - (prev.discountAmount || 0) : prev.netAmount;
    const leftDiscount = Math.max(0, prev.price * left - Math.max(0, lineNet - (prev.refundedAmount || 0)));
    return Math.floor((leftDiscount * Math.min(l.qty, left)) / left);
  });
  const keptDiscount = Math.min(
    kept.reduce((s, n) => s + n, 0),
    o.discountAmount || 0,
  );
  const rule = nextBill.discountAmount;
  if (keptDiscount <= rule) return '';
  nextBill.items = nextBill.items.map((l, i) => {
    const goods = l.price * l.qty,
      d = Math.min(goods, kept[i]);
    return { ...l, goodsAmount: goods, discountAmount: d, netAmount: goods - d };
  });
  nextBill.discountAmount = nextBill.items.reduce((s, l) => s + l.discountAmount, 0);
  if (!nextBill.promotion && o.promotion)
    Object.assign(nextBill, { promotion: o.promotion, discountLabel: o.discountLabel || '' });
  nextBill.total = nextBill.goodsAmount - nextBill.discountAmount + nextBill.shippingFee;
  return `本单退过商品：保留商品沿用原满减分摊优惠 ¥${yuan(nextBill.discountAmount)}（按剩余商品重算为 ¥${yuan(rule)}），不向顾客追补`;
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
    if (previous && l.qty <= previous.qty - (previous.refundedQty || 0)) {
      lines.push(withBatches(o, { ...previous, qty: l.qty, refundedQty: 0, refundedAmount: 0 }, previous));
    } else {
      const fresh = await orders.snapshotLines(tx, selection, [l], group, { checkStock: false, originalPrices });
      lines.push(...fresh.map((n) => withBatches(o, n, previous)));
    }
  }
  const nextVersion = (o.version || 0) + 1;
  lines.forEach((l) => {
    l.lineId = l.productId + ':' + l.skuId + ':v' + nextVersion;
  });
  let nextAddress = o.address;
  if (['courier', 'express'].includes(selection.fulfillment))
    nextAddress = orders.cleanAddress(params.address === undefined ? o.address : params.address, selection.fulfillment);
  const nextBill = orders.bill(lines, o.pricingPolicy, selection, nextAddress);
  if (!lines.length) {
    nextBill.shippingFee = 0;
    nextBill.total = 0;
  } else if (goodsUnchanged(o, lines))
    keepOriginalPricing(o, nextBill, selection, nextAddress, params.address === undefined);
  const promotionNote = lines.length ? retainRefundedDiscount(o, nextBill) : '';
  const before = new Map(
    o.items.map((l) => [l.productId + '|' + l.skuId, { ...l, qty: l.qty - (l.refundedQty || 0) }]),
  );
  const after = new Map(lines.map((l) => [l.productId + '|' + l.skuId, l]));
  const reservedItems = [],
    returnedItems = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(key),
      next = after.get(key);
    const delta = (next ? next.qty : 0) - (old ? old.qty : 0);
    // P2-2：暂占/返还各自带上恰好是哪几份（batches），撤销改单或改单生效返库时按批次判断是否属于补货前的旧批次。
    if (delta > 0) reservedItems.push(batchOf(next, next.reservations ? next.reservations.slice(-1) : null, delta));
    const gone =
      delta < 0 && old.inventorySource !== 'group'
        ? model.takeBatches(model.liveBatches(o, original.get(key)), 0, -delta)
        : null;
    if (delta < 0) returnedItems.push(batchOf(old, gone, -delta));
  }
  const paid = o.paidAmount || o.total;
  // 已退过的运费继续免收：只抵新运费以内的部分，改单后仍记为已退运费，不重复向顾客收取。
  // 评审4 P3-7：其中“合并发货退多收邮费”的部分是因为与同地址订单拼包才退的；改了收件信息后这单不再与原包裹合并，
  // 这部分不再抵新运费（按新地址正常收），并提示店员。地址未改时照旧免收。
  const merged = Math.min(o.mergedShippingRefunded || 0, o.shippingRefundedAmount || 0);
  const addressChanged =
    ['courier', 'express'].includes(selection.fulfillment) &&
    params.address !== undefined &&
    addressKey(nextAddress) !== addressKey(o.address);
  const waivable = (o.shippingRefundedAmount || 0) - (addressChanged ? merged : 0);
  const shippingWaived = Math.min(waivable, nextBill.shippingFee || 0);
  const mergedWaived = addressChanged ? 0 : Math.min(merged, shippingWaived);
  const shippingNote =
    addressChanged && merged > 0 && nextBill.shippingFee > 0
      ? `本单原与同地址订单合并发货并退过邮费 ¥${yuan(merged)}；改地址后不再合包，按新地址收邮费`
      : '';
  const difference = nextBill.total - shippingWaived - (paid - (o.refundAmount || 0));
  // O14：指纹只取金额、商品、数量与地址备注；占用时间（reservedAt、批次 at）每次预览都是当时时间，不能进指纹，否则加量改单预览后永远对不上。
  const untimed = ({ reservedAt, reservations, ...l }) => ({ ...l, batches: (reservations || []).map((b) => b.qty) });
  const priced = { ...nextBill, items: (nextBill.items || []).map(untimed) };
  const quoteToken = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        version: o.version || 0,
        nextBill: priced,
        shippingWaived,
        nextAddress,
        remark: params.remark === undefined ? o.remark || '' : str(params.remark, 200),
      }),
    )
    .digest('hex');
  return {
    quoteToken,
    promotionNote,
    shippingNote,
    mergedWaived,
    o,
    selection,
    nextBill,
    shippingWaived,
    nextAddress,
    nextRemark: params.remark === undefined ? o.remark || '' : str(params.remark, 200),
    difference,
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
    promotionNote: p.promotionNote,
    shippingNote: p.shippingNote,
  };
}
async function createOrderChange(operator, params) {
  await requireAdmin(operator);
  const ownerOk = await isOwner(operator);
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
      if (old.signature !== signature) bad('同一次改单请求内容不一致', 'CHANGE_REQUEST_MISMATCH');
      return old;
    }
    const p = await previewIn(tx, params);
    const o = p.o;
    // O14：报价凭证必填，提交前必须先预览并按预览结果确认；缺失或与当前重算不一致都不改单。
    if (!params.quoteToken) bad('请先预览改单差价再确认');
    if (params.quoteToken !== p.quoteToken) bad('报价已变化，请重新预览后确认', 'CHANGE_QUOTE_CHANGED');
    // RM3：改单退差价同样计入店员单笔、本单累计与当日累计限额，不能用多次改单拆分绕过。
    const staffCharge =
      p.difference < 0
        ? await finance.chargeStaffRefund(tx, { operator, ownerOk, parts: [{ order: o, amount: -p.difference }] })
        : null;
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
      shippingWaived: p.shippingWaived,
      mergedWaived: p.mergedWaived,
      nextAddress: p.nextAddress,
      nextRemark: p.nextRemark,
      reservedItems: p.reservedItems,
      returnedItems: p.returnedItems,
      difference: p.difference,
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
        staffCharge,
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
  if (c.status === 'awaiting_payment' && !c.notifyStatus) await notifyChangePayment(c);
  // 无差价（或重复请求时已付/已退）直接生效；失败记录并交给维护重试，不把已完成的资金步骤报成失败。
  if (COMMITTABLE.includes(c.status)) await commitOrDefer(c._id);
  return publicChange(await getDoc('order_changes', c._id));
}
/**
 * 评审4 P2-3：补款单建立后给顾客发订阅消息（模板 NOTIFY.changePayment）。结果记在改单上（sent / skipped / failed），
 * 后台改单后据此提示“已通知 / 未能通知顾客”；失败另写 errors（scope=notify）。没配模板或推送失败时，
 * 后台首页“等顾客补款”逐条列出、顾客订单页顶部醒目提示补款。通知失败不影响改单本身。
 */
async function notifyChangePayment(c) {
  try {
    const o = await getDoc('orders', c.orderId);
    const r = await notify.deliver('changePayment', {
      ...(o || {}),
      openid: c.openid,
      orderNo: (o && o.orderNo) || c.orderId,
      items: c.nextBill.items.length ? c.nextBill.items : (o && o.items) || [],
      total: c.nextBill.total,
      changeDifference: c.difference,
      changeExpireAt: c.expireAt,
    });
    const status = r.sent ? 'sent' : r.skipped ? 'skipped' : 'failed';
    const data = {
      notifyStatus: status,
      notifyError: r.error ? String(r.errCode || '') + ' ' + r.error : r.skipped || '',
      notifiedAt: now(),
    };
    await C('order_changes').doc(c._id).update({ data });
    Object.assign(c, data);
    if (status === 'failed')
      await logError(
        'notify',
        c._id,
        { code: r.errCode, message: r.error },
        { action: 'notify:changePayment', orderId: c.orderId },
      );
  } catch (e) {
    await logError('notify', c._id, e, { action: 'notify:changePayment', orderId: c.orderId });
  }
}
/** 后台首页（评审4 P2-3）：等顾客补款、还没超时的改单（最多列 10 笔），注明是否已推送通知。 */
async function awaitingChangePayments() {
  const r = await C('order_changes')
    .where({ status: 'awaiting_payment', expireAt: _.gt(now()) })
    .orderBy('expireAt', 'asc')
    .limit(10)
    .get();
  return r.data.map((c) => ({
    _id: c._id,
    orderId: c.orderId,
    difference: c.difference,
    expireAt: c.expireAt,
    notified: c.notifyStatus === 'sent',
  }));
}
/**
 * 可以生效的改单状态：ready（无差价）、paid（补款已入账）、refunded（退差价已到账）；
 * 旧数据 refunding 且退款已成功的同样可以生效（O4-P1：退款成功后生效失败不再永久锁单）。
 */
const COMMITTABLE = ['ready', 'paid', 'refunded'];
async function commitChange(id) {
  const settings = await getSettings();
  return txn(async (tx) => {
    const c = await finance.read(tx, 'order_changes', id);
    if (!c || c.status === 'applied') return false;
    if (c.status === 'refunding') {
      const r = await finance.read(tx, 'refunds', c.refundId);
      if (!r || r.status !== 'success') return false;
    } else if (!COMMITTABLE.includes(c.status)) return false;
    const o = await finance.read(tx, 'orders', c.orderId);
    if (!o || o.pendingChangeId !== id || (o.version || 0) !== c.oldVersion) bad('改单版本不一致，请保持暂停并核对');
    // O5-P3-1：改单后还有商品（如团购 A→B 换品）订单仍有效，返还原商品不减参团人数；改成空单才算退团。
    await orders.adjustStock(tx, o, c.returnedItems, 'return', { leave: !c.nextBill.items.length });
    const delta = c.nextBill.goodsAmount - c.nextBill.discountAmount - c.oldGoodsNet;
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
      ...(c.mergedWaived !== undefined ? { mergedShippingRefunded: c.mergedWaived } : {}),
    }; // 评审4 P3-7
    if (!c.nextBill.items.length) {
      data.status = 'refunded';
      data.finishedAt = now();
    }
    Object.assign(data, orders.statusAfterUnlock(o, data)); // O13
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
  if (c.status === 'awaiting_payment') {
    const p = await getDoc('payments', c.paymentId);
    if (finance.paymentMayExist(p)) await finance.verifyPayment(c.paymentId);
  }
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
  // 按付款记录自身环境查单关单；微信侧不存在（统一下单失败）视为未付款，可以撤销。
  if (p && (await finance.closeWechatPayment(p)).paid) bad('补款已经成功，不能撤销');
  await txn(async (tx) => {
    const current = await finance.read(tx, 'order_changes', id);
    if (current && current.paymentId !== c.paymentId) bad('付款方式已变化，请重新核对后操作');
    const payment = await finance.read(tx, 'payments', current ? current.paymentId : c.paymentId);
    if (!current || current.status === 'cancelled') return;
    if (current.status !== 'awaiting_payment' || (payment && ['paid', 'balance_reserved'].includes(payment.status)))
      bad('补款已经成功，不能撤销');
    // R2 P3-1：事务外读付款记录后顾客才发起微信支付：拒绝撤销，下一次先查单关单。
    if (p && finance.initiatedSince(!!(p.initiatedAt || p.initiatingAt), payment)) bad('补款处理中，请稍后再试');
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
    const unlock = { pendingChangeId: '', financialLock: false };
    await tx
      .collection('orders')
      .doc(o._id)
      .update({ data: { ...unlock, ...orders.statusAfterUnlock(o, unlock) } }); // O13
  });
  return { ok: true };
}
const CHANGE_RETRY_MS = 5 * 60e3;
const WECHAT_STEP_MS = () => pay.PAY_TIMEOUT_MS || 8e3; // 与 finance 超时取消同一估算
const REFUNDING_CHECK_MS = 10 * 60e3; // 退差价发起 10 分钟后仍是 refunding 才去核对（正常流程几秒内完成）
const CHANGE_RETRY_MAX_MS = 2 * 3600e3;
/** 生效失败的退避：5 分钟起翻倍，最长 2 小时；连续失败次数落库供首页告警。 */
const commitBackoff = (fails) => Math.min(CHANGE_RETRY_MAX_MS, CHANGE_RETRY_MS * 2 ** Math.max(0, fails - 1));
async function deferCommit(c, e) {
  await logError('change-commit', c._id, e);
  const fails = (c.commitFails || 0) + 1;
  await C('order_changes')
    .doc(c._id)
    .update({
      data: {
        nextCheckAt: now() + commitBackoff(fails),
        commitError: String((e && e.message) || '改单生效失败').slice(0, 100),
        commitFails: fails,
        commitFailedAt: now(),
      },
    })
    .catch(logFail('change-commit-defer', c._id));
}
/**
 * O4-P1：钱已经动了（补款入账或退差价成功）之后再让改单生效。生效失败不向上抛（钱已到账，不能让调用方以为没退/没收），
 * 记录 commitError 并按退避交给维护重试；维护和首页告警都按状态扫描，不会漏掉。
 */
async function commitOrDefer(id) {
  try {
    return await commitChange(id);
  } catch (e) {
    const c = await getDoc('order_changes', id).catch(logFail('change-commit-read', id));
    if (c) await deferCommit(c, e);
    else await logError('change-commit', id, e);
    return false;
  }
}
/** 退差价确认成功：改单从 refunding 标为 refunded（事务内、幂等），之后由生效或维护推进；供 finance 退款落账事务调用。 */
async function markRefundedIn(tx, changeId, refundId) {
  const c = await finance.read(tx, 'order_changes', changeId);
  if (!c || c.status !== 'refunding' || c.refundId !== refundId) return false;
  await tx
    .collection('order_changes')
    .doc(changeId)
    .update({ data: { status: 'refunded', refundedAt: now() } });
  return true;
}
/** 旧数据：停在 refunding 的改单，退款已成功就补标 refunded；退款仍在处理返回 false。 */
async function syncRefunded(c) {
  return txn(async (tx) => {
    const r = await finance.read(tx, 'refunds', c.refundId);
    if (!r || r.status !== 'success') return false;
    return markRefundedIn(tx, c._id, c.refundId);
  });
}
async function maintenance({ deadline } = {}) {
  const t = now();
  let cancelled = 0,
    deferred = 0;
  const timeLeft = () => !deadline || now() < deadline;
  // 只取已到期的补款单，按到期先后；撤销失败的推迟5分钟，不让同一批单一直占住名额。
  const list = await C('order_changes')
    .where(
      _.and([
        { status: 'awaiting_payment' },
        { expireAt: _.lte(t) },
        _.or([{ nextCheckAt: _.exists(false) }, { nextCheckAt: _.lte(t) }]),
      ]),
    )
    .orderBy('expireAt', 'asc')
    .limit(20)
    .get();
  for (const c of list.data) {
    if (!timeLeft()) break;
    // O5-P3-4：已发起微信补款的单撤销前要查单+关单（最坏 2×8 秒），剩余时间不够就留给下一轮，不让维护超出 60 秒被杀。
    const payment = c.paymentId ? await getDoc('payments', c.paymentId) : null;
    if (payment && finance.paymentMayExist(payment) && deadline && deadline - now() < 2 * WECHAT_STEP_MS()) break;
    try {
      await cancelOrderChange('system', { id: c._id }, true);
      cancelled++;
    } catch (e) {
      // 已付款或平台暂不可查：保留库存与履约锁，稍后再核对。
      deferred++;
      await logError('change-cancel', c._id, e);
      await C('order_changes')
        .doc(c._id)
        .update({
          data: { nextCheckAt: now() + CHANGE_RETRY_MS, cancelError: String((e && e.message) || '').slice(0, 100) },
        })
        .catch(logFail('change-cancel-defer', c._id));
    }
  }
  // P3-2：待生效的改单按创建先后稳定排序；生效失败（如版本不一致）的按退避推迟，不让同一批单一直占住队头。
  // R2 P2-3：失败落库 commitError/commitFails，首页资金告警按「钱已动超过 30 分钟未生效」提醒店主。
  // O4-P1：除补款已付（paid）外，也扫描无差价（ready）、退差价已到账（refunded），以及旧数据里退款已成功却停在 refunding 的改单。
  let committed = 0;
  const ready = await C('order_changes')
    .where(_.and([{ status: _.in(COMMITTABLE) }, _.or([{ nextCheckAt: _.exists(false) }, { nextCheckAt: _.lte(t) }])]))
    .orderBy('createdAt', 'asc')
    .orderBy('_id', 'asc')
    .limit(20)
    .get();
  for (const c of ready.data) {
    if (!timeLeft()) break;
    try {
      if (await commitChange(c._id)) committed++;
    } catch (e) {
      await deferCommit(c, e);
    }
  }
  const refunding = await C('order_changes')
    .where(
      _.and([
        { status: 'refunding' },
        { createdAt: _.lte(t - REFUNDING_CHECK_MS) },
        _.or([{ nextCheckAt: _.exists(false) }, { nextCheckAt: _.lte(t) }]),
      ]),
    )
    .orderBy('createdAt', 'asc')
    .orderBy('_id', 'asc')
    .limit(20)
    .get();
  for (const c of refunding.data) {
    if (!timeLeft()) break;
    try {
      if (!(await syncRefunded(c))) {
        // 退款还在处理（由资金维护推进）：本单稍后再看，不计失败。
        await C('order_changes')
          .doc(c._id)
          .update({ data: { nextCheckAt: now() + CHANGE_RETRY_MS } })
          .catch(logFail('change-refunding-defer', c._id));
        continue;
      }
      if (await commitChange(c._id)) committed++;
    } catch (e) {
      await deferCommit(c, e);
    }
  }
  return { changesCancelled: cancelled, changesDeferred: deferred, changesCommitted: committed };
}
module.exports = {
  publicChange,
  awaitingChangePayments,
  previewOrderChange,
  createOrderChange,
  commitChange,
  commitOrDefer,
  markRefundedIn,
  payChange,
  confirmChange,
  cancelOrderChange,
  maintenance,
};
