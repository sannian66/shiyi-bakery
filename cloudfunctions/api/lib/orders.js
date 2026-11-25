// 订单来源、点单模式及履约方式独立保存；价格和库存以云端为准。
const crypto = require('crypto');
const { C, _, bad, BizError, now, txn, cnHM, isHM, cnDayStart, getDoc, getAll, getSettings, str, int } = require('./common');
const { groupState, canPickup, canDeliver } = require('./catalog');
const pricing = require('./pricing');
const pay = require('./pay');
const rules = require('./rules');
const shop = require('../shop.config');
const PAID_STATES = ['paid', 'shipped', 'completed'];
const hasFinancialLock = (o) => !!(o.financialLock || o.pendingChangeId || o.pendingRefundId || o.changeLock || o.refundLock || o.activeChangeId || o.activeRefundId);
const newOrderNo = () => new Date(now() + 8 * 3600e3).toISOString().replace(/\D/g, '').slice(2, 14) + crypto.randomInt(100000, 999999);
const LABELS = { dinein: '堂食', pickup: '到店自取', courier: '跑腿配送', express: '快递邮寄' };
// 报价凭证：无状态，base64(issuedAt).sha256(规范化明细+总额+issuedAt)，下单时服务端重算比对。
const QUOTE_TTL_MS = 10 * 60e3;
function quoteDigest(selection, groupId, amounts, issuedAt) {
  const canonical = { source: selection.source, mode: selection.mode, fulfillment: selection.fulfillment, groupId: groupId || '',
    items: amounts.items.map((l) => [l.productId, l.skuId, l.qty, l.price, l.discountAmount, l.netAmount]),
    goodsAmount: amounts.goodsAmount, discountAmount: amounts.discountAmount, shippingFee: amounts.shippingFee, total: amounts.total, issuedAt };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
const signQuote = (selection, groupId, amounts, issuedAt = now()) => Buffer.from(String(issuedAt)).toString('base64') + '.' + quoteDigest(selection, groupId, amounts, issuedAt);
/** 返回不通过的原因：missing / expired / changed；通过返回空串。 */
function quoteTokenProblem(token, selection, groupId, amounts) {
  const [head, digest] = typeof token === 'string' ? token.split('.') : [];
  if (!head || !digest) return 'missing';
  const issuedAt = Number(Buffer.from(head, 'base64').toString('utf8'));
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now() + 60e3 || now() - issuedAt > QUOTE_TTL_MS) return 'expired';
  return quoteDigest(selection, groupId, amounts, issuedAt) === digest ? '' : 'changed';
}
const QUOTE_MESSAGES = { missing: '请先确认结算金额后再提交', expired: '报价已过期，请确认最新金额后再提交', changed: '价格或商品有变化，请确认最新金额后再提交' };
function orderShape(o) {
  const source = o.source || (o.type === 'group' ? 'group' : 'menu');
  const fulfillment = ({ delivery: 'courier', mail: 'express', group: 'express' })[o.fulfillment || o.type] || o.fulfillment || o.type;
  return { ...o, source, mode: o.mode || (fulfillment === 'dinein' ? 'dinein' : 'takeout'), fulfillment };
}
function selectionOf(p) {
  const source = p.source || (p.type === 'group' || p.groupId ? 'group' : 'menu');
  let fulfillment = p.fulfillment || ({ delivery: 'courier', mail: 'express', group: 'express' })[p.type] || p.type || (p.mode === 'takeout' ? 'pickup' : 'dinein');
  fulfillment = ({ local: 'courier', mail: 'express', delivery: 'courier' })[fulfillment] || fulfillment;
  const mode = p.mode || (fulfillment === 'dinein' ? 'dinein' : 'takeout');
  if (!['menu', 'group'].includes(source) || !['dinein', 'takeout'].includes(mode) || !Object.keys(LABELS).includes(fulfillment)) bad('点单方式无效');
  if ((mode === 'dinein') !== (fulfillment === 'dinein')) bad('堂食和外卖交付方式不一致');
  if (source === 'menu' && fulfillment === 'express') bad('普通点单不支持邮寄，请通过团购下单');
  return { source, mode, fulfillment, type: source === 'group' ? 'group' : ({ courier: 'delivery', express: 'mail' })[fulfillment] || fulfillment };
}
function cleanAddress(a, fulfillment = 'courier') {
  if (!a) bad('请填写收货地址');
  const addr = { name: str(a.userName || a.name, 20), phone: str(a.telNumber || a.phone, 20).replace(/\s/g, ''),
    province: str(a.provinceName || a.province, 30), city: str(a.cityName || a.city, 30), district: str(a.countyName || a.district, 30),
    detail: str(a.detailInfo || a.detail, 150), lat: Number(a.lat) || 0, lng: Number(a.lng) || 0, poiName: str(a.poiName, 60) };
  if (!addr.name || !/^(?:\+?86[-]?)?1[3-9]\d{9}$|^0\d{2,3}-?\d{7,8}$/.test(addr.phone)) bad('请填写收件人和有效联系电话');
  if (!addr.detail) bad('请填写完整地址和门牌号');
  if (fulfillment === 'express' && (!addr.province || !addr.city || !addr.district)) bad('邮寄地址需要完整省市区');
  if (fulfillment === 'courier' && (!addr.lat || !addr.lng || !Number.isFinite(addr.lat) || !Number.isFinite(addr.lng) || Math.abs(addr.lat) > 90 || Math.abs(addr.lng) > 180)) bad('请在地图上选择收货位置');
  return addr;
}
function normalizeItems(items) {
  if (!Array.isArray(items) || !items.length) bad('购物车是空的');
  const map = new Map();
  for (const l of items) {
    const qty = Number(l.qty), pid = str(l.productId, 64), sid = str(l.skuId, 32);
    if (!pid || !sid || !Number.isInteger(qty) || qty < 1 || qty > 99) bad('商品或数量无效');
    const key = pid + '|' + sid; const sum = (map.get(key) || 0) + qty;
    if (sum > 99) bad('单个规格一次最多99份'); map.set(key, sum);
  }
  if (map.size > 50) bad('一次买太多啦');
  return [...map].map(([key, qty]) => { const [productId, skuId] = key.split('|'); return { productId, skuId, qty }; });
}
function pricingPolicy(settings, group) {
  const keys = ['fullReduceTiers', 'shippingFee', 'freeShippingOver', 'latitude', 'longitude', 'deliveryTiers', 'deliveryMaxM', 'deliveryFreeOver'];
  const p = {}; keys.forEach((k) => { p[k] = JSON.parse(JSON.stringify(settings[k])); });
  p.groupFreeShipping = !!(group && group.freeShipping); return p;
}
function shippingFeeOf(goods, settings, freeShipping) {
  return freeShipping || settings.freeShippingOver > 0 && goods >= settings.freeShippingOver ? 0 : int(settings.shippingFee);
}
function bill(lines, policy, selection, address) {
  const goodsAmount = lines.reduce((s, l) => s + l.price * l.qty, 0);
  let shippingFee = 0, delivery = null;
  if (selection.fulfillment === 'courier') {
    const q = pricing.quoteDelivery({ goods: goodsAmount, lat: address.lat, lng: address.lng, settings: policy });
    if (!q.available) bad('跑腿配送规则尚未配置，请改到店自取');
    if (!q.inRange) bad(selection.source === 'group' ? '地址超出跑腿范围，请选择该团开放的快递邮寄' : '地址超出跑腿范围，请改到店自取');
    shippingFee = q.fee; delivery = { distanceM: q.distanceM, maxM: q.maxM, origin: { lat: policy.latitude, lng: policy.longitude }, dest: { lat: address.lat, lng: address.lng } };
  } else if (selection.fulfillment === 'express') shippingFee = shippingFeeOf(goodsAmount, policy, policy.groupFreeShipping);
  const promo = pricing.fullReduceOf(goodsAmount, policy.fullReduceTiers); const discountAmount = promo ? promo.reduce : 0;
  const shares = pricing.splitDiscount(lines, discountAmount);
  const items = lines.map((l, i) => ({ ...l, goodsAmount: l.price * l.qty, discountAmount: shares[i], netAmount: l.price * l.qty - shares[i] }));
  return { items, goodsAmount, shippingFee, discountAmount, discountLabel: promo ? promo.label : '',
    promotion: promo ? { kind: 'fullReduce', threshold: promo.threshold, reduce: promo.reduce, label: promo.label } : null,
    total: goodsAmount - discountAmount + shippingFee, delivery };
}
async function providerReady(kind) {
  try { return await require('./fulfillment').providerReady(kind); }
  catch (e) { if (e.code === 'MODULE_NOT_FOUND') return { ready: false, reason: '配送接口尚未配置' }; throw e; }
}
async function snapshotLines(tx, selection, requested, group, { checkStock = true, originalPrices, ignoreChannel = false } = {}) {
  const cats = selection.source === 'group' ? [] : await getAll(C('categories'));
  const result = [];
  for (const l of requested) {
    let p, sku;
    if (selection.source === 'group') {
      const gi = (group.items || []).find((x) => x.productId === l.productId && x.skuId === l.skuId);
      if (!gi) bad('团里没有这个商品');
      if (checkStock && gi.stock != null && gi.stock - (gi.sold || 0) < l.qty) bad(`「${gi.name}」只剩 ${Math.max(0, gi.stock - (gi.sold || 0))} 份了`);
      result.push({ productId: gi.productId, skuId: gi.skuId, name: gi.name, skuName: gi.skuName, image: gi.image || '',
        price: originalPrices && originalPrices.get(l.productId + '|' + l.skuId) || gi.price, qty: l.qty,
        lineId: gi.productId + ':' + gi.skuId, categoryId: gi.categoryId || '', categoryName: gi.categoryName || '其他',
        inventorySource: 'group', refundedQty: 0, refundedAmount: 0 });
      continue;
    }
    p = await require('./finance').read(tx, 'products', l.productId);
    if (!p || !p.onSale || p.archived) bad('有商品已下架，请刷新菜单');
    sku = (p.skus || []).find((s) => s.id === l.skuId && !s.archived);
    if (!sku) bad('商品规格已变化，请重新选择');
    if (!ignoreChannel && (selection.fulfillment === 'dinein' && !p.dinein || selection.fulfillment === 'pickup' && !canPickup(p) || selection.fulfillment === 'courier' && !canDeliver(p))) bad('商品不支持所选交付方式');
    if (checkStock && sku.stock != null && sku.stock < l.qty) bad(sku.stock ? `「${p.name}」只剩 ${sku.stock} 份了` : `「${p.name}」卖完啦`);
    result.push({ productId: p._id, skuId: sku.id, name: p.name, skuName: sku.name, image: (p.images || [])[0] || '',
      price: originalPrices && originalPrices.get(l.productId + '|' + l.skuId) || sku.price, qty: l.qty,
      lineId: p._id + ':' + sku.id, categoryId: p.categoryId || '', categoryName: (cats.find((c) => c._id === p.categoryId) || { name: '其他' }).name,
      inventorySource: 'product', supportedFulfillments: [...(p.dinein ? ['dinein'] : []), ...(canPickup(p) ? ['pickup'] : []), ...(canDeliver(p) ? ['courier'] : [])], refundedQty: 0, refundedAmount: 0 });
  }
  return result;
}
async function groupIn(tx, groupId, active = true) {
  const g = await require('./finance').read(tx, 'groups', groupId);
  if (!g || g.archived) bad('这个团找不到了');
  if (active && groupState(g) !== 'active') bad(groupState(g) === 'upcoming' ? '还没开团，再等等哦' : '已经截团啦');
  return g;
}
async function checkoutQuote(openid, params) {
  const selection = selectionOf(params), settings = await getSettings();
  const requested = normalizeItems(params.items); let g;
  const lines = await txn(async (tx) => {
    g = selection.source === 'group' ? await groupIn(tx, params.groupId) : null;
    return snapshotLines(tx, selection, requested, g, { ignoreChannel: true });
  });
  const allowed = g ? g.allowedFulfillments || ['express'] : ['dinein', 'pickup', 'courier'];
  const policy = pricingPolicy(settings, g);
  const options = [];
  for (const fulfillment of allowed) {
    const optionSelection = { ...selection, mode: fulfillment === 'dinein' ? 'dinein' : 'takeout', fulfillment };
    const opening = rules.orderingStatus(settings, optionSelection);
    const row = { fulfillment, label: LABELS[fulfillment], available: opening.open, reason: opening.reason, fee: 0 };
    if (selection.source === 'menu' && lines.some((l) => !(l.supportedFulfillments || []).includes(fulfillment))) { row.available = false; row.reason = '有商品不支持' + LABELS[fulfillment]; }
    if (row.available && (fulfillment === 'courier' || fulfillment === 'express')) {
      const service = await providerReady(fulfillment);
      if (!service.ready) { row.available = false; row.reason = service.reason; }
      else {
        try { const addr = cleanAddress(params.address, fulfillment); row.fee = bill(lines, policy, optionSelection, addr).shippingFee; }
        catch (e) { row.available = false; row.reason = e.message; row.requiresAddress = !params.address || /地址|电话|收件人|地图/.test(e.message); }
      }
    }
    options.push(row);
  }
  const chosen = options.find((o) => o.fulfillment === selection.fulfillment);
  const isAvailable = (f) => options.some((o) => o.fulfillment === f && o.available);
  const recommendedFulfillment = selection.mode === 'dinein' && isAvailable('dinein') ? 'dinein'
    : selection.mode === 'takeout' && isAvailable('courier') ? 'courier'
    : selection.mode === 'takeout' && selection.source === 'group' && isAvailable('express') ? 'express'
    : isAvailable('pickup') ? 'pickup' : (options.find((o) => o.available) || {}).fulfillment || '';
  let address = null, amounts;
  if (selection.fulfillment === 'courier' || selection.fulfillment === 'express') {
    try { address = cleanAddress(params.address, selection.fulfillment); } catch (e) { /* 先返回可选方式，让顾客填地址。 */ }
  }
  let quoteToken = '', quoteExpireAt = 0;
  if (chosen && chosen.available && (address || ['dinein', 'pickup'].includes(selection.fulfillment))) {
    amounts = bill(lines, policy, selection, address);
    const issuedAt = now(); quoteToken = signQuote(selection, g ? g._id : '', amounts, issuedAt); quoteExpireAt = issuedAt + QUOTE_TTL_MS;
  } else amounts = bill(lines, policy, { ...selection, fulfillment: 'pickup' }, null);
  return { ...selection, ...amounts, quoteToken, quoteExpireAt, options, recommendedFulfillment, available: !!(chosen && chosen.available), reason: chosen && chosen.reason || '该团未开放此方式',
    pricingPolicy: policy, pickupStartAt: g && g.pickupStartAt || 0, pickupEndAt: g && g.pickupEndAt || 0,
    fulfillmentNote: selection.fulfillment === 'pickup' || selection.fulfillment === 'dinein'
      ? g ? '请按团约定时间到店，过期请联系店铺' : '到店地址：' + settings.address
      : selection.fulfillment === 'courier' ? '商品备好后同城配送，按后台距离阶梯收费' : settings.mailNote,
    shipAt: g && g.shipAt || 0 };
}
/** 这批数量是何时从库存里占用的：撤销改单暂占取改单时间，其余取下单时间。 */
async function reservationTime(tx, order, lines) {
  if (order.pendingChangeId) {
    const c = await require('./finance').read(tx, 'order_changes', order.pendingChangeId);
    if (c && c.status === 'awaiting_payment' && JSON.stringify(c.reservedItems || []) === JSON.stringify(lines)) return c.createdAt || 0;
  }
  return order.createdAt || 0;
}
async function adjustStock(tx, order, lines, direction) {
  const selection = orderShape(order); const sign = direction === 'reserve' ? -1 : 1;
  if (selection.source === 'group') {
    const g = await require('./finance').read(tx, 'groups', order.groupId); if (!g) bad('原团库存不存在，需要核对');
    const items = g.items.map((x) => ({ ...x }));
    for (const l of lines) {
      const gi = items.find((x) => x.productId === l.productId && x.skuId === l.skuId); if (!gi) bad('原团商品库存不存在，需要核对');
      if (direction === 'reserve' && gi.stock != null && gi.stock - (gi.sold || 0) < l.qty) bad('团购剩余数量不足');
      gi.sold = Math.max(0, (gi.sold || 0) - sign * l.qty);
    }
    await tx.collection('groups').doc(g._id).update({ data: { items } }); return;
  }
  const ids = [...new Set(lines.map((l) => l.productId))];
  const reservedAt = direction === 'return' ? await reservationTime(tx, order, lines) : 0;
  for (const id of ids) {
    const p = await require('./finance').read(tx, 'products', id); if (!p) bad('原商品库存不存在，需要核对');
    const skus = p.skus.map((s) => ({ ...s }));
    for (const l of lines.filter((x) => x.productId === id)) {
      const s = skus.find((x) => x.id === l.skuId); if (!s) bad('原规格库存不存在，需要核对');
      if (s.stock == null) continue;
      // 每日补货已把库存重置为当天出炉数：补货前占用的数量属于旧批次，返还时不再叠加到今天。
      if (direction === 'return' && s.dailyStock != null && s.restockedAt && reservedAt && reservedAt < s.restockedAt) continue;
      if (direction === 'reserve' && s.stock < l.qty) bad('商品库存不足');
      s.stock += sign * l.qty;
    }
    await tx.collection('products').doc(id).update({ data: { skus } });
  }
}
async function createOrder(openid, params) {
  if (pay.unavailable()) bad('小店暂未开通在线收款，请到店付款');
  const selection = selectionOf(params), settings = await getSettings(); rules.assertOrderingOpen(settings, selection);
  const requested = normalizeItems(params.items); let addr = null, table = null;
  if (selection.fulfillment === 'courier' || selection.fulfillment === 'express') {
    addr = cleanAddress(params.address, selection.fulfillment);
    const service = await providerReady(selection.fulfillment); if (!service.ready) bad(service.reason || '配送接口尚未配置');
  }
  if (selection.source === 'menu' && selection.fulfillment === 'dinein') {
    table = await getDoc('tables', params.tableId); if (!table || table.deleted) bad('请先扫桌上的二维码');
  }
  if (selection.source === 'menu' && selection.fulfillment === 'pickup' && isHM(params.pickupTime)) {
    const toM = (v) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
    if (toM(params.pickupTime) < toM(cnHM()) - 10) bad('这个时间已经过了，换个晚一点的时间吧');
  }
  const orderNo = params.requestId ? 'O' + crypto.createHash('sha256').update(openid + ':' + str(params.requestId, 100)).digest('hex').slice(0, 28) : newOrderNo();
  const signature = JSON.stringify({ selection, requested, addr, tableId: params.tableId, groupId: params.groupId, remark: params.remark });
  try { return await placeOrder(openid, params, { selection, settings, requested, addr, table, orderNo, signature }); }
  catch (e) {
    if (!e.quoteProblem) throw e;
    const quote = await checkoutQuote(openid, params);
    throw Object.assign(new BizError(QUOTE_MESSAGES[e.quoteProblem], 'QUOTE_CHANGED'), { data: { reason: e.quoteProblem, quote } });
  }
}
async function placeOrder(openid, params, { selection, settings, requested, addr, table, orderNo, signature }) {
  return txn(async (tx) => {
    const existing = await require('./finance').read(tx, 'orders', orderNo);
    if (existing) { if (existing.requestSignature !== signature) bad('同一次下单请求内容不一致'); return stripOrder(existing); }
    const group = selection.source === 'group' ? await groupIn(tx, params.groupId) : null;
    if (group && !(group.allowedFulfillments || ['express']).includes(selection.fulfillment)) bad('该团未开放此交付方式');
    if (group && ['pickup', 'dinein'].includes(selection.fulfillment) && (!group.pickupStartAt || !group.pickupEndAt || group.pickupEndAt < now())) bad('该团领取时间尚未配置或已过期');
    const lines = await snapshotLines(tx, selection, requested, group);
    const policy = pricingPolicy(settings, group); const amounts = bill(lines, policy, selection, addr);
    // 顾客确认过的金额与重算不一致、过期或缺失时不建单不付款，返回新报价让顾客确认。
    const problem = quoteTokenProblem(params.quoteToken, selection, group ? group._id : '', amounts);
    if (problem) throw Object.assign(new BizError(QUOTE_MESSAGES[problem], 'QUOTE_CHANGED'), { quoteProblem: problem });
    const doc = { schemaVersion: 3, version: 0, orderNo, openid, ...selection, channel: selection.source,
      groupId: group ? group._id : '', groupTitle: group ? group.title : '', shipNote: group ? group.shipNote || '' : '',
      tableId: table ? table._id : '', tableName: table ? table.name : '', status: 'unpaid', ...amounts, pricingPolicy: policy,
      address: addr, remark: str(params.remark, 200), pickupNo: '', pickupTime: isHM(params.pickupTime) ? params.pickupTime : '',
      pickupPhone: str(params.pickupPhone, 20).replace(/[^\d+\- ]/g, ''), pickupStartAt: group && group.pickupStartAt || 0, pickupEndAt: group && group.pickupEndAt || 0,
      shipAt: group && group.shipAt || 0, preparationStatus: 'queued', paidAmount: 0, refundAmount: 0,
      shippingRefundedAmount: 0, createdAt: now(), expireAt: now() + shop.UNPAID_TIMEOUT_MIN * 60e3, currentPaymentId: orderNo,
      paymentIds: [orderNo], requestSignature: signature };
    await adjustStock(tx, doc, lines, 'reserve');
    if (group) {
      const latest = await require('./finance').read(tx, 'groups', group._id);
      await tx.collection('groups').doc(group._id).update({ data: { joined: (latest.joined || 0) + 1 } });
    }
    await tx.collection('orders').doc(orderNo).set({ data: doc });
    await require('./finance').ensurePayment(tx, { id: orderNo, openid, amount: doc.total, purpose: 'order', targetId: orderNo,
      orderId: orderNo, expireAt: doc.expireAt, title: '十一的面包-' + lines[0].name });
    return stripOrder({ _id: orderNo, ...doc });
  });
}
async function releaseStock(tx, order) {
  if (order.stockReturned) return;
  await adjustStock(tx, order, order.items.map((l) => ({ ...l, qty: l.qty - (l.refundedQty || 0) })).filter((l) => l.qty > 0), 'return');
  if (orderShape(order).source === 'group') {
    const g = await require('./finance').read(tx, 'groups', order.groupId);
    await tx.collection('groups').doc(g._id).update({ data: { joined: Math.max(0, (g.joined || 0) - 1) } });
  }
}
async function cancelUnpaid(orderNo, reason, expectedPaymentId) {
  return txn(async (tx) => {
    const o = await require('./finance').read(tx, 'orders', orderNo); if (!o || o.status !== 'unpaid') return false;
    if (expectedPaymentId && (o.currentPaymentId || o.orderNo) !== expectedPaymentId) bad('付款方式已变化，请重新核对后操作');
    const p = await require('./finance').read(tx, 'payments', o.currentPaymentId || o.orderNo);
    if (p && (p.status === 'paid' || p.status === 'balance_reserved')) bad('付款处理中，请稍后确认');
    await releaseStock(tx, o);
    await tx.collection('orders').doc(orderNo).update({ data: { status: 'cancelled', stockReturned: true, cancelReason: reason, finishedAt: now() } });
    if (p) await tx.collection('payments').doc(p._id).update({ data: { status: 'cancelled' } }); return true;
  });
}
async function markPaid(orderNo, transactionId) {
  const o = await getDoc('orders', orderNo); if (!o) return false;
  const p = await txn((tx) => require('./finance').ensureLegacyPayment(tx, o));
  return require('./finance').markPaymentPaid(o.currentPaymentId || p._id, transactionId || 'MOCK');
}
const verifyAndMarkPaid = (id) => require('./finance').verifyPayment(id);
const payOrder = (openid, params, ctx) => require('./finance').payOrder(openid, params, ctx);
async function confirmPay(openid, { id }) {
  const o = await getDoc('orders', id); if (!o || o.openid !== openid) bad('订单不存在');
  if (o.status === 'unpaid' && !pay.isMock()) await verifyAndMarkPaid(o.currentPaymentId || o.orderNo);
  return orderDetail(openid, { id });
}
async function cancelOrder(openid, { id }) {
  const o = await getDoc('orders', id); if (!o || o.openid !== openid) bad('订单不存在');
  if (o.status !== 'unpaid') bad('已付款的订单请联系店家处理');
  const p = await getDoc('payments', o.currentPaymentId || o.orderNo);
  if (p && p.status === 'balance_reserved') { await require('./finance').markPaymentPaid(p._id, 'BALANCE'); bad('这单已经付款成功了'); }
  if (!pay.isMock() && (!p || p.method === 'wechat')) {
    const q = await pay.query(o.currentPaymentId || o.orderNo);
    if (q.paid) { await verifyAndMarkPaid(o.currentPaymentId || o.orderNo); bad('这单已经付款成功了'); }
    await pay.close(o.currentPaymentId || o.orderNo);
  }
  await cancelUnpaid(id, 'user', o.currentPaymentId || o.orderNo); return { ok: true };
}
async function confirmReceive(openid, { id }) {
  return txn(async (tx) => {
    const o = await require('./finance').read(tx, 'orders', id); if (!o || o.openid !== openid) bad('订单不存在');
    if (o.status !== 'shipped' || hasFinancialLock(o) || o.paidAfterCancel) bad('订单状态不支持确认收货');
    await tx.collection('orders').doc(id).update({ data: { status: 'completed', finishedAt: now() } }); return { ok: true };
  });
}
function stripOrder(order) {
  const o = orderShape(order); const { openid, transactionId, requestSignature, ...rest } = o;
  return { ...rest, mock: !!o.mock || transactionId === 'MOCK', paidAmount: o.paidAmount || (PAID_STATES.includes(o.status) || o.status === 'refunded' ? o.total : 0),
    netPaidAmount: Math.max(0, (o.paidAmount || (PAID_STATES.includes(o.status) || o.status === 'refunded' ? o.total : 0)) - (o.refundAmount || 0)) };
}
async function enrichOrder(o) { return { ...stripOrder(o), ...await require('./finance').orderFinance(o) }; }
async function orderDetail(openid, { id }) {
  const o = await getDoc('orders', id); if (!o || o.openid !== openid) bad('订单不存在'); return enrichOrder(o);
}
const TAB_FILTERS = { all: {}, unpaid: { status: 'unpaid' }, ongoing: { status: _.in(['paid', 'shipped']) }, done: { status: _.in(['completed', 'cancelled', 'refunded']) } };
async function myOrders(openid, { tab = 'all', page = 0 }) {
  // 归档条件放进查询：先分页再过滤会让某页不足 20 条，前端误判「没有更多」。
  const r = await C('orders').where({ openid, archived: _.neq(true), ...(TAB_FILTERS[tab] || {}) }).orderBy('createdAt', 'desc').orderBy('_id', 'desc')
    .skip(Math.max(0, int(page)) * 20).limit(20).get();
  return r.data.map(stripOrder);
}
async function quoteSend(openid, params) {
  const s = await getSettings(); const q = pricing.quoteDelivery({ goods: Math.max(0, int(params.goods)), lat: params.lat, lng: params.lng, settings: s });
  if (!q.available || !q.inRange || !s.deliveryOpen) return { mode: 'unavailable', available: false, fee: 0, distanceM: q.distanceM || 0,
    maxM: s.deliveryMaxM, note: '跑腿范围外请到店自取；邮寄仅用于团购' };
  return { mode: 'local', available: true, fee: q.fee, distanceM: q.distanceM, maxM: q.maxM, note: s.deliveryNote, originalFee: q.originalFee, waived: q.waived };
}
const AUTO_COMPLETE_MS = 10 * 24 * 3600e3;
const EXPIRE_RETRY_MS = 5 * 60e3;
async function expireJob() {
  // 按到期先后取；查单失败的单 5 分钟后再试，不让同一批单每轮堵在最前面。
  const due = _.or([{ expireRetryAt: _.exists(false) }, { expireRetryAt: _.lte(now()) }]);
  const expired = await C('orders').where(_.and([{ status: 'unpaid', expireAt: _.lt(now()) }, due])).orderBy('expireAt', 'asc').orderBy('_id', 'asc').limit(30).get();
  let cancelled = 0;
  for (const o of expired.data) {
    try {
      const p = await getDoc('payments', o.currentPaymentId || o.orderNo);
      if (p && p.status === 'balance_reserved') { await require('./finance').markPaymentPaid(p._id, 'BALANCE'); continue; }
      if (!pay.isMock() && (!p || p.method === 'wechat')) {
        const q = await pay.query(o.currentPaymentId || o.orderNo);
        if (q.paid) { await verifyAndMarkPaid(o.currentPaymentId || o.orderNo); continue; }
        await pay.close(o.currentPaymentId || o.orderNo);
      }
      if (await cancelUnpaid(o._id, 'timeout', o.currentPaymentId || o.orderNo)) cancelled++;
    } catch (e) {
      // 保留原库存占用，等待下一次查单。
      await C('orders').doc(o._id).update({ data: { expireRetryAt: now() + EXPIRE_RETRY_MS, expireCheckError: str(e.message, 200) } }).catch(() => {});
    }
  }
  return { cancelled, autoCompleted: await autoCompleteJob() };
}
/** 发货满 10 天自动确认收货：每单在事务内重读，只在仍是 shipped 且没有任何资金锁时完成。 */
async function autoCompleteJob() {
  const shipped = await C('orders').where({ status: 'shipped', shippedAt: _.lt(now() - AUTO_COMPLETE_MS) }).orderBy('shippedAt', 'asc').orderBy('_id', 'asc').limit(100).get();
  let autoCompleted = 0;
  for (const o of shipped.data) {
    const done = await txn(async (tx) => {
      const cur = await require('./finance').read(tx, 'orders', o._id);
      if (!cur || cur.status !== 'shipped' || !(cur.shippedAt < now() - AUTO_COMPLETE_MS) || hasFinancialLock(cur) || cur.paidAfterCancel) return false;
      await tx.collection('orders').doc(o._id).update({ data: { status: 'completed', finishedAt: now(), autoCompleted: true } }); return true;
    }).catch(() => false);
    if (done) autoCompleted++;
  }
  return autoCompleted;
}
module.exports = { PAID_STATES, LABELS, QUOTE_TTL_MS, orderShape, selectionOf, cleanAddress, normalizeItems, pricingPolicy, bill,
  snapshotLines, groupIn, adjustStock, createOrder, checkoutQuote, quoteSend, cancelUnpaid, releaseStock, markPaid,
  verifyAndMarkPaid, payOrder, confirmPay, cancelOrder, confirmReceive, myOrders, orderDetail, stripOrder, enrichOrder,
  expireJob, shippingFeeOf, cnDayStart, getAll };
