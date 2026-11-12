// 店员 / 订单处理 / 统计 / 桌码 / 设置
const crypto = require('crypto');
const { cloud, C, _, bad, now, txn, cnDate, cnHM, cnDayStart, getDoc, getAll, getSettings, cleanSettings, str, int } = require('./common');
const { PAID_STATES, stripOrder, releaseStock } = require('./orders');
const pay = require('./pay');
const notify = require('./notify');
const shop = require('../shop.config');

// ---------- 身份 ----------
async function login(openid) {
  let u = await getDoc('users', openid);
  if (!u) {
    u = { role: 'customer', createdAt: now() };
    await C('users').doc(openid).set({ data: u });
  }
  const settings = await getSettings();
  return { isAdmin: u.role === 'admin', settings, mockPay: pay.isMock(), tmplIds: notify.tmplIds() };
}

// ---------- 店主 ----------
// 店主是店里唯一能「移除别的店员、看和换邀请码、把店主交给别人」的人，普通店员只能处理日常（商品、订单、设置）。
// 第一个成为店员的人就是店主；老数据里还没有标记时，最早加入的那位算店主，并顺手补上标记。
const admins = () => getAll(C('users').where({ role: 'admin' }));
async function ownerOf(list) {
  let owner = list.find((u) => u.owner);
  if (!owner && list.length) {
    owner = [...list].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0];
    await C('users').doc(owner._id).update({ data: { owner: true } });
  }
  return owner || null;
}
async function requireOwner(openid) {
  const owner = await ownerOf(await admins());
  if (!owner || owner._id !== openid) bad('只有店主可以操作');
}

// ---------- 邀请码 ----------
// 店主在手机上换过邀请码的话，以手机上换的为准（存在 settings 集合的 secret 文档里，顾客读不到）；
// 没换过就用 shop.config.js 里的那个。
async function inviteCode() {
  const doc = await getDoc('settings', 'secret');
  return String((doc && doc.inviteCode) || shop.ADMIN_INVITE_CODE || '');
}
const isWeakCode = (code) => String(code || '').length < 6;

async function inviteInfo(openid) {
  await requireOwner(openid);
  return { code: await inviteCode() };
}
/** 8 位随机码，去掉了容易看混的 0/O、1/I/L */
function randomCode() {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 8 }, () => abc[crypto.randomInt(abc.length)]).join('');
}
async function setInviteCode(openid, { code, random }) {
  await requireOwner(openid);
  const c = random ? randomCode() : str(code, 40);
  if (!/^\S{6,32}$/.test(c)) bad('邀请码要 6 到 32 位，中间不能有空格');
  await C('settings').doc('secret').set({ data: { inviteCode: c, updatedAt: now(), updatedBy: openid } });
  return { code: c };
}

// 邀请码输对就是管理员（能退款、能看顾客电话地址），所以要防「一个个试」：
// 同一个微信连续输错 JOIN_MAX_FAILS 次，锁 JOIN_LOCK_MIN 分钟，锁定期间输对也不算。
const JOIN_MAX_FAILS = 5;
const JOIN_LOCK_MIN = 60;

