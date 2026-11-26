// 订单来源、点单模式及履约方式独立保存；价格和库存以云端为准。
const crypto = require('crypto');
const common = require('./common');
const { C, _, bad, BizError, now, txn, txGet, isHM, getDoc, getSettings, str, int } = common;
const { groupState, canPickup, canDeliver } = require('./catalog');
const model = require('./order-model');
const {
  PAID_STATES,
  LABELS,
  hasFinancialLock,
  orderShape,
  statusAfterUnlock,
  lineReservedAt,
  isOldBatch,
  withTxRetry,
} = model;
const pricing = require('./pricing');
const pay = require('./pay');
const rules = require('./rules');
const shop = require('../shop.config');
// 资金模块与订单互相调用（付款入账→取消/返库，下单→建付款单）：统一经这一个延迟引用，不在各函数里散落 require。
const finance = () => require('./finance');
const newOrderNo = () =>
  new Date(now() + 8 * 3600e3).toISOString().replace(/\D/g, '').slice(2, 14) + crypto.randomInt(100000, 999999);
/** 事务内用 txGet，事务外（只读报价）用 getDoc；两者都只把“不存在”当 null。 */
const readDoc = (tx, coll, id) => (tx ? txGet(tx, coll, id) : getDoc(coll, id));
// 报价凭证（评审2 P3-2）：base64(issuedAt).HMAC-SHA256(服务端密钥, 规范化明细+总额+顾客openid+issuedAt)，下单时服务端重算比对。
// 密钥为 settings/secret.quoteSecret（顾客读不到，首次使用自动生成）或云函数环境变量 QUOTE_SECRET；签发时间在 HMAC 内，改了即失效。
// 它防的是“报价后价格或商品变化”及换人、改时间重放，不替代下单时的服务端重算（金额仍以重算为准）。
const QUOTE_TTL_MS = 10 * 60e3;
function quoteCanonical(selection, groupId, amounts, issuedAt, openid) {
  return JSON.stringify({
    source: selection.source,
    mode: selection.mode,
    fulfillment: selection.fulfillment,
    groupId: groupId || '',
    items: amounts.items.map((l) => [l.productId, l.skuId, l.qty, l.price, l.discountAmount, l.netAmount]),
    goodsAmount: amounts.goodsAmount,
    discountAmount: amounts.discountAmount,
    shippingFee: amounts.shippingFee,
    total: amounts.total,
    issuedAt,
    openid: openid || '',
  });
}
async function signQuote(selection, groupId, amounts, issuedAt, openid) {
  return (
    Buffer.from(String(issuedAt)).toString('base64') +
    '.' +
    (await common.quoteSign(quoteCanonical(selection, groupId, amounts, issuedAt, openid)))
  );
}
/** 返回不通过的原因：missing / expired / changed；通过返回空串。 */
async function quoteTokenProblem(token, selection, groupId, amounts, openid) {
  const cut = typeof token === 'string' ? token.indexOf('.') : -1;
  const head = cut > 0 ? token.slice(0, cut) : '',
    digest = cut > 0 ? token.slice(cut + 1) : '';
  if (!head || !digest) return 'missing';
  const issuedAt = Number(Buffer.from(head, 'base64').toString('utf8'));
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now() + 60e3 || now() - issuedAt > QUOTE_TTL_MS) return 'expired';
  return (await common.quoteVerify(quoteCanonical(selection, groupId, amounts, issuedAt, openid), digest))
    ? ''
    : 'changed';
}
const QUOTE_MESSAGES = {
  missing: '请先确认结算金额后再提交',
  expired: '报价已过期，请确认最新金额后再提交',
  changed: '价格或商品有变化，请确认最新金额后再提交',
};
function selectionOf(p) {
  // 归一化与订单读取共用 order-model；顾客传入的非法来源/方式在下面拒绝，不做猜测。
  const source = p.source || model.sourceOf(p);
  const fulfillment =
    model.normalizeFulfillment(p.fulfillment || p.type) || (p.mode === 'takeout' ? 'pickup' : 'dinein');
  const mode = p.mode || (fulfillment === 'dinein' ? 'dinein' : 'takeout');
  if (
    !['menu', 'group'].includes(source) ||
    !['dinein', 'takeout'].includes(mode) ||
    !Object.keys(LABELS).includes(fulfillment)
  )
    bad('点单方式无效');
  if ((mode === 'dinein') !== (fulfillment === 'dinein')) bad('堂食和外卖交付方式不一致');
  if (source === 'menu' && fulfillment === 'express') bad('普通点单不支持邮寄，请通过团购下单');
  return {
    source,
    mode,
    fulfillment,
    type: source === 'group' ? 'group' : { courier: 'delivery', express: 'mail' }[fulfillment] || fulfillment,
  };
}
function cleanAddress(a, fulfillment = 'courier') {
  if (!a) bad('请填写收货地址');
  const addr = {
    name: str(a.userName || a.name, 20),
    phone: str(a.telNumber || a.phone, 20).replace(/\s/g, ''),
    province: str(a.provinceName || a.province, 30),
    city: str(a.cityName || a.city, 30),
    district: str(a.countyName || a.district, 30),
    detail: str(a.detailInfo || a.detail, 150),
    lat: Number(a.lat) || 0,
    lng: Number(a.lng) || 0,
    poiName: str(a.poiName, 60),
  };
  if (!addr.name || !/^(?:\+?86[-]?)?1[3-9]\d{9}$|^0\d{2,3}-?\d{7,8}$/.test(addr.phone))
    bad('请填写收件人和有效联系电话');
  if (!addr.detail) bad('请填写完整地址和门牌号');
  if (fulfillment === 'express' && (!addr.province || !addr.city || !addr.district)) bad('邮寄地址需要完整省市区');
  if (
    fulfillment === 'courier' &&
    (!addr.lat ||
      !addr.lng ||
      !Number.isFinite(addr.lat) ||
      !Number.isFinite(addr.lng) ||
      Math.abs(addr.lat) > 90 ||
      Math.abs(addr.lng) > 180)
  )
    bad('请在地图上选择收货位置');
  return addr;
}
function normalizeItems(items) {
  if (!Array.isArray(items) || !items.length) bad('购物车是空的');
  const map = new Map();
  for (const l of items) {
    const qty = Number(l.qty),
      pid = str(l.productId, 64),
      sid = str(l.skuId, 32);
    if (!pid || !sid || !Number.isInteger(qty) || qty < 1 || qty > 99) bad('商品或数量无效');
    const key = pid + '|' + sid;
    const sum = (map.get(key) || 0) + qty;
    if (sum > 99) bad('单个规格一次最多99份');
    map.set(key, sum);
  }
  if (map.size > 50) bad('一次买太多啦');
  return [...map].map(([key, qty]) => {
    const [productId, skuId] = key.split('|');
    return { productId, skuId, qty };
  });
}
function pricingPolicy(settings, group) {
  const keys = [
    'fullReduceTiers',
    'shippingFee',
    'freeShippingOver',
    'latitude',
    'longitude',
    'deliveryTiers',
    'deliveryMaxM',
    'deliveryFreeOver',
  ];
  const p = {};
  keys.forEach((k) => {
    p[k] = JSON.parse(JSON.stringify(settings[k]));
  });
  p.groupFreeShipping = !!(group && group.freeShipping);
  return p;
}
function shippingFeeOf(goods, settings, freeShipping) {
  return freeShipping || (settings.freeShippingOver > 0 && goods >= settings.freeShippingOver)
    ? 0
    : int(settings.shippingFee);
}
function bill(lines, policy, selection, address) {
  const goodsAmount = lines.reduce((s, l) => s + l.price * l.qty, 0);
  let shippingFee = 0,
    delivery = null;
  if (selection.fulfillment === 'courier') {
    const q = pricing.quoteDelivery({ goods: goodsAmount, lat: address.lat, lng: address.lng, settings: policy });
    if (!q.available) bad('跑腿配送规则尚未配置，请改到店自取');
    if (!q.inRange)
      bad(
        selection.source === 'group' ? '地址超出跑腿范围，请选择该团开放的快递邮寄' : '地址超出跑腿范围，请改到店自取',
      );
    shippingFee = q.fee;
    delivery = {
      distanceM: q.distanceM,
      maxM: q.maxM,
      origin: { lat: policy.latitude, lng: policy.longitude },
      dest: { lat: address.lat, lng: address.lng },
    };
  } else if (selection.fulfillment === 'express')
    shippingFee = shippingFeeOf(goodsAmount, policy, policy.groupFreeShipping);
  const promo = pricing.fullReduceOf(goodsAmount, policy.fullReduceTiers);
  const discountAmount = promo ? promo.reduce : 0;
  const shares = pricing.splitDiscount(lines, discountAmount);
  const items = lines.map((l, i) => ({
    ...l,
    goodsAmount: l.price * l.qty,
    discountAmount: shares[i],
    netAmount: l.price * l.qty - shares[i],
  }));
  return {
    items,
    goodsAmount,
    shippingFee,
    discountAmount,
    discountLabel: promo ? promo.label : '',
    promotion: promo
      ? { kind: 'fullReduce', threshold: promo.threshold, reduce: promo.reduce, label: promo.label }
      : null,
    total: goodsAmount - discountAmount + shippingFee,
    delivery,
  };
}
const providerReady = (kind) => require('./fulfillment').providerReady(kind);
/** 分类名只用于订单快照展示：按需逐个读取（事务内只做 doc 读，不做集合查询，缩短事务窗口）。 */
async function categoryName(tx, id, cache) {
  if (!id) return '其他';
  if (!cache.has(id)) cache.set(id, ((await readDoc(tx, 'categories', id)) || { name: '其他' }).name || '其他');
  return cache.get(id);
}
/** P1-1：每规格单笔上限——商品规格/团购商品自带 maxPerOrder 优先，否则用 shop.config 的 MAX_QTY_PER_SKU（0 不限）。 */
const qtyCapOf = (item) =>
  int(item && item.maxPerOrder) > 0 ? int(item.maxPerOrder) : Math.max(0, int(shop.MAX_QTY_PER_SKU));
