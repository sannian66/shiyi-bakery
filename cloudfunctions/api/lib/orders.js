// 下单 / 取消 / 付款确认 / 订单查询 / 超时处理
const crypto = require('crypto');
const { C, _, bad, now, txn, cnDate, cnHM, isHM, cnDayStart, getDoc, getAll, getSettings, str, int } = require('./common');
const { groupState, canPickup } = require('./catalog');
const pay = require('./pay');
const shop = require('../shop.config');

const PAID_STATES = ['paid', 'shipped', 'completed'];
const AUTO_COMPLETE_DAYS = 10;

function newOrderNo() {
  const d = new Date(now() + 8 * 3600e3).toISOString().replace(/\D/g, '').slice(2, 14); // yyMMddHHmmss
  return d + crypto.randomInt(100000, 999999);
}

function cleanAddress(a) {
  if (!a) bad('请填写收货地址');
  const addr = {
    name: str(a.userName || a.name, 20),
    phone: str(a.telNumber || a.phone, 20),
    province: str(a.provinceName || a.province, 20),
    city: str(a.cityName || a.city, 20),
    district: str(a.countyName || a.district, 20),
    detail: str(a.detailInfo || a.detail, 120),
  };
  if (!addr.name || !addr.phone || !addr.detail) bad('收货地址不完整');
  return addr;
}

function shippingFeeOf(goods, settings, freeShipping) {
  if (freeShipping) return 0;
  if (settings.freeShippingOver > 0 && goods >= settings.freeShippingOver) return 0;
  return settings.shippingFee;
}

/** 合并同 SKU，校验数量 */
function normalizeItems(items) {
  if (!Array.isArray(items) || !items.length) bad('购物车是空的');
  const map = new Map();
  for (const it of items) {
    const qty = int(it.qty);
    if (qty < 1 || qty > 99) bad('数量不对');
    const key = `${str(it.productId, 64)}|${str(it.skuId, 32)}`;
    map.set(key, (map.get(key) || 0) + qty);
  }
  if (map.size > 50) bad('一次买太多啦');
  return [...map].map(([k, qty]) => { const [productId, skuId] = k.split('|'); return { productId, skuId, qty }; });
}

/** 到店自取时顾客填的「几点来拿」，只接受 HH:mm，其它一律当作「尽快」 */
const cleanPickupTime = (v) => (isHM(v) ? String(v) : '');
const hmToMin = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
const PICKUP_GRACE_MIN = 10; // 顾客选好时间到点「付款」之间会过去一会儿，刚过几分钟的时间不算「已经过了」
const cleanPhone = (v) => str(v, 20).replace(/[^\d+\- ]/g, '');