async function joinAdmin(openid, { code, nickname }) {
  const t = now();
  const real = await inviteCode();
  // 店里还一个店员都没有：第一个进来的人就是店主
  const first = !(await C('users').where({ role: 'admin' }).count()).total;
  // 「查次数 → 比对 → 记一笔」放在同一个事务里：同时发很多次请求也只能一次一次地算，绕不过次数限制。
  // 注意事务里不能直接抛错（会把刚记的失败次数一起回滚），所以先把结果带出来再报错。
  const r = await txn(async (tx) => {
    const ref = tx.collection('users').doc(openid);
    const u = (await ref.get().catch(() => ({}))).data;
    if (u && u.joinLockedUntil > t) return { lockedMin: Math.ceil((u.joinLockedUntil - t) / 60e3) };
    if (real && str(code, 40) === real) {
      // 已经是店员的人再输一次：只更新称呼，不动加入时间和店主身份
      const already = !!u && u.role === 'admin';
      const data = { role: 'admin', nickname: str(nickname, 20) || (already && u.nickname) || '店员', joinFails: 0, joinLockedUntil: 0 };
      if (!already) Object.assign(data, { createdAt: t, owner: first });
      if (u) await ref.update({ data });
      else await ref.set({ data });
      return { ok: true };
    }
    // 上一次输错已经是很久以前的事（超过锁定时长）就重新计数，偶尔手滑不会攻成一次锁定
    const recent = u && u.joinFailAt > t - JOIN_LOCK_MIN * 60e3;
    const fails = (recent ? u.joinFails || 0 : 0) + 1;
    const lock = fails >= JOIN_MAX_FAILS;
    const patch = { joinFails: lock ? 0 : fails, joinFailAt: t, joinLockedUntil: lock ? t + JOIN_LOCK_MIN * 60e3 : 0 };
    if (u) await ref.update({ data: patch });
    else await ref.set({ data: { role: 'customer', createdAt: t, ...patch } });
    return { left: JOIN_MAX_FAILS - fails, lockedMin: lock ? JOIN_LOCK_MIN : 0 };
  });
  if (r.ok) return { isAdmin: true };
  if (r.lockedMin) bad(`输错太多次了，请 ${r.lockedMin} 分钟后再试`);
  bad(`邀请码不对，还能试 ${r.left} 次`);
}

async function isAdmin(openid) {
  const u = await getDoc('users', openid);
  return !!u && u.role === 'admin';
}

async function staff(openid) {
  const list = await admins();
  const owner = await ownerOf(list);
  const isOwner = (u) => !!owner && u._id === owner._id;
  return list
    .sort((a, b) => isOwner(b) - isOwner(a) || (a.createdAt || 0) - (b.createdAt || 0)) // 店主排第一，其余按加入先后
    .map((u) => ({ _id: u._id, nickname: u.nickname || '店员', me: u._id === openid, owner: isOwner(u), createdAt: u.createdAt }));
}
/** 店主可以移除别的店员；普通店员只能移除自己（不想干了）；店主本人要先把店主交出去 */
async function removeStaff(openid, { id }) {
  const list = await admins();
  if (list.length <= 1) bad('至少要保留一个管理员');
  if (!list.some((u) => u._id === id)) bad('这个人已经不是店员了');
  const owner = await ownerOf(list);
  if (id === owner._id) bad('店主不能被移除，要先把店主交给别的店员');
  if (openid !== owner._id && id !== openid) bad('只有店主可以移除别的店员');
  await C('users').doc(id).update({ data: { role: 'customer', owner: false } });
  return { ok: true };
}
/** 把店主交给另一位店员（自己变回普通店员） */
async function transferOwner(openid, { id }) {
  const list = await admins();
  const owner = await ownerOf(list);
  if (!owner || owner._id !== openid) bad('只有店主可以操作');
  if (id === openid || !list.some((u) => u._id === id)) bad('只能交给店里的其他店员');
  await C('users').doc(id).update({ data: { owner: true } });
  await C('users').doc(openid).update({ data: { owner: false } });
  return { ok: true };
}
async function renameStaff(openid, { nickname }) {
  await C('users').doc(openid).update({ data: { nickname: str(nickname, 20) || '店员' } });
  return { ok: true };
}

// 在店里交付的订单（有取餐号、不用快递）：堂食、到店自取
const IN_STORE = ['dinein', 'pickup'];

// ---------- 统计 ----------
const DAY = 24 * 3600e3;
const TIMER_STALE_MIN = 30; // 定时任务每 2 分钟跑一次；这么久没动静就当它没在运行