function assertQtyCap(item, name, qty) {
  const cap = qtyCapOf(item);
  if (cap && qty > cap) bad(`「${name}」每单最多买 ${cap} 份`, 'QTY_LIMIT');
}
async function snapshotLines(
  tx,
  selection,
  requested,
  group,
  { checkStock = true, originalPrices, ignoreChannel = false } = {},
) {
  const cats = new Map(),
    reservedAt = now();
  const result = [];
  for (const l of requested) {
    let p, sku;
    if (selection.source === 'group') {
      const gi = (group.items || []).find((x) => x.productId === l.productId && x.skuId === l.skuId);
      if (!gi) bad('团里没有这个商品');
      if (checkStock) assertQtyCap(gi, gi.name, l.qty);
      if (checkStock && gi.stock != null && gi.stock - (gi.sold || 0) < l.qty)
        bad(`「${gi.name}」只剩 ${Math.max(0, gi.stock - (gi.sold || 0))} 份了`);
      result.push({
        productId: gi.productId,
        skuId: gi.skuId,
        name: gi.name,
        skuName: gi.skuName,
        image: gi.image || '',
        price: (originalPrices && originalPrices.get(l.productId + '|' + l.skuId)) || gi.price,
        qty: l.qty,
        lineId: gi.productId + ':' + gi.skuId,
        categoryId: gi.categoryId || '',
        categoryName: gi.categoryName || '其他',
        inventorySource: 'group',
        refundedQty: 0,
        refundedAmount: 0,
      });
      continue;
    }
    p = await readDoc(tx, 'products', l.productId);
    if (!p || !p.onSale || p.archived) bad('有商品已下架，请刷新菜单');
    sku = (p.skus || []).find((s) => s.id === l.skuId && !s.archived);
    if (!sku) bad('商品规格已变化，请重新选择');
    if (
      !ignoreChannel &&
      ((selection.fulfillment === 'dinein' && !p.dinein) ||
        (selection.fulfillment === 'pickup' && !canPickup(p)) ||
        (selection.fulfillment === 'courier' && !canDeliver(p)))
    )
      bad('商品不支持所选交付方式');
    if (checkStock) assertQtyCap(sku, p.name, l.qty);
    if (checkStock && sku.stock != null && sku.stock < l.qty)
      bad(sku.stock ? `「${p.name}」只剩 ${sku.stock} 份了` : `「${p.name}」卖完啦`);
    result.push({
      productId: p._id,
      skuId: sku.id,
      name: p.name,
      skuName: sku.name,
      image: (p.images || [])[0] || '',
      price: (originalPrices && originalPrices.get(l.productId + '|' + l.skuId)) || sku.price,
      qty: l.qty,
      lineId: p._id + ':' + sku.id,
      categoryId: p.categoryId || '',
      categoryName: await categoryName(tx, p.categoryId, cats),
      reservedAt,
      inventorySource: 'product',
      supportedFulfillments: [
        ...(p.dinein ? ['dinein'] : []),
        ...(canPickup(p) ? ['pickup'] : []),
        ...(canDeliver(p) ? ['courier'] : []),
      ],
      refundedQty: 0,
      refundedAmount: 0,
    });
  }
  return result;
}
async function groupIn(tx, groupId, active = true) {
  const g = await readDoc(tx, 'groups', groupId);
  if (!g || g.archived) bad('这个团找不到了');
  if (active && groupState(g) !== 'active') bad(groupState(g) === 'upcoming' ? '还没开团，再等等哦' : '已经截团啦');
  return g;
}
// 结算报价（评审2 P2-9：拆成“每种方式可用性”“推荐方式”“履约说明”三个小函数，逻辑不变）。
async function quoteOption(fulfillment, { selection, settings, lines, policy, params }) {
  const optionSelection = { ...selection, mode: fulfillment === 'dinein' ? 'dinein' : 'takeout', fulfillment };
  const opening = rules.orderingStatus(settings, optionSelection);
  const row = { fulfillment, label: LABELS[fulfillment], available: opening.open, reason: opening.reason, fee: 0 };
  if (selection.source === 'menu' && lines.some((l) => !(l.supportedFulfillments || []).includes(fulfillment))) {
    row.available = false;
    row.reason = '有商品不支持' + LABELS[fulfillment];
  }
  if (!row.available || !(fulfillment === 'courier' || fulfillment === 'express')) return row;
  const service = await providerReady(fulfillment);
  if (!service.ready) return { ...row, available: false, reason: service.reason };
  try {
    const addr = cleanAddress(params.address, fulfillment);
    row.fee = bill(lines, policy, optionSelection, addr).shippingFee;
  } catch (e) {
    row.available = false;
    row.reason = e.message;
    row.requiresAddress = !params.address || /地址|电话|收件人|地图/.test(e.message);
  }
  return row;
}
function recommendFulfillment(selection, options) {
  const isAvailable = (f) => options.some((o) => o.fulfillment === f && o.available);
  if (selection.mode === 'dinein' && isAvailable('dinein')) return 'dinein';
  if (selection.mode === 'takeout' && isAvailable('courier')) return 'courier';
  if (selection.mode === 'takeout' && selection.source === 'group' && isAvailable('express')) return 'express';
  if (isAvailable('pickup')) return 'pickup';
  return (options.find((o) => o.available) || {}).fulfillment || '';
}
function fulfillmentNote(selection, settings, g) {
  if (selection.fulfillment === 'pickup' || selection.fulfillment === 'dinein')
    return g ? '请按团约定时间到店，过期请联系店铺' : '到店地址：' + settings.address;
  return selection.fulfillment === 'courier' ? '商品备好后同城配送，按后台距离阶梯收费' : settings.mailNote;
}
async function checkoutQuote(openid, params) {
  const selection = selectionOf(params),
    settings = await getSettings();
  const requested = normalizeItems(params.items);
  // 只读报价不开事务（RO17）：下单事务会重新读取并校验库存与价格。
  const g = selection.source === 'group' ? await groupIn(null, params.groupId) : null;
  const lines = await snapshotLines(null, selection, requested, g, { ignoreChannel: true });
  const allowed = g ? g.allowedFulfillments || ['express'] : ['dinein', 'pickup', 'courier'];
  const policy = pricingPolicy(settings, g);
  const options = [];
  for (const fulfillment of allowed)
    options.push(await quoteOption(fulfillment, { selection, settings, lines, policy, params }));
  const chosen = options.find((o) => o.fulfillment === selection.fulfillment);
  let address = null,
    amounts;
  if (selection.fulfillment === 'courier' || selection.fulfillment === 'express') {
    try {
      address = cleanAddress(params.address, selection.fulfillment);
    } catch (e) {
      /* 先返回可选方式，让顾客填地址。 */
    }
  }
  let quoteToken = '',
    quoteExpireAt = 0;
  if (chosen && chosen.available && (address || ['dinein', 'pickup'].includes(selection.fulfillment))) {
    amounts = bill(lines, policy, selection, address);
    const issuedAt = now();
    quoteToken = await signQuote(selection, g ? g._id : '', amounts, issuedAt, openid);
    quoteExpireAt = issuedAt + QUOTE_TTL_MS;
  } else amounts = bill(lines, policy, { ...selection, fulfillment: 'pickup' }, null);
  return {
    ...selection,
    ...amounts,
    quoteToken,
    quoteExpireAt,
    options,
    recommendedFulfillment: recommendFulfillment(selection, options),
    available: !!(chosen && chosen.available),
    reason: (chosen && chosen.reason) || '该团未开放此方式',
    pricingPolicy: policy,
    pickupStartAt: (g && g.pickupStartAt) || 0,
    pickupEndAt: (g && g.pickupEndAt) || 0,
    fulfillmentNote: fulfillmentNote(selection, settings, g),
    shipAt: (g && g.shipAt) || 0,
  };
}
/**
 * RO7：返还时按行判断这批数量何时从库存占用：行自带 reservedAt（新单、改单新增行、补货顺延）优先；
 * 撤销改单暂占且行上没有时间的旧数据取改单时间；其余取订单行或下单时间。
 */
