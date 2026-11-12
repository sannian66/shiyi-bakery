// 店员 / 订单处理 / 统计 / 桌码 / 设置
const crypto = require('crypto');
const { cloud, C, _, bad, now, cnDayStart, getDoc, getAll, getSettings, cleanSettings, str, int } = require('./common');
const { PAID_STATES, stripOrder } = require('./orders');
const pay = require('./pay');
const shop = require('../shop.config');

// ---------- 身份 ----------
async function login(openid) {
  let u = await getDoc('users', openid);
  if (!u) {
    u = { role: 'customer', createdAt: now() };
    await C('users').doc(openid).set({ data: u });
  }
  const settings = await getSettings();
  return { isAdmin: u.role === 'admin', settings, mockPay: pay.isMock() };
}

async function joinAdmin(openid, { code, nickname }) {
  if (str(code, 32) !== String(shop.ADMIN_INVITE_CODE)) bad('邀请码不对');
  await C('users').doc(openid).set({ data: { role: 'admin', nickname: str(nickname, 20) || '店员', createdAt: now() } });
  return { isAdmin: true };
}

async function isAdmin(openid) {
  const u = await getDoc('users', openid);
  return !!u && u.role === 'admin';
}

async function staff(openid) {
  const list = await getAll(C('users').where({ role: 'admin' }));
  return list.map((u) => ({ _id: u._id, nickname: u.nickname || '店员', me: u._id === openid, createdAt: u.createdAt }));
}
async function removeStaff(openid, { id }) {
  const list = await getAll(C('users').where({ role: 'admin' }));
  if (list.length <= 1) bad('至少要保留一个管理员');
  await C('users').doc(id).update({ data: { role: 'customer' } });
  return { ok: true };
}
async function renameStaff(openid, { nickname }) {
  await C('users').doc(openid).update({ data: { nickname: str(nickname, 20) || '店员' } });
  return { ok: true };
}

// ---------- 统计 ----------
async function dashboard() {
  const start = cnDayStart();
  const [todayOrders, dinein, ship, unpaid] = await Promise.all([
    getAll(C('orders').where({ paidAt: _.gte(start), status: _.in([...PAID_STATES, 'refunded']) }), 500),
    C('orders').where({ type: 'dinein', status: 'paid' }).count(),
    C('orders').where({ type: _.in(['mail', 'group']), status: 'paid' }).count(),
    C('orders').where({ status: 'unpaid' }).count(),
  ]);
  const income = todayOrders.reduce((s, o) => s + o.total - (o.refundAmount || 0), 0);
  return {
    todayCount: todayOrders.length,
    todayIncome: income,
    pendingDinein: dinein.total,
    pendingShip: ship.total,
    unpaid: unpaid.total,
    mockPay: pay.isMock(),
  };
}

// ---------- 订单 ----------
const ADMIN_TABS = {
  dinein: { type: 'dinein', status: 'paid' },           // 待出餐
  ship: { type: _.in(['mail', 'group']), status: 'paid' }, // 待发货
  shipped: { status: 'shipped' },
  done: { status: _.in(['completed', 'refunded']) },
  all: { status: _.neq('unpaid') },
};

async function adminOrders({ tab = 'dinein', page = 0, groupId, since }) {
  const where = { ...(ADMIN_TABS[tab] || ADMIN_TABS.all) };
  if (groupId) where.groupId = groupId;
  if (since) where.paidAt = _.gt(int(since));
  const asc = tab === 'dinein' || tab === 'ship'; // 待处理按先来后到
  const r = await C('orders').where(where).orderBy(asc ? 'paidAt' : 'createdAt', asc ? 'asc' : 'desc').skip(int(page) * 20).limit(20).get();
  return r.data.map(stripOrder);
}

async function adminOrder({ id }) {
  const o = await getDoc('orders', id);
  if (!o) bad('订单不存在');
  return stripOrder(o);
}

// 删除订单：只允许删已经结束的单（未付款/已取消/已完成/已退款），
// 还在「待出餐 / 待发货 / 已发货」的单必须先处理完，避免把正在进行的生意删掉。
const DELETABLE = ['unpaid', 'cancelled', 'completed', 'refunded'];
async function deleteOrder({ id }) {
  const o = await getDoc('orders', id);
  if (!o) bad('订单不存在');
  if (!DELETABLE.includes(o.status)) bad('这单还没处理完，先出餐或发货，再删除');
  await C('orders').doc(id).remove();
  return { ok: true };
}