async function dashboard() {
  const start = cnDayStart();
  const [todayOrders, dinein, ship, unpaid, code, beat] = await Promise.all([
    getAll(C('orders').where({ paidAt: _.gte(start), status: _.in([...PAID_STATES, 'refunded']) }), 500),
    C('orders').where({ type: _.in(IN_STORE), status: 'paid' }).count(),
    C('orders').where({ type: _.in(['mail', 'group']), status: 'paid' }).count(),
    C('orders').where({ status: 'unpaid' }).count(),
    inviteCode(),
    getDoc('counters', 'timer'),
  ]);
  const income = todayOrders.reduce((s, o) => s + o.total - (o.refundAmount || 0), 0);
  return {
    todayCount: todayOrders.length,
    todayIncome: income,
    pendingDinein: dinein.total,
    pendingShip: ship.total,
    unpaid: unpaid.total,
    mockPay: pay.isMock(),
    weakInviteCode: isWeakCode(code),
    // 「超时未付款自动取消」「每天自动补货」都靠定时任务；它没在跑时在首页提醒店主
    timerOk: !!beat && beat.at > now() - TIMER_STALE_MIN * 60e3,
  };
}

/** 营业数据：最近 N 天每天的收入和单数（按付款时间、北京时间算天），以及卖得最好的面包 */
async function stats({ days }) {
  const n = Math.min(31, Math.max(1, int(days, 7)));
  const start = cnDayStart() - (n - 1) * DAY;
  const where = { paidAt: _.gte(start), status: _.in([...PAID_STATES, 'refunded']) };
  // 云函数有运行时长限制：先数一下有多少单，再同时取每一页（一页 100 单），比一页页排队取快得多
  const total = Math.min(5000, (await C('orders').where(where).count()).total);
  const pages = await Promise.all(Array.from({ length: Math.ceil(total / 100) }, (x, i) =>
    C('orders').where(where).orderBy('paidAt', 'asc').skip(i * 100).limit(100).get()));
  const orders = pages.reduce((all, r) => all.concat(r.data), []);
  const list = Array.from({ length: n }, (x, i) => {
    const d = cnDate(start + i * DAY);
    return { date: `${d.slice(4, 6)}-${d.slice(6)}`, income: 0, count: 0 };
  });
  const top = new Map();
  for (const o of orders) {
    const day = list[Math.floor((o.paidAt - start) / DAY)];
    if (!day) continue;
    day.income += o.total - (o.refundAmount || 0);
    day.count++;
    if (o.status === 'refunded') continue; // 整单退掉的不算「卖出去」
    for (const i of o.items) {
      const t = top.get(i.name) || { name: i.name, qty: 0, amount: 0 };
      t.qty += i.qty;
      t.amount += i.price * i.qty;
      top.set(i.name, t);
    }
  }
  return {
    days: list,
    income: list.reduce((s, d) => s + d.income, 0),
    count: list.reduce((s, d) => s + d.count, 0),
    top: [...top.values()].sort((a, b) => b.qty - a.qty || b.amount - a.amount).slice(0, 8),
  };
}