async function reservationTimes(tx, order, lines) {
  let changeAt = 0;
  if (order.pendingChangeId && lines.some((l) => !l.reservedAt)) {
    const c = await readDoc(tx, 'order_changes', order.pendingChangeId);
    const strip = (list) => JSON.stringify((list || []).map(({ reservedAt, ...l }) => l));
    if (c && c.status === 'awaiting_payment' && strip(c.reservedItems) === strip(lines))
      changeAt = c.reservedAt || c.createdAt || 0;
  }
  return lines.map((l) => l.reservedAt || changeAt || lineReservedAt(order, l));
}
/**
 * P2-2：这次返还的数量分别属于哪几批占用。改单暂占/减量自带 batches（恰好是这几份）；
 * 否则按订单原行的 reservations，跳过已退的最早几份后取；都没有时整份按 fallbackAt。
 */
function returnBatches(order, l, fallbackAt) {
  const qty = Math.max(0, Math.round(Number(l.qty) || 0));
  if (Array.isArray(l.batches) && l.batches.length)
    return model.takeBatches(
      l.batches.map((b) => ({ qty: int(b.qty), at: b.at || 0 })),
      0,
      qty,
    );
  const src = (order.items || []).find((x) =>
    l.lineId ? x.lineId === l.lineId : x.productId === l.productId && x.skuId === l.skuId,
  );
  if (!src || !Array.isArray(src.reservations) || !src.reservations.length) return [{ qty, at: fallbackAt }];
  const offset = Math.max(0, Math.min(int(src.refundedQty), int(src.qty) - qty));
  return model.takeBatches(model.lineBatches(order, src), offset, qty);
}
/** P3-9：这次返还是否把订单剩下的商品全部退回（按行 ID 对齐；改单暂占的新行 ID 不同，不会误判）。 */
function returnsWholeOrder(order, lines) {
  const left = model.remaining(order);
  if (!left.length) return false;
  const keyOf = model.lineIdOf;
  return left.every((r) => lines.filter((l) => keyOf(l) === keyOf(r)).reduce((n, l) => n + int(l.qty), 0) === r.qty);
}
async function adjustGroupStock(tx, order, lines, direction, join, leave) {
  const sign = direction === 'reserve' ? -1 : 1;
  const g = await readDoc(tx, 'groups', order.groupId);
  if (!g) bad('原团库存不存在，需要核对');
  const items = g.items.map((x) => ({ ...x }));
  for (const l of lines) {
    const gi = items.find((x) => x.productId === l.productId && x.skuId === l.skuId);
    if (!gi) bad('原团商品库存不存在，需要核对');
    if (direction === 'reserve' && gi.stock != null && gi.stock - (gi.sold || 0) < l.qty) bad('团购剩余数量不足');
    gi.sold = Math.max(0, (gi.sold || 0) - sign * l.qty);
  }
  // P2-5：参团人数与库存合并为对团文档的一次写（下单 +1；整单取消/退完 −1，P3-9），缩短热点文档的冲突窗口。
  // O5-P3-1：改单生效返还原商品时订单仍有效（换品），由调用方传 leave:false，不减参团人数。
  const joined = direction === 'reserve' ? (join ? 1 : 0) : leave && returnsWholeOrder(order, lines) ? -1 : 0;
  await tx
    .collection('groups')
    .doc(g._id)
    .update({ data: { items, ...(joined ? { joined: Math.max(0, (g.joined || 0) + joined) } : {}) } });
}
async function adjustStock(tx, order, lines, direction, { join = false, leave = true } = {}) {
  if (orderShape(order).source === 'group') return adjustGroupStock(tx, order, lines, direction, join, leave);
  const ids = [...new Set(lines.map((l) => l.productId))];
  const times = direction === 'return' ? await reservationTimes(tx, order, lines) : [];
  for (const id of ids) {
    const p = await readDoc(tx, 'products', id);
    if (!p) bad('原商品库存不存在，需要核对');
    const skus = p.skus.map((s) => ({ ...s }));
    for (const [i, l] of lines.entries()) {
      if (l.productId !== id) continue;
      const s = skus.find((x) => x.id === l.skuId);
      if (!s) bad('原规格库存不存在，需要核对');
      if (s.stock == null) continue;
      if (direction === 'reserve') {
        if (s.stock < l.qty) bad('商品库存不足');
        s.stock -= l.qty;
        continue;
      }
      // 每日补货已把库存重置为当天出炉数：补货前占用（且未被补货顺延）的批次属于旧批次，返还时不再叠加到今天（P2-2 按批次逐段判断）。
      for (const b of returnBatches(order, l, times[i])) if (!isOldBatch(s, b.at)) s.stock += b.qty;
    }
    await tx.collection('products').doc(id).update({ data: { skus } });
  }
}
const requestSignature = (selection, requested, addr, params) =>
  JSON.stringify({
    selection,
    requested,
    addr,
    tableId: params.tableId,
    groupId: params.groupId,
    remark: params.remark,
  });