async function serveOrder({ id }) {
  const o = await getDoc('orders', id);
  if (!o || o.type !== 'dinein' || o.status !== 'paid') bad('订单状态不对');
  await C('orders').doc(id).update({ data: { status: 'completed', finishedAt: now() } });
  return { ok: true };
}

async function shipOrder({ id, expressCompany, expressNo }) {
  const o = await getDoc('orders', id);
  if (!o || o.type === 'dinein' || !['paid', 'shipped'].includes(o.status)) bad('订单状态不对');
  const no = str(expressNo, 40);
  if (!no) bad('请填写快递单号');
  await C('orders').doc(id).update({
    data: { status: 'shipped', expressCompany: str(expressCompany, 20) || '顺丰速运', expressNo: no, shippedAt: o.shippedAt || now() },
  });
  return { ok: true };
}

async function completeOrder({ id }) {
  const o = await getDoc('orders', id);
  if (!o || !['paid', 'shipped'].includes(o.status)) bad('订单状态不对');
  await C('orders').doc(id).update({ data: { status: 'completed', finishedAt: now() } });
  return { ok: true };
}

async function refundOrder(openid, { id, amount, reason }) {
  const o = await getDoc('orders', id);
  if (!o || !PAID_STATES.includes(o.status)) bad('只有已付款的订单可以退款');
  if (o.refundAmount) bad('这单已经退过款了');
  const amt = amount == null || amount === '' ? o.total : int(amount);
  if (amt < 1 || amt > o.total) bad('退款金额不对');
  const refundNo = 'R' + o.orderNo;
  if (!pay.isMock() && o.transactionId !== 'MOCK') {
    await pay.refund({ orderNo: o.orderNo, refundNo, total: o.total, amount: amt, reason: str(reason, 80) });
  }
  const full = amt === o.total;
  await C('orders').doc(id).update({
    data: {
      refundNo, refundAmount: amt, refundReason: str(reason, 80), refundBy: openid, refundAt: now(),
      ...(full ? { status: 'refunded', finishedAt: now() } : {}),
    },
  });
  return { ok: true, full };
}

/** 开团汇总：备货清单 + 发货名单 */
async function groupSummary({ id }) {
  const g = await getDoc('groups', id);
  if (!g) bad('团不存在');
  const orders = await getAll(C('orders').where({ groupId: id, status: _.in(PAID_STATES) }).orderBy('paidAt', 'asc'), 2000);
  const totals = new Map();
  for (const o of orders) for (const i of o.items) {
    const k = `${i.name}｜${i.skuName}`;
    totals.set(k, (totals.get(k) || 0) + i.qty);
  }
  return {
    title: g.title,
    orderCount: orders.length,
    income: orders.reduce((s, o) => s + o.total, 0),
    unshipped: orders.filter((o) => o.status === 'paid').length,
    bake: [...totals].map(([name, qty]) => ({ name, qty })),
    orders: orders.map(stripOrder),
  };
}

// ---------- 桌码 ----------
async function tableQrcode({ id }) {
  const t = await getDoc('tables', id);
  if (!t) bad('桌台不存在');
  const r = await cloud.openapi.wxacode.getUnlimited({
    scene: `t=${id}`,
    page: 'pages/menu/menu',
    checkPath: false,
    envVersion: shop.QRCODE_ENV,
    width: 600,
    lineColor: { r: 47, g: 42, b: 38 },
  });
  if (!r.buffer) bad('生成小程序码失败：' + (r.errMsg || r.errmsg || '请确认小程序已发布'));
  const up = await cloud.uploadFile({ cloudPath: `qrcodes/table-${id}-${crypto.randomBytes(3).toString('hex')}.png`, fileContent: r.buffer });
  return { fileID: up.fileID };
}

// ---------- 设置 ----------
async function saveSettings({ settings }) {
  const data = cleanSettings(settings || {});
  await C('settings').doc('shop').set({ data: { ...(await getSettings()), ...data, updatedAt: now() } });
  return getSettings();
}

module.exports = {
  login, joinAdmin, isAdmin, staff, removeStaff, renameStaff, dashboard,
  adminOrders, adminOrder, serveOrder, shipOrder, completeOrder, refundOrder, deleteOrder, groupSummary, tableQrcode, saveSettings,
};