async function createOrder(openid, { type, items, tableId, groupId, address, remark, pickupTime, pickupPhone }) {
  if (!['dinein', 'pickup', 'mail', 'group'].includes(type)) bad('订单类型不对');
  if (pay.unavailable()) bad('小店暂未开通在线收款，请到店付款');
  const settings = await getSettings();
  const lines = normalizeItems(items);
  const t = now();

  let table = null, addr = null;
  if (type === 'dinein') {
    if (!settings.dineinOpen) bad('堂食暂停接单啦');
    table = await getDoc('tables', tableId);
    if (!table || table.deleted) bad('请先扫桌上的二维码');
  } else if (type === 'pickup') {
    if (!settings.pickupOpen) bad('自取暂停接单啦');
    // 只能约当天、且还没过去的时间（下午 3 点下单不能选「上午 10 点来拿」）
    const pt = cleanPickupTime(pickupTime);
    if (pt && hmToMin(pt) < hmToMin(cnHM(t)) - PICKUP_GRACE_MIN) bad('这个时间已经过了，换个晚一点的时间吧');
  } else {
    if (type === 'mail' && !settings.mailOpen) bad('邮寄暂停接单啦');
    addr = cleanAddress(address);
  }

  const orderNo = newOrderNo();
  const order = await txn(async (tx) => {
    const snap = [];
    let freeShipping = false, group = null;

    if (type === 'group') {
      group = (await tx.collection('groups').doc(String(groupId)).get().catch(() => ({}))).data;
      if (!group) bad('这个团找不到了');
      const st = groupState(group, t);
      if (st === 'upcoming') bad('还没开团，再等等哦');
      if (st === 'ended') bad('已经截团啦');
      const gItems = group.items.map((x) => ({ ...x }));
      for (const l of lines) {
        const gi = gItems.find((x) => x.skuId === l.skuId && x.productId === l.productId);
        if (!gi) bad('团里没有这个商品');
        if (gi.stock != null && gi.stock - (gi.sold || 0) < l.qty) bad(`「${gi.name}」只剩 ${Math.max(0, gi.stock - (gi.sold || 0))} 份了`);
        gi.sold = (gi.sold || 0) + l.qty;
        snap.push({ productId: gi.productId, skuId: gi.skuId, name: gi.name, skuName: gi.skuName, image: gi.image || '', price: gi.price, qty: l.qty });
      }
      freeShipping = !!group.freeShipping;
      await tx.collection('groups').doc(group._id).update({ data: { items: gItems, joined: (group.joined || 0) + 1 } });
    } else {
      const byProduct = new Map();
      for (const l of lines) (byProduct.get(l.productId) || byProduct.set(l.productId, []).get(l.productId)).push(l);
      for (const [pid, ls] of byProduct) {
        const p = (await tx.collection('products').doc(pid).get().catch(() => ({}))).data;
        if (!p || !p.onSale) bad('有商品已下架，请刷新菜单');
        if (type === 'dinein' && !p.dinein) bad(`「${p.name}」不支持堂食`);
        if (type === 'pickup' && !canPickup(p)) bad(`「${p.name}」不支持自取`);
        if (type === 'mail' && !p.mail) bad(`「${p.name}」不支持邮寄`);
        const skus = p.skus.map((s) => ({ ...s }));
        for (const l of ls) {
          const sku = skus.find((s) => s.id === l.skuId);
          if (!sku) bad(`「${p.name}」规格有变动，请重新选择`);
          if (sku.stock != null) {
            if (sku.stock < l.qty) bad(sku.stock > 0 ? `「${p.name}」只剩 ${sku.stock} 份了` : `「${p.name}」卖完啦`);
            sku.stock -= l.qty;
          }
          snap.push({ productId: p._id, skuId: sku.id, name: p.name, skuName: sku.name, image: (p.images || [])[0] || '', price: sku.price, qty: l.qty });
        }
        if (skus.some((s, i) => s.stock !== p.skus[i].stock)) await tx.collection('products').doc(pid).update({ data: { skus } });
      }
    }

    const goods = snap.reduce((s, l) => s + l.price * l.qty, 0);
    const fee = type === 'dinein' || type === 'pickup' ? 0 : shippingFeeOf(goods, settings, freeShipping);
    const doc = {
      orderNo, openid, type, status: 'unpaid',
      tableId: table ? table._id : '', tableName: table ? table.name : '',
      groupId: group ? group._id : '', groupTitle: group ? group.title : '', shipNote: group ? group.shipNote || '' : '',
      items: snap, goodsAmount: goods, shippingFee: fee, total: goods + fee,
      address: addr, remark: str(remark, 100), pickupNo: '',
      // 到店自取：顾客填的到店时间（空 = 尽快）和联系电话（选填）
      pickupTime: type === 'pickup' ? cleanPickupTime(pickupTime) : '',
      pickupPhone: type === 'pickup' ? cleanPhone(pickupPhone) : '',
      createdAt: t, expireAt: t + shop.UNPAID_TIMEOUT_MIN * 60e3,
    };
    await tx.collection('orders').doc(orderNo).set({ data: doc });
    return { _id: orderNo, ...doc };
  });
  return order;
}

/** 把库存/团量退回去（取消未付款订单时；整单退款且店员选了「库存还回去」时） */
async function releaseStock(tx, order) {
  if (order.type === 'group') {
    const g = (await tx.collection('groups').doc(order.groupId).get().catch(() => ({}))).data;
    if (!g) return;
    const items = g.items.map((x) => {
      const l = order.items.find((i) => i.skuId === x.skuId && i.productId === x.productId);
      return l ? { ...x, sold: Math.max(0, (x.sold || 0) - l.qty) } : x;
    });
    await tx.collection('groups').doc(g._id).update({ data: { items, joined: Math.max(0, (g.joined || 0) - 1) } });
    return;
  }
  const pids = [...new Set(order.items.map((i) => i.productId))];
  for (const pid of pids) {
    const p = (await tx.collection('products').doc(pid).get().catch(() => ({}))).data;
    if (!p) continue;
    let changed = false;
    const skus = p.skus.map((s) => {
      if (s.stock == null) return s;
      const back = order.items.filter((i) => i.productId === pid && i.skuId === s.id).reduce((n, i) => n + i.qty, 0);
      if (!back) return s;
      changed = true;
      return { ...s, stock: s.stock + back };
    });
    if (changed) await tx.collection('products').doc(pid).update({ data: { skus } });
  }
}

async function cancelUnpaid(orderNo, reason) {
  return txn(async (tx) => {
    const o = (await tx.collection('orders').doc(orderNo).get().catch(() => ({}))).data;
    if (!o || o.status !== 'unpaid') return false;
    await releaseStock(tx, o);
    await tx.collection('orders').doc(orderNo).update({ data: { status: 'cancelled', cancelReason: reason, finishedAt: now() } });
    return true;
  });
}

/** 支付成功入账（幂等）。堂食和自取订单分配当日取餐号（两者共用一个序号，不会重号） */
async function markPaid(orderNo, transactionId) {
  return txn(async (tx) => {
    const o = (await tx.collection('orders').doc(orderNo).get().catch(() => ({}))).data;
    if (!o) return false;
    if (o.status !== 'unpaid' && o.status !== 'cancelled') return false; // 已处理过
    const data = { status: 'paid', paidAt: now(), transactionId: transactionId || '' };
    if (o.status === 'cancelled') data.paidAfterCancel = true; // 极端情况：超时取消后又付款成功，提醒店员核对库存
    if (o.type === 'dinein' || o.type === 'pickup') {
      const key = 'pickup-' + cnDate();
      const c = (await tx.collection('counters').doc(key).get().catch(() => ({}))).data;
      const seq = (c ? c.seq : 0) + 1;
      await tx.collection('counters').doc(key).set({ data: { seq } });
      data.pickupNo = String(seq).padStart(3, '0');
    }
    await tx.collection('orders').doc(orderNo).update({ data });
    return true;
  });
}