async function createOrder(openid, params) {
  const selection = selectionOf(params),
    requested = normalizeItems(params.items);
  const orderNo = params.requestId
    ? 'O' +
      crypto
        .createHash('sha256')
        .update(openid + ':' + str(params.requestId, 100))
        .digest('hex')
        .slice(0, 28)
    : newOrderNo();
  const delivery = selection.fulfillment === 'courier' || selection.fulfillment === 'express';
  const addr = delivery ? cleanAddress(params.address, selection.fulfillment) : null;
  const signature = requestSignature(selection, requested, addr, params);
  // RO19：同一请求号先认已建的单（网络超时重试恰逢打烊/暂停，也返回原未付款单，而不是报“不在营业时间”）。
  if (params.requestId) {
    const existing = await getDoc('orders', orderNo);
    if (existing) {
      if (existing.openid !== openid) bad('订单不存在');
      if (existing.requestSignature !== signature) bad('同一次下单请求内容不一致');
      return customerOrder(existing);
    }
  }
  if (pay.unavailable()) bad('小店暂未开通在线收款，请到店付款');
  const settings = await getSettings();
  rules.assertOrderingOpen(settings, selection);
  let table = null;
  if (delivery) {
    const service = await providerReady(selection.fulfillment);
    if (!service.ready) bad(service.reason || '配送接口尚未配置');
  }
  if (selection.source === 'menu' && selection.fulfillment === 'dinein') {
    table = await getDoc('tables', params.tableId);
    if (!table || table.deleted) bad('请先扫桌上的二维码');
  }
  let pickupAt = 0;
  // P3-8：不填自取时间表示“尽快”；填了就必须是营业时间内的有效 HH:MM，非法值不再静默存成空。
  if (
    selection.source === 'menu' &&
    selection.fulfillment === 'pickup' &&
    params.pickupTime !== undefined &&
    params.pickupTime !== null &&
    params.pickupTime !== ''
  ) {
    const plan = rules.pickupPlan(settings, params.pickupTime);
    if (plan.problem) bad(plan.problem);
    pickupAt = plan.at; // O16：存完整时间戳，跨午夜的预约不会被当成“今天凌晨”
  }
  // RO6：事务写冲突（热点团/商品/取餐号）按同一请求号重试；仍冲突返回 BUSY 可重试提示。
  const ctx = { selection, settings, requested, addr, table, signature, pickupAt };
  try {
    return await placeWithFreshNo(orderNo, (no) =>
      withTxRetry(() => placeOrder(openid, params, { ...ctx, orderNo: no })),
    );
  } catch (e) {
    if (!e.quoteProblem) throw e;
    const quote = await checkoutQuote(openid, params);
    throw Object.assign(new BizError(QUOTE_MESSAGES[e.quoteProblem], 'QUOTE_CHANGED'), {
      data: { reason: e.quoteProblem, quote },
    });
  }
}
/** 没带请求号时单号是“秒级时间+6位随机数”：同一秒内碰到已有单号就换一个重来，绝不把别人的（或旧的）单当成本次结果返回。 */
async function placeWithFreshNo(orderNo, run) {
  for (let n = 0, no = orderNo; ; n++, no = newOrderNo()) {
    try {
      return await run(no);
    } catch (e) {
      if (!e.orderNoTaken || n >= 4) throw e;
    }
  }
}
/**
 * P1-1：每位顾客同时持有的未付款单上限，在下单事务内计数。
 * counters/unpaid-<openid摘要> 记最近的未付款单号；每次下单在同一事务里逐个 doc 重读，已付款/已取消/已到期的不再计入，
 * 所以付款、取消、超时不用另外回写计数（不会因漏减而永久卡住顾客）。
 */