// ---------- 订单 ----------
const ADMIN_TABS = {
  dinein: { type: _.in(IN_STORE), status: 'paid' },     // 待出餐（堂食 + 到店自取）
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

// 删除订单：只允许删已经结束的单（已取消/已完成/已退款）。
// 还在「待出餐 / 待发货 / 已发货」的单必须先处理完，避免把正在进行的生意删掉；
// 未付款的单也不能删：它还占着库存，要等超时自动取消（库存那时才还回去）之后再删。
const DELETABLE = ['cancelled', 'completed', 'refunded'];
async function deleteOrder({ id }) {
  const o = await getDoc('orders', id);
  if (!o) bad('订单不存在');
  if (o.status === 'unpaid') bad('这单还没付款，超时会自动取消，取消后再删');
  if (!DELETABLE.includes(o.status)) bad('这单还没处理完，先出餐或发货，再删除');
  await C('orders').doc(id).remove();
  return { ok: true };
}

/** 堂食：已出餐；自取：顾客已取走。订单完成 */
async function serveOrder({ id }) {
  const o = await getDoc('orders', id);
  if (!o || !IN_STORE.includes(o.type) || o.status !== 'paid') bad('订单状态不对');
  await C('orders').doc(id).update({ data: { status: 'completed', finishedAt: now() } });
  // 堂食出餐时提醒顾客；自取的单在「备好了」那一步提醒，取走时人就在店里，不用再发
  const notified = o.type === 'dinein' ? await notify.send('ready', o) : false;
  return { ok: true, notified };
}

/** 自取：面包备好了，通知顾客可以来拿（订单仍是「已付款」，等顾客取走再完成） */
async function readyOrder({ id }) {
  const o = await getDoc('orders', id);
  if (!o || o.type !== 'pickup' || o.status !== 'paid') bad('订单状态不对');
  if (o.readyAt) return { ok: true, notified: false }; // 重复点不会重复打扰顾客
  await C('orders').doc(id).update({ data: { readyAt: now() } });
  return { ok: true, notified: await notify.send('ready', o) };
}

async function shipOrder({ id, expressCompany, expressNo }) {
  const o = await getDoc('orders', id);
  if (!o || !['mail', 'group'].includes(o.type) || !['paid', 'shipped'].includes(o.status)) bad('订单状态不对');
  const no = str(expressNo, 40);
  if (!no) bad('请填写快递单号');
  const company = str(expressCompany, 20) || '顺丰速运';
  await C('orders').doc(id).update({
    data: { status: 'shipped', expressCompany: company, expressNo: no, shippedAt: o.shippedAt || now() },
  });
  // 只在第一次发货时通知；之后改单号不重复打扰（顾客每次授权也只够发一条）
  const notified = o.status === 'paid' ? await notify.send('shipped', { ...o, expressCompany: company, expressNo: no }) : false;
  return { ok: true, notified };
}

async function completeOrder({ id }) {
  const o = await getDoc('orders', id);
  if (!o || !['paid', 'shipped'].includes(o.status)) bad('订单状态不对');
  await C('orders').doc(id).update({ data: { status: 'completed', finishedAt: now() } });
  return { ok: true };
}

/** restock：整单退款时把库存（团购是团量）还回去。面包还没给出去才该还；部分退款不还 */
async function refundOrder(openid, { id, amount, reason, restock }) {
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
  // 「超时取消后又付款成功」的单，库存在取消时已经还过一次，不能再还
  const giveBack = full && !!restock && !o.paidAfterCancel;
  await txn(async (tx) => {
    if (giveBack) await releaseStock(tx, o);
    await tx.collection('orders').doc(id).update({
      data: {
        refundNo, refundAmount: amt, refundReason: str(reason, 80), refundBy: openid, refundAt: now(),
        ...(full ? { status: 'refunded', finishedAt: now() } : {}),
        ...(giveBack ? { stockReturned: true } : {}),
      },
    });
  });
  return { ok: true, full, stockReturned: giveBack };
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
  const old = await getSettings();
  await C('settings').doc('shop').set({ data: { ...old, ...data, updatedAt: now() } });
  // 新设的自动补货时间如果今天已经过了，就从明天开始：不然一保存就会立刻补一次，把今天卖掉的库存又加回来
  const at = data.autoRestockTime;
  if (at && at !== old.autoRestockTime && cnHM() >= at) {
    await C('counters').doc('auto-restock').set({ data: { date: cnDate(), at: now(), skipped: true } });
  }
  return getSettings();
}

module.exports = {
  login, joinAdmin, isAdmin, staff, removeStaff, renameStaff, transferOwner, inviteInfo, setInviteCode, dashboard, stats,
  adminOrders, adminOrder, serveOrder, readyOrder, shipOrder, completeOrder, refundOrder, deleteOrder, groupSummary, tableQrcode, saveSettings,
};