/** 支付回调：查单确认后入账 */
async function verifyAndMarkPaid(orderNo) {
  if (!orderNo || pay.isMock()) return { ok: false };
  const r = await pay.query(orderNo);
  if (!r.paid) return { ok: false, state: r.state };
  await markPaid(orderNo, r.transactionId);
  return { ok: true };
}

// ---------- 顾客接口 ----------
async function payOrder(openid, { id }, ctx) {
  const o = await getDoc('orders', id);
  if (!o || o.openid !== openid) bad('订单不存在');
  if (o.status !== 'unpaid') bad('订单已支付或已关闭');
  if (o.expireAt < now() + 10e3) { await cancelUnpaid(o.orderNo, 'timeout'); bad('订单已超时，请重新下单'); }
  if (pay.isMock()) {
    await markPaid(o.orderNo, 'MOCK');
    return { mock: true };
  }
  const payment = await pay.unifiedOrder(o, openid, ctx);
  return { payment };
}

async function confirmPay(openid, { id }) {
  const o = await getDoc('orders', id);
  if (!o || o.openid !== openid) bad('订单不存在');
  if (o.status === 'unpaid' && !pay.isMock()) {
    const r = await pay.query(o.orderNo);
    if (r.paid) await markPaid(o.orderNo, r.transactionId);
  }
  return orderDetail(openid, { id });
}

async function cancelOrder(openid, { id }) {
  const o = await getDoc('orders', id);
  if (!o || o.openid !== openid) bad('订单不存在');
  if (o.status !== 'unpaid') bad('已付款的订单请联系店家处理');
  if (!pay.isMock()) {
    const r = await pay.query(o.orderNo);
    if (r.paid) { await markPaid(o.orderNo, r.transactionId); bad('这单已经付款成功了'); }
    await pay.close(o.orderNo);
  }
  await cancelUnpaid(o.orderNo, 'user');
  return { ok: true };
}

async function confirmReceive(openid, { id }) {
  const o = await getDoc('orders', id);
  if (!o || o.openid !== openid) bad('订单不存在');
  if (o.status !== 'shipped') bad('订单状态不对');
  await C('orders').doc(id).update({ data: { status: 'completed', finishedAt: now() } });
  return { ok: true };
}

const TAB_FILTERS = {
  all: {},
  unpaid: { status: 'unpaid' },
  ongoing: { status: _.in(['paid', 'shipped']) },
  done: { status: _.in(['completed', 'cancelled', 'refunded']) },
};

async function myOrders(openid, { tab = 'all', page = 0 }) {
  const where = { openid, ...(TAB_FILTERS[tab] || {}) };
  const r = await C('orders').where(where).orderBy('createdAt', 'desc').skip(int(page) * 20).limit(20).get();
  return r.data.map(stripOrder);
}

async function orderDetail(openid, { id }) {
  const o = await getDoc('orders', id);
  if (!o || o.openid !== openid) bad('订单不存在');
  return stripOrder(o);
}

function stripOrder(o) {
  const { openid, transactionId, ...rest } = o;
  return { ...rest, mock: transactionId === 'MOCK' }; // 支付流水号不外传，只告诉页面这是不是模拟支付的测试单
}

// ---------- 定时任务 ----------
async function expireJob() {
  const t = now();
  const expired = await C('orders').where({ status: 'unpaid', expireAt: _.lt(t) }).limit(100).get();
  let cancelled = 0;
  for (const o of expired.data) {
    try {
      if (!pay.isMock()) {
        const r = await pay.query(o.orderNo);
        if (r.paid) { await markPaid(o.orderNo, r.transactionId); continue; }
        await pay.close(o.orderNo);
      }
      if (await cancelUnpaid(o.orderNo, 'timeout')) cancelled++;
    } catch (e) {
      console.error('expire fail', o.orderNo, e);
    }
  }
  // 已发货超过 N 天自动确认收货
  const r = await C('orders').where({ status: 'shipped', shippedAt: _.lt(t - AUTO_COMPLETE_DAYS * 24 * 3600e3) })
    .update({ data: { status: 'completed', finishedAt: t, autoCompleted: true } });
  return { cancelled, autoCompleted: r.stats ? r.stats.updated : 0 };
}

module.exports = {
  PAID_STATES, createOrder, cancelUnpaid, releaseStock, markPaid, verifyAndMarkPaid, payOrder, confirmPay, cancelOrder, confirmReceive,
  myOrders, orderDetail, expireJob, stripOrder, shippingFeeOf, cnDayStart, getAll,
};