const unpaidSlotId = (openid) =>
  'unpaid-' + crypto.createHash('sha256').update(String(openid)).digest('hex').slice(0, 24);
async function claimUnpaidSlot(tx, openid, orderNo, expireAt) {
  const limit = Math.max(0, int(shop.UNPAID_ORDER_LIMIT));
  if (!limit) return;
  const id = unpaidSlotId(openid),
    cur = await readDoc(tx, 'counters', id),
    live = [];
  for (const e of (cur && Array.isArray(cur.orders) ? cur.orders : []).slice(-20)) {
    if (!e || !e.id || !(e.expireAt > now())) continue;
    const o = await readDoc(tx, 'orders', e.id);
    if (o && o.status === 'unpaid' && o.openid === openid) live.push({ id: e.id, expireAt: e.expireAt });
  }
  if (live.length >= limit) bad(`你还有 ${live.length} 张未付款的订单，请先支付或取消后再下单`, 'UNPAID_LIMIT');
  await tx
    .collection('counters')
    .doc(id)
    .set({ data: { kind: 'unpaid-orders', orders: [...live, { id: orderNo, expireAt }], updatedAt: now() } });
}
async function placeOrder(
  openid,
  params,
  { selection, settings, requested, addr, table, orderNo, signature, pickupAt = 0 },
) {
  return txn(async (tx) => {
    const existing = await readDoc(tx, 'orders', orderNo);
    if (existing && (!params.requestId || existing.openid !== openid))
      throw Object.assign(new Error('单号已被占用'), { orderNoTaken: true });
    if (existing) {
      if (existing.requestSignature !== signature) bad('同一次下单请求内容不一致');
      return customerOrder(existing);
    }
    const group = selection.source === 'group' ? await groupIn(tx, params.groupId) : null;
    if (group && !(group.allowedFulfillments || ['express']).includes(selection.fulfillment))
      bad('该团未开放此交付方式');
    // 评审4 P2-1：店主关「团购邮寄」与顾客下单并发时，以事务内重读的开关为准（已下的单不受影响）。
    if (group && selection.fulfillment === 'express') {
      const shopDoc = await readDoc(tx, 'settings', 'shop');
      if (shopDoc && shopDoc.mailOpen === false) bad(rules.MAIL_CLOSED);
    }
    if (
      group &&
      ['pickup', 'dinein'].includes(selection.fulfillment) &&
      (!group.pickupStartAt || !group.pickupEndAt || group.pickupEndAt < now())
    )
      bad('该团领取时间尚未配置或已过期');
    const lines = await snapshotLines(tx, selection, requested, group);
    const policy = pricingPolicy(settings, group);
    const amounts = bill(lines, policy, selection, addr);
    // 顾客确认过的金额与重算不一致、过期或缺失时不建单不付款，返回新报价让顾客确认。
    const problem = await quoteTokenProblem(params.quoteToken, selection, group ? group._id : '', amounts, openid);
    if (problem) throw Object.assign(new BizError(QUOTE_MESSAGES[problem], 'QUOTE_CHANGED'), { quoteProblem: problem });
    const doc = {
      schemaVersion: 3,
      version: 0,
      orderNo,
      openid,
      ...selection,
      channel: selection.source,
      groupId: group ? group._id : '',
      groupTitle: group ? group.title : '',
      shipNote: group ? group.shipNote || '' : '',
      tableId: table ? table._id : '',
      tableName: table ? table.name : '',
      status: 'unpaid',
      ...amounts,
      pricingPolicy: policy,
      address: addr,
      remark: str(params.remark, 200),
      pickupNo: '',
      pickupTime: isHM(params.pickupTime) ? params.pickupTime : '',
      pickupAt,
      pickupPhone: str(params.pickupPhone, 20).replace(/[^\d+\- ]/g, ''),
      pickupStartAt: (group && group.pickupStartAt) || 0,
      pickupEndAt: (group && group.pickupEndAt) || 0,
      shipAt: (group && group.shipAt) || 0,
      preparationStatus: 'queued',
      paidAmount: 0,
      refundAmount: 0,
      shippingRefundedAmount: 0,
      createdAt: now(),
      expireAt: now() + shop.UNPAID_TIMEOUT_MIN * 60e3,
      currentPaymentId: orderNo,
      paymentIds: [orderNo],
      requestSignature: signature,
    };
    await claimUnpaidSlot(tx, openid, orderNo, doc.expireAt);
    await adjustStock(tx, doc, lines, 'reserve', { join: !!group });
    await tx.collection('orders').doc(orderNo).set({ data: doc });
    await finance().ensurePayment(tx, {
      id: orderNo,
      openid,
      amount: doc.total,
      purpose: 'order',
      targetId: orderNo,
      orderId: orderNo,
      expireAt: doc.expireAt,
      title: '十一的面包-' + lines[0].name,
    });
    return customerOrder({ _id: orderNo, ...doc });
  });
}
async function releaseStock(tx, order) {
  if (order.stockReturned) return;
  // 团购参团人数在 adjustStock 里随整单返还一起减（P2-5 合并写）。
  await adjustStock(
    tx,
    order,
    order.items.map((l) => ({ ...l, qty: l.qty - (l.refundedQty || 0) })).filter((l) => l.qty > 0),
    'return',
  );
}
async function cancelUnpaid(orderNo, reason, expectedPaymentId, { initiatedSeen } = {}) {
  return withTxRetry(() =>
    txn(async (tx) => {
      const o = await readDoc(tx, 'orders', orderNo);
      if (!o || o.status !== 'unpaid') return false;
      if (expectedPaymentId && (o.currentPaymentId || o.orderNo) !== expectedPaymentId)
        bad('付款方式已变化，请重新核对后操作');
      const p = await readDoc(tx, 'payments', o.currentPaymentId || o.orderNo);
      if (p && (p.status === 'paid' || p.status === 'balance_reserved')) bad('付款处理中，请稍后确认');
      // R2 P3-1：取消前没查单关单、期间顾客已发起微信支付：拒绝取消，下一次先关单（已付款则入账）。
      if (initiatedSeen !== undefined && finance().initiatedSince(initiatedSeen, p)) bad('付款处理中，请稍后再试');
      await releaseStock(tx, o);
      await tx
        .collection('orders')
        .doc(orderNo)
        .update({ data: { status: 'cancelled', stockReturned: true, cancelReason: reason, finishedAt: now() } });
      if (p)
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { status: 'cancelled' } });
      return true;
    }),
  );
}
const verifyAndMarkPaid = (id) => finance().verifyPayment(id);
const payOrder = (openid, params, ctx) => finance().payOrder(openid, params, ctx);
async function confirmPay(openid, { id }) {
  const o = await getDoc('orders', id);
  if (!o || o.openid !== openid) bad('订单不存在');
  if (o.status === 'unpaid' && !pay.isMock()) await verifyAndMarkPaid(o.currentPaymentId || o.orderNo);
  return orderDetail(openid, { id });
}
async function cancelOrder(openid, { id }) {
  const o = await getDoc('orders', id);
  if (!o || o.openid !== openid) bad('订单不存在');
  if (o.status !== 'unpaid') bad('已付款的订单请联系店家处理');
  if ((await finance().settleUnpaidOrder(o, 'user')).paid) bad('这单已经付款成功了');
  return { ok: true };
}
async function confirmReceive(openid, { id }) {
  return withTxRetry(
    () =>
      txn(async (tx) => {
        const o = await readDoc(tx, 'orders', id);
        if (!o || o.openid !== openid) bad('订单不存在');
        if (o.status !== 'shipped' || hasFinancialLock(o) || o.paidAfterCancel) bad('订单状态不支持确认收货');
        await tx
          .collection('orders')
          .doc(id)
          .update({ data: { status: 'completed', finishedAt: now() } });
        return { ok: true };
      }),
    { message: '操作的人有点多，请稍后再点一次确认收货' },
  );
}
// 前端按 shipmentStatus 显示「已创建运单 · 待交寄 / 配送中」；后端实际写的是 logisticsStatus，这里统一换算。
const SHIPMENT_STATUS = {
  waybill_created: 'created',
  printing: 'created',
  print_failed: 'created',
  awaiting_pickup: 'waiting_pickup',
  courier_waiting: 'waiting_pickup',
  in_transit: 'delivering',
};
/**
 * 评审4 P2-2：顾客看到的物流异常：运单异常（退签/退回/拒签等）且仍是已发货 → exception（“物流异常，店家正在处理”）；
 * 店员已登记退回、订单回到待发货 → reship（“包裹已退回，待重新发货”）。
 */
function shipmentStatusOf(o) {
  if (o.status === 'shipped' && o.logisticsExceptionAt > 0) return 'exception';
  if (o.status === 'paid' && o.awaitingReshipAt > 0 && !o.shipmentId) return 'reship';
  return o.shipmentId ? SHIPMENT_STATUS[o.logisticsStatus] || '' : '';
}
function stripOrder(order) {
  const o = orderShape(order);
  const { openid, transactionId, requestSignature, verificationBy, preparingBy, readyBy, pickupExtendedBy, ...rest } =
    o;
  return {
    ...rest,
    shipmentStatus: shipmentStatusOf(o),
    mock: !!o.mock || transactionId === 'MOCK',
    paidAmount: o.paidAmount || (PAID_STATES.includes(o.status) || o.status === 'refunded' ? o.total : 0),
    netPaidAmount: Math.max(
      0,
      (o.paidAmount || (PAID_STATES.includes(o.status) || o.status === 'refunded' ? o.total : 0)) -
        (o.refundAmount || 0),
    ),
  };
}
async function enrichOrder(o) {
  return { ...stripOrder(o), ...(await finance().orderFinance(o)) };
}

// ---------- 顾客侧订单输出（评审2 P2-4：白名单） ----------
// 顾客接口只输出下面列出的字段：新增的内部字段（操作人 *By、错误信息、定价快照、锁、批次号等）默认不会漏给顾客。
// 店员接口继续用 stripOrder（保留内部字段供后台处理）。
const CUSTOMER_ORDER_FIELDS = [
  '_id',
  'orderNo',
  'schemaVersion',
  'source',
  'mode',
  'fulfillment',
  'type',
  'channel',
  'status',
  'groupId',
  'groupTitle',
  'shipNote',
  'tableId',
  'tableName',
  'goodsAmount',
  'discountAmount',
  'discountLabel',
  'promotion',
  'shippingFee',
  'total',
  'delivery',
  'address',
  'remark',
  'pickupNo',
  'pickupTime',
  'pickupAt',
  'pickupPhone',
  'pickupStartAt',
  'pickupEndAt',
  'pickupExtendedAt',
  'pickupExtendedUntil',
  'groupTimesChangedAt',
  'shipAt',
  'preparationStatus',
  'preparingAt',
  'readyAt',
  'verificationCode',
  'verificationAt',
  'verifiedAt',
  'expressCompany',
  'expressNo',
  'shippedAt',
  'createdAt',
  'paidAt',
  'expireAt',
  'finishedAt',
  'cancelReason',
  'refundAmount',
  'shippingRefundedAmount',
  'paymentMethod',
  'pendingChangeId',
  'pendingRefundId',
  'autoCompleted',
];
const CUSTOMER_LINE_FIELDS = [
  'lineId',
  'productId',
  'skuId',
  'name',
  'skuName',
  'image',
  'price',
  'qty',
  'goodsAmount',
  'discountAmount',
  'netAmount',
  'refundedQty',
  'refundedAmount',
  'categoryName',
];
const pick = (src, keys) => {
  const out = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  return out;
};
function customerOrder(order) {
  const full = stripOrder(order);
  const out = pick(full, CUSTOMER_ORDER_FIELDS);
  out.items = (full.items || []).map((l) => pick(l, CUSTOMER_LINE_FIELDS));
  return Object.assign(out, {
    financialLock: hasFinancialLock(order),
    shipmentStatus: full.shipmentStatus,
    mock: full.mock,
    paidAmount: full.paidAmount,
    netPaidAmount: full.netPaidAmount,
  });
}
// 评审4 P3-5：顾客看到的退款记录与改单也走白名单。店主结案说明 resolutionNote、微信错误原文 error/errCode、
// 核对次数、需要关注、返库错误、改单生效失败 commitError 等内部字段不给顾客；改单后的商品行复用 CUSTOMER_LINE_FIELDS。
// 店员接口（enrichOrder / createOrderChange 等）保持原样。
const CUSTOMER_REFUND_FIELDS = [
  '_id',
  'status',
  'purpose',
  'amount',
  'goodsAmount',
  'shippingAmount',
  'orderId',
  'changeId',
  'reason',
  'requiresReturn',
  'createdAt',
  'finishedAt',
  'failedAt',
];
const CUSTOMER_REFUND_LINE_FIELDS = ['lineId', 'productId', 'skuId', 'qty', 'amount'];
const CUSTOMER_CHANGE_FIELDS = [
  '_id',
  'id',
  'orderId',
  'status',
  'difference',
  'total',
  'nextAddress',
  'nextRemark',
  'expireAt',
  'paymentId',
  'createdAt',
  'appliedAt',
];
const RESOLUTIONS = ['retry', 'offline', 'cancel'];
function customerRefund(r) {
  const out = pick(r || {}, CUSTOMER_REFUND_FIELDS);
  out.items = (r && Array.isArray(r.items) ? r.items : []).map((l) => pick(l || {}, CUSTOMER_REFUND_LINE_FIELDS));
  // 只给结案方式（重试/线下已退/撤销），不给店主写的说明
  out.resolution = r && RESOLUTIONS.includes(r.resolution) ? r.resolution : '';
  return out;
}
function customerChange(c) {
  if (!c || typeof c !== 'object') return c;
  const out = pick(c, CUSTOMER_CHANGE_FIELDS);
  out.nextItems = (Array.isArray(c.nextItems) ? c.nextItems : []).map((l) => pick(l || {}, CUSTOMER_LINE_FIELDS));
  return out;
}
function customerFinance(f) {
  return {
    paymentRecords: f.paymentRecords || [],
    refunds: (f.refunds || []).map(customerRefund),
    pendingChange: f.pendingChange ? customerChange(f.pendingChange) : null,
  };
}
async function orderDetail(openid, { id }) {
  const o = await getDoc('orders', id);
  if (!o || o.openid !== openid) bad('订单不存在');
  return { ...customerOrder(o), ...customerFinance(await finance().orderFinance(o)) };
}
const TAB_FILTERS = {
  all: {},
  unpaid: { status: 'unpaid' },
  ongoing: { status: _.in(['paid', 'shipped']) },
  done: { status: _.in(['completed', 'cancelled', 'refunded']) },
};
async function myOrders(openid, { tab = 'all', page = 0 }) {
  // 归档条件放进查询：先分页再过滤会让某页不足 20 条，前端误判「没有更多」。
  const r = await C('orders')
    .where({ openid, archived: _.neq(true), ...(TAB_FILTERS[tab] || {}) })
    .orderBy('createdAt', 'desc')
    .orderBy('_id', 'desc')
    .skip(Math.max(0, int(page)) * 20)
    .limit(20)
    .get();
  return r.data.map(customerOrder);
}
async function quoteSend(openid, params) {
  const s = await getSettings();
  const q = pricing.quoteDelivery({
    goods: Math.max(0, int(params.goods)),
    lat: params.lat,
    lng: params.lng,
    settings: s,
  });
  if (!q.available || !q.inRange || !s.deliveryOpen)
    return {
      mode: 'unavailable',
      available: false,
      fee: 0,
      distanceM: q.distanceM || 0,
      maxM: s.deliveryMaxM,
      note: '跑腿范围外请到店自取；邮寄仅用于团购',
    };
  return {
    mode: 'local',
    available: true,
    fee: q.fee,
    distanceM: q.distanceM,
    maxM: q.maxM,
    note: s.deliveryNote,
    originalFee: q.originalFee,
    waived: q.waived,
  };
}
// statusAfterUnlock（O13）在 order-model，见那里的说明；此处继续导出以兼容 finance/changes 的调用。
const AUTO_COMPLETE_MS = 10 * 24 * 3600e3;
async function expireJob(opts = {}) {
  // 超时取消：资金侧 finance.expireUnpaidOrders 统一查单/关单/取消（按到期与 _id 稳定排序、失败退避 5 分钟、受定时预算限制）；
  // 自动确认收货：逐单事务内重读并检查资金锁（O7）。
  const { cancelled } = await finance().expireUnpaidOrders(opts);
  return { cancelled, autoCompleted: await autoCompleteJob(opts) };
}
/**
 * 发货满 10 天自动确认收货：每单在事务内重读，只在仍是 shipped 且没有任何资金锁时完成。
 * P3-2：带资金锁/取消后到账的单在同一事务里记 autoCompleteCheckAt 推迟 30 分钟，出错的写入 errors 并推迟，队头不会被卡死。
 */
const AUTO_COMPLETE_RETRY_MS = 30 * 60e3,
  AUTO_COMPLETE_EXCEPTION_MS = 6 * 3600e3;
async function autoCompleteJob({ deadline } = {}) {
  const t = now();
  const shipped = await C('orders')
    .where(
      _.and([
        { status: 'shipped', shippedAt: _.lt(t - AUTO_COMPLETE_MS) },
        _.or([{ autoCompleteCheckAt: _.exists(false) }, { autoCompleteCheckAt: _.lte(t) }]),
      ]),
    )
    .orderBy('shippedAt', 'asc')
    .orderBy('_id', 'asc')
    .limit(100)
    .get();
  let autoCompleted = 0;
  for (const o of shipped.data) {
    if (deadline && now() >= deadline) break;
    let done = false;
    try {
      done = await txn(async (tx) => {
        const cur = await readDoc(tx, 'orders', o._id);
        if (!cur || cur.status !== 'shipped' || !(cur.shippedAt < now() - AUTO_COMPLETE_MS)) return false;
        if (hasFinancialLock(cur) || cur.paidAfterCancel) {
          await tx
            .collection('orders')
            .doc(o._id)
            .update({ data: { autoCompleteCheckAt: now() + AUTO_COMPLETE_RETRY_MS } });
          return false;
        }
        // P2-1：运单异常（退签/退回/返回中等）的单不自动确认收货，等店员处理（首页有告警）。
        if (cur.logisticsStatus === 'exception' || cur.logisticsExceptionAt > 0) {
          await tx
            .collection('orders')
            .doc(o._id)
            .update({ data: { autoCompleteCheckAt: now() + AUTO_COMPLETE_EXCEPTION_MS } });
          return false;
        }
        await tx
          .collection('orders')
          .doc(o._id)
          .update({ data: { status: 'completed', finishedAt: now(), autoCompleted: true } });
        return true;
      });
    } catch (e) {
      await common.logError('auto-complete', o._id, e);
      await C('orders')
        .doc(o._id)
        .update({ data: { autoCompleteCheckAt: now() + AUTO_COMPLETE_RETRY_MS } })
        .catch(common.logFail('auto-complete-defer', o._id));
    }
    if (done) autoCompleted++;
  }
  return autoCompleted;
}
module.exports = {
  PAID_STATES,
  LABELS,
  QUOTE_TTL_MS,
  orderShape,
  selectionOf,
  cleanAddress,
  normalizeItems,
  pricingPolicy,
  bill,
  snapshotLines,
  groupIn,
  adjustStock,
  createOrder,
  checkoutQuote,
  quoteSend,
  cancelUnpaid,
  releaseStock,
  verifyAndMarkPaid,
  payOrder,
  confirmPay,
  cancelOrder,
  confirmReceive,
  myOrders,
  orderDetail,
  stripOrder,
  customerOrder,
  customerRefund,
  customerChange,
  CUSTOMER_ORDER_FIELDS,
  enrichOrder,
  expireJob,
  statusAfterUnlock,
  unpaidSlotId,
};
