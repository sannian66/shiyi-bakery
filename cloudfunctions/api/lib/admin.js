// 店员 / 订单处理 / 统计 / 桌码 / 设置
const crypto = require('crypto');
const {
  cloud,
  C,
  _,
  bad,
  now,
  txn,
  cnDate,
  cnHM,
  cnDayStart,
  getDoc,
  getAll,
  getSettings,
  cleanSettings,
  str,
  int,
} = require('./common');
const { PAID_STATES, stripOrder } = require('./orders');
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
  const owner = u.role === 'admin' ? await ownerOf(await admins()) : null;
  return {
    isAdmin: u.role === 'admin',
    isOwner: !!owner && owner._id === openid,
    settings,
    mockPay: pay.isMock(),
    tmplIds: notify.tmplIds(),
  };
}

// ---------- 店主 ----------
// 店主是店里唯一能「移除别的店员、看和换邀请码、把店主交给别人」的人，普通店员只能处理日常（商品、订单、设置）。
// 第一个成为店员的人就是店主；老数据里还没有标记时，最早加入的那位算店主，并顺手补上标记。
const { admins, ownerOf, isAdmin, requireOwner } = require('./auth');

// ---------- 邀请码 ----------
// 店员邀请码只存在 settings/secret（顾客读不到）。shop.config.js 里的码只用于“店里还没有任何店员”时
// 的首次开店（第一个人成为店主）；开店后源码里的码立即失效，避免随代码分发的码被拿来加入后台。
async function inviteCode() {
  const doc = await getDoc('settings', 'secret');
  return String((doc && doc.inviteCode) || '');
}
const sameCode = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest(),
    y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const isWeakCode = (code) => !!code && String(code).length < 6; // 空码=暂无人能加入，不算弱码

async function inviteInfo(openid) {
  await requireOwner(openid);
  let code = await inviteCode();
  if (!code) {
    // 老店铺还没有手机上的邀请码：店主第一次查看时自动生成一个随机码
    code = randomCode();
    await C('settings')
      .doc('secret')
      .set({ data: { inviteCode: code, updatedAt: now(), updatedBy: openid } });
  }
  return { code };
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
  await C('settings')
    .doc('secret')
    .set({ data: { inviteCode: c, updatedAt: now(), updatedBy: openid } });
  return { code: c };
}

// 邀请码输对就是管理员（能退款、能看顾客电话地址），所以要防「一个个试」：
// 同一个微信连续输错 JOIN_MAX_FAILS 次，锁 JOIN_LOCK_MIN 分钟，锁定期间输对也不算。
const JOIN_MAX_FAILS = 5;
const JOIN_LOCK_MIN = 60;

async function joinAdmin(openid, { code, nickname }) {
  const t = now();
  const staffCode = await inviteCode();
  // 店里还一个店员都没有：第一个用开店码进来的人就是店主
  const noAdmin = !(await C('users').where({ role: 'admin' }).count()).total;
  // 「查次数 → 比对 → 记一笔」放在同一个事务里：同时发很多次请求也只能一次一次地算，绕不过次数限制。
  // 注意事务里不能直接抛错（会把刚记的失败次数一起回滚），所以先把结果带出来再报错。
  const r = await txn(async (tx) => {
    const ref = tx.collection('users').doc(openid);
    const u = (await ref.get().catch(() => ({}))).data;
    if (u && u.joinLockedUntil > t) return { lockedMin: Math.ceil((u.joinLockedUntil - t) / 60e3) };
    // 首次开店在事务内用固定文档互斥：并发时只有一人成为店主
    const boot = noAdmin
      ? (
          await tx
            .collection('counters')
            .doc('owner-bootstrap')
            .get()
            .catch(() => ({}))
        ).data
      : null;
    const first = noAdmin && !boot;
    const input = str(code, 40);
    const bootCode = first ? String(shop.ADMIN_INVITE_CODE || '') : '';
    const matched = !!input && ((staffCode && sameCode(input, staffCode)) || (bootCode && sameCode(input, bootCode)));
    if (matched) {
      // 已经是店员的人再输一次：只更新称呼，不动加入时间和店主身份
      const already = !!u && u.role === 'admin';
      const data = {
        role: 'admin',
        nickname: str(nickname, 20) || (already && u.nickname) || '店员',
        joinFails: 0,
        joinLockedUntil: 0,
      };
      if (!already) Object.assign(data, { createdAt: t, owner: first });
      if (u) await ref.update({ data });
      else await ref.set({ data });
      if (first) {
        await tx
          .collection('counters')
          .doc('owner-bootstrap')
          .set({ data: { owner: openid, at: t } });
        // 开店后换成随机店员码，源码中的开店码不再可用
        if (!staffCode)
          await tx
            .collection('settings')
            .doc('secret')
            .set({ data: { inviteCode: randomCode(), updatedAt: t, updatedBy: openid } });
      }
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

async function staff(openid) {
  const list = await admins();
  const owner = await ownerOf(list);
  const isOwner = (u) => !!owner && u._id === owner._id;
  return list
    .sort((a, b) => isOwner(b) - isOwner(a) || (a.createdAt || 0) - (b.createdAt || 0)) // 店主排第一，其余按加入先后
    .map((u) => ({
      _id: u._id,
      nickname: u.nickname || '店员',
      me: u._id === openid,
      owner: isOwner(u),
      createdAt: u.createdAt,
    }));
}
/** 店主可以移除别的店员；普通店员只能移除自己（不想干了）；店主本人要先把店主交出去 */
async function removeStaff(openid, { id }) {
  const list = await admins();
  if (list.length <= 1) bad('至少要保留一个管理员');
  if (!list.some((u) => u._id === id)) bad('这个人已经不是店员了');
  const owner = await ownerOf(list);
  if (id === owner._id) bad('店主不能被移除，要先把店主交给别的店员');
  if (openid !== owner._id && id !== openid) bad('只有店主可以移除别的店员');
  await C('users')
    .doc(id)
    .update({ data: { role: 'customer', owner: false } });
  return { ok: true };
}
/** 把店主交给另一位店员（自己变回普通店员） */
async function transferOwner(openid, { id }) {
  await requireOwner(openid);
  const list = await admins();
  if (id === openid || !list.some((u) => u._id === id)) bad('只能交给店里的其他店员');
  // 同一事务内交接：中途失败不会出现两个店主或没有店主
  await txn(async (tx) => {
    const me = (
      await tx
        .collection('users')
        .doc(openid)
        .get()
        .catch(() => ({}))
    ).data;
    const to = (
      await tx
        .collection('users')
        .doc(id)
        .get()
        .catch(() => ({}))
    ).data;
    if (!me || !me.owner || me.role !== 'admin') bad('只有店主可以操作');
    if (!to || to.role !== 'admin') bad('只能交给店里的其他店员');
    await tx
      .collection('users')
      .doc(id)
      .update({ data: { owner: true } });
    await tx
      .collection('users')
      .doc(openid)
      .update({ data: { owner: false } });
  });
  return { ok: true };
}
async function renameStaff(openid, { nickname }) {
  await C('users')
    .doc(openid)
    .update({ data: { nickname: str(nickname, 20) || '店员' } });
  return { ok: true };
}

// 在店里交付的订单（有取餐号、不用快递）：堂食、到店自取
const IN_STORE = ['dinein', 'pickup'];
const fulfillmentOf = (o) => require('./orders').orderShape(o).fulfillment; // 统一以 orders.orderShape 为准
const sourceOf = (o) => o.source || (o.groupId || o.type === 'group' ? 'group' : 'menu');
const netReceived = (o) => Math.max(0, (o.paidAmount == null ? o.total || 0 : o.paidAmount) - (o.refundAmount || 0));
const netQty = (o, i) => (o.status === 'refunded' ? 0 : Math.max(0, i.qty - (i.refundedQty || 0)));
const netItemAmount = (o, i) =>
  o.status === 'refunded'
    ? 0
    : Math.max(0, (i.netAmount == null ? i.price * i.qty : i.netAmount) - (i.refundedAmount || 0));
function assertNoFinancialLock(o) {
  if (
    o.activeChangeId ||
    o.changeLock ||
    o.pendingChangeId ||
    o.pendingRefundId ||
    o.financialLock ||
    o.activeRefundId ||
    o.refundLock
  )
    bad('这单有改单或退款正在处理，请先完成');
  if ((o.mock || o.transactionId === 'MOCK') && !pay.isMock()) bad('测试订单不能在正式营业中交付，请使用真实付款订单');
}

// ---------- 统计 ----------
const DAY = 24 * 3600e3;
const TIMER_STALE_MIN = 30; // 定时任务每 2 分钟跑一次；这么久没动静就当它没在运行

async function dashboard() {
  const start = cnDayStart();
  const countOf = (coll, where) =>
    C(coll)
      .where(where)
      .count()
      .then((r) => r.total)
      .catch(() => 0);
  const [
    todayOrders,
    pending,
    unpaid,
    code,
    beat,
    testCount,
    reviewOrders,
    manualRefunds,
    payAlerts,
    shipAlerts,
    platformCancels,
  ] = await Promise.all([
    getAll(
      C('orders').where({
        paidAt: _.gte(start),
        status: _.in([...PAID_STATES, 'refunded']),
        mock: _.neq(true),
        transactionId: _.neq('MOCK'),
      }),
      Infinity,
    ),
    getAll(C('orders').where({ status: 'paid', archived: _.neq(true) }), 5000),
    C('orders').where({ status: 'unpaid' }).count(),
    inviteCode(),
    getDoc('counters', 'timer'),
    C('orders')
      .where(
        _.and([
          { paidAt: _.gte(start), status: _.in([...PAID_STATES, 'refunded']) },
          _.or([{ mock: true }, { transactionId: 'MOCK' }]),
        ]),
      )
      .count(),
    countOf('orders', { status: 'unpaid', needsReview: true }),
    C('refunds')
      .where(
        _.or([
          { status: 'processing', needsManual: true },
          { status: 'processing', failCount: _.gte(8) },
        ]),
      )
      .count()
      .then((r) => r.total)
      .catch(() => 0),
    countOf('payment_alerts', { resolved: false }),
    countOf('shipments', { state: _.in(['failed', 'exception', 'print_failed']) }),
    countOf('shipments', { platformCancelled: true, cancelAcknowledged: false }),
  ]);
  const income = todayOrders.reduce((s, o) => s + netReceived(o), 0);
  const activePending = pay.isMock() ? pending : pending.filter((o) => !o.mock && o.transactionId !== 'MOCK');
  return {
    todayCount: todayOrders.length,
    todayIncome: income,
    testCount: testCount.total,
    pendingDinein: activePending.filter((o) => IN_STORE.includes(fulfillmentOf(o))).length,
    pendingDelivery: activePending.filter((o) => fulfillmentOf(o) === 'courier').length,
    pendingShip: activePending.filter((o) => fulfillmentOf(o) === 'express').length,
    unpaid: unpaid.total,
    mockPay: pay.isMock(),
    weakInviteCode: isWeakCode(code),
    // 需要人工核对的资金异常：查单多次失败的超时单、微信退款异常、付款回调核对不一致
    financeAlerts: reviewOrders + manualRefunds + payAlerts,
    // 发单失败、平台异常或打印失败的运单，需店员在发货管理中处理
    shipmentAlerts: shipAlerts,
    // 跑腿平台主动取消的配送（订单已退回待发货），店员确认前一直提醒
    courierCancelled: platformCancels,
    // 「超时未付款自动取消」「每天自动补货」都靠定时任务；它没在跑时在首页提醒店主
    timerOk: !!beat && beat.at > now() - TIMER_STALE_MIN * 60e3,
  };
}

/** 营业数据：最近 N 天每天的收入和单数（按付款时间、北京时间算天），以及卖得最好的面包 */
async function stats({ days }) {
  const n = Math.min(31, Math.max(1, int(days, 7)));
  const start = cnDayStart() - (n - 1) * DAY;
  const where = {
    paidAt: _.gte(start),
    status: _.in([...PAID_STATES, 'refunded']),
    mock: _.neq(true),
    transactionId: _.neq('MOCK'),
  };
  // 云函数有运行时长限制：先数一下有多少单，再同时取每一页（一页 100 单），比一页页排队取快得多
  const actualTotal = (await C('orders').where(where).count()).total;
  const total = Math.min(5000, actualTotal);
  const pages = await Promise.all(
    Array.from({ length: Math.ceil(total / 100) }, (x, i) =>
      C('orders')
        .where(where)
        .orderBy('paidAt', 'asc')
        .skip(i * 100)
        .limit(100)
        .get(),
    ),
  );
  const orders = pages.reduce((all, r) => all.concat(r.data), []);
  const list = Array.from({ length: n }, (x, i) => {
    const d = cnDate(start + i * DAY);
    return { date: `${d.slice(4, 6)}-${d.slice(6)}`, income: 0, count: 0 };
  });
  const top = new Map(),
    categories = new Map(),
    channels = new Map(),
    fulfillments = new Map(),
    specifications = new Map();
  const add = (map, id, name, qty, amount) => {
    const x = map.get(id) || { id, name, count: 0, qty: 0, amount: 0 };
    x.count++;
    x.qty += qty;
    x.amount += amount;
    map.set(id, x);
  };
  for (const o of orders) {
    const day = list[Math.floor((o.paidAt - start) / DAY)];
    if (!day) continue;
    day.income += netReceived(o);
    day.count++;
    if (o.status === 'refunded') continue; // 整单退掉的不算「卖出去」
    for (const i of o.items) {
      const t = top.get(i.name) || { name: i.name, qty: 0, amount: 0 };
      t.qty += netQty(o, i);
      t.amount += netItemAmount(o, i);
      top.set(i.name, t);
      add(categories, i.categoryId || '', i.categoryName || '其他', netQty(o, i), netItemAmount(o, i));
      add(
        specifications,
        `${i.productId || i.name}:${i.skuId || i.skuName || ''}`,
        [i.name, i.skuName].filter(Boolean).join(' · '),
        netQty(o, i),
        netItemAmount(o, i),
      );
    }
    const qty = o.items.reduce((s, i) => s + netQty(o, i), 0);
    const amount = o.items.reduce((s, i) => s + netItemAmount(o, i), 0);
    const source = sourceOf(o),
      f = fulfillmentOf(o);
    add(channels, source, source === 'group' ? '团购' : '普通点单', qty, amount);
    add(fulfillments, f, { dinein: '堂食', pickup: '自取', courier: '跑腿', express: '邮寄' }[f] || f, qty, amount);
  }
  const netSales = [...top.values()].reduce((s, i) => s + i.amount, 0);
  const refunds = orders.reduce((s, o) => s + (o.refundAmount || 0), 0);
  const [cashEntries, testCount] = await Promise.all([
    getAll(C('ledger').where({ createdAt: _.gte(start), mock: _.neq(true) }), Infinity),
    C('orders')
      .where(
        _.and([
          { paidAt: _.gte(start), status: _.in([...PAID_STATES, 'refunded']) },
          _.or([{ mock: true }, { transactionId: 'MOCK' }]),
        ]),
      )
      .count(),
  ]);
  return {
    days: list,
    income: list.reduce((s, d) => s + d.income, 0),
    count: list.reduce((s, d) => s + d.count, 0),
    top: [...top.values()]
      .filter((i) => i.qty > 0 || i.amount > 0)
      .sort((a, b) => b.qty - a.qty || b.amount - a.amount)
      .slice(0, 8),
    netSales,
    refundAmount: refunds,
    averageOrder: orders.length ? Math.round(netSales / orders.length) : 0,
    categories: [...categories.values()].sort((a, b) => b.qty - a.qty),
    specifications: [...specifications.values()]
      .filter((i) => i.qty > 0 || i.amount > 0)
      .sort((a, b) => b.qty - a.qty || b.amount - a.amount),
    channels: [...channels.values()],
    fulfillments: [...fulfillments.values()],
    cashFlow: cashEntries.reduce((s, l) => s + (l.cashDelta || 0), 0),
    testCount: testCount.total,
    truncated: actualTotal > total,
  };
}

// ---------- 订单 ----------

async function adminOrders({ tab = 'dinein', page = 0, groupId, since, includeArchived = false }) {
  const base = includeArchived ? {} : { archived: _.neq(true) };
  if (groupId) base.groupId = groupId;
  if (since) base.paidAt = _.gt(int(since));
  const meanings = { dinein: ['dinein', 'pickup'], delivery: ['courier', 'delivery'], ship: ['express', 'mail'] };
  let where;
  if (meanings[tab]) {
    base.status = 'paid';
    where = _.and([
      base,
      _.or([
        { fulfillment: _.in(meanings[tab]) },
        {
          fulfillment: _.exists(false),
          type: _.in(tab === 'ship' ? ['mail', 'group'] : tab === 'delivery' ? ['delivery'] : IN_STORE),
        },
      ]),
    ]);
  } else
    where = {
      ...base,
      ...({
        shipped: { status: 'shipped' },
        done: { status: _.in(['completed', 'refunded']) },
        all: { status: _.neq('unpaid') },
      }[tab] || { status: _.neq('unpaid') }),
    };
  const asc = tab === 'dinein' || tab === 'delivery' || tab === 'ship'; // 待处理按先来后到
  const r = await C('orders')
    .where(where)
    .orderBy(asc ? 'paidAt' : 'createdAt', asc ? 'asc' : 'desc')
    .skip(int(page) * 20)
    .limit(20)
    .get();
  return r.data.map(stripOrder);
}

async function adminOrder({ id, includeArchived = false }) {
  const o = await getDoc('orders', id);
  if (!o || (o.archived && !includeArchived)) bad('订单不存在');
  const enrich = require('./orders').enrichOrder;
  // 后台详情保留顾客标识，供店主跳转查看该顾客的资金与充值（资金页本身仍要求店主）
  return { ...(enrich ? await enrich(o, true) : stripOrder(o)), openid: o.openid };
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
  if (o.archived) bad('订单不存在');
  await C('orders')
    .doc(id)
    .update({ data: { archived: true, archivedAt: now() } });
  return { ok: true };
}

async function restoreOrder({ id }) {
  const o = await getDoc('orders', id);
  if (!o || !o.archived) bad('订单未归档');
  await C('orders')
    .doc(id)
    .update({ data: { archived: false, restoredAt: now() } });
  return { ok: true };
}

/** 店员确认出餐/取走；资金锁检查与状态更新在同一事务。 */
async function serveOrder({ id }, operator) {
  let original;
  await txn(async (tx) => {
    const o = (
      await tx
        .collection('orders')
        .doc(id)
        .get()
        .catch(() => ({}))
    ).data;
    if (!o || !IN_STORE.includes(fulfillmentOf(o)) || o.status !== 'paid') bad('订单状态不对');
    assertNoFinancialLock(o);
    if (sourceOf(o) === 'group' && fulfillmentOf(o) === 'dinein' && !o.verificationAt) bad('预约堂食请先到店核销');
    if (o.schemaVersion === 3 && fulfillmentOf(o) === 'pickup' && !o.readyAt) bad('请先备好商品再核销取走');
    // 团购到店单须在领取窗口内（含店员延长）；未核销的单不能绕过窗口直接完成
    if (sourceOf(o) === 'group' && !o.verificationAt) {
      const startAt = int(o.pickupStartAt),
        endAt = int(o.pickupExtendedUntil || o.pickupEndAt);
      if (startAt && now() < startAt) bad('还没到约定的到店时间');
      if (endAt && now() > endAt) bad('已经超过约定领取时间，请先延长领取时间或退款');
    }
    original = o;
    await tx
      .collection('orders')
      .doc(id)
      .update({
        data: {
          status: 'completed',
          finishedAt: now(),
          preparationStatus: 'ready',
          readyAt: o.readyAt || now(),
          verificationAt: o.verificationAt || now(),
          verificationBy: o.verificationBy || operator || '',
        },
      });
    // 与扫码核销一致：核销记录按订单号存，一单一条
    if (o.verificationCode && !o.verificationAt)
      await tx
        .collection('verifications')
        .doc(String(o._id || id))
        .set({
          data: {
            orderId: id,
            code: o.verificationCode,
            verifiedAt: now(),
            verifiedBy: operator || '',
            fulfillment: fulfillmentOf(o),
          },
        });
  });
  return { ok: true, notified: fulfillmentOf(original) === 'dinein' ? await notify.send('ready', original) : false };
}

async function readyOrder(params, operator) {
  return require('./fulfillment').readyOrder(operator, params);
}

/** 手工发货（邮寄填快递单号，同城跑腿支持手动自配发货），自动运单在发货管理操作。 */
async function shipOrder({ id, expressCompany, expressNo }) {
  let original,
    company = '',
    no = '',
    first = false;
  await txn(async (tx) => {
    const o = (
      await tx
        .collection('orders')
        .doc(id)
        .get()
        .catch(() => ({}))
    ).data;
    const f = o && fulfillmentOf(o);
    if (!o || !['express', 'courier'].includes(f) || !['paid', 'shipped'].includes(o.status)) bad('订单状态不对');
    assertNoFinancialLock(o);
    if (o.shipmentId) bad('这单已有运单，请在发货管理中处理');
    no = str(expressNo, 40) || (f === 'courier' ? '同城配送' : '');
    if (!no) bad('请填写快递单号');
    company = str(expressCompany, 20) || (f === 'courier' ? '同城自配' : '顺丰速运');
    original = o;
    first = o.status === 'paid';
    await tx
      .collection('orders')
      .doc(id)
      .update({
        data: {
          status: 'shipped',
          expressCompany: company,
          expressNo: no,
          shippedAt: o.shippedAt || now(),
          deliveryCostIncurred: true,
        },
      });
  });
  return {
    ok: true,
    notified: first ? await notify.send('shipped', { ...original, expressCompany: company, expressNo: no }) : false,
  };
}

async function completeOrder({ id }, operator) {
  const prior = await getDoc('orders', id);
  if (prior && IN_STORE.includes(fulfillmentOf(prior))) return serveOrder({ id }, operator);
  await txn(async (tx) => {
    const o = (
      await tx
        .collection('orders')
        .doc(id)
        .get()
        .catch(() => ({}))
    ).data;
    if (!o || !['paid', 'shipped'].includes(o.status)) bad('订单状态不对');
    assertNoFinancialLock(o);
    // 配送单未发货不能直接完成（否则后续整单退款会连运费一起退，且顾客收不到货）
    if (o.status === 'paid' && !o.shipmentId && !o.shippedAt && ['courier', 'express'].includes(fulfillmentOf(o)))
      bad('这单还没发货，请先发货或安排配送');
    // 运单已创建但尚未交寄/送达时不能手动完成：否则骑手可能已在路上，后续退商品检查也会被绕过。
    if (o.status === 'paid' && o.shipmentId) {
      const sh = (
        await tx
          .collection('shipments')
          .doc(String(o.shipmentId))
          .get()
          .catch(() => ({}))
      ).data;
      if (sh && !['completed', 'cancelled'].includes(sh.state))
        bad('这单的配送任务还在进行中，请在发货管理中处理或先取消运单');
    }
    await tx
      .collection('orders')
      .doc(id)
      .update({ data: { status: 'completed', finishedAt: now() } });
  });
  return { ok: true };
}

async function refundOrder(openid, params) {
  return require('./finance').refundOrder(openid, params);
}

/** 开团汇总：备货清单 + 发货名单 */
async function groupSummary({ id }) {
  const g = await getDoc('groups', id);
  if (!g) bad('团不存在');
  const where = { groupId: id, status: _.in(PAID_STATES) };
  if (!pay.isMock()) Object.assign(where, { mock: _.neq(true), transactionId: _.neq('MOCK') });
  const orders = await getAll(C('orders').where(where).orderBy('paidAt', 'asc'), Infinity);
  const totals = new Map(),
    categories = new Map();
  for (const o of orders)
    for (const i of o.items) {
      const k = `${i.name}｜${i.skuName}`;
      totals.set(k, (totals.get(k) || 0) + netQty(o, i));
      const category = categories.get(i.categoryId || '') || {
        id: i.categoryId || '',
        name: i.categoryName || '其他',
        qty: 0,
        amount: 0,
      };
      category.qty += netQty(o, i);
      category.amount += netItemAmount(o, i);
      categories.set(category.id, category);
    }
  return {
    title: g.title,
    orderCount: orders.length,
    income: orders.reduce((s, o) => s + netReceived(o), 0),
    unshipped: orders.filter((o) => o.status === 'paid').length,
    bake: [...totals].filter(([, qty]) => qty > 0).map(([name, qty]) => ({ name, qty })),
    categories: [...categories.values()].filter((c) => c.qty > 0),
    mergeGroups: require('./fulfillment')
      .buildMergeGroups(orders)
      .map(({ key, orders: grouped, ...g }) => ({ ...g, orders: grouped.map(stripOrder) })),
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
  const up = await cloud.uploadFile({
    cloudPath: `qrcodes/table-${id}-${crypto.randomBytes(3).toString('hex')}.png`,
    fileContent: r.buffer,
  });
  return { fileID: up.fileID, base64: r.buffer.toString('base64') };
}

// ---------- 设置 ----------
async function saveSettings({ settings }, openid) {
  const data = cleanSettings(settings || {});
  if (['rechargeOpen', 'topupTiers', 'memberLevels'].some((k) => k in data)) await requireOwner(openid);
  const old = await getSettings();
  const next = { ...old, ...data };
  if (next.rechargeOpen && !next.topupTiers.length) bad('开启充值前请先设置充值档位');
  if (next.scheduleEnabled && !next.openingHours.some((d) => d.slots.length)) bad('开启自动营业接单前请先设置营业时段');
  if (next.deliveryMaxM < 100) bad('跑腿范围至少100米');
  if (data.heroProductId) {
    const p = await getDoc('products', data.heroProductId);
    if (!p || p.archived || !p.onSale) bad('主打产品必须是正在售卖的商品');
  }
  if (data.heroProductIds && data.heroProductIds.length) {
    const products = await Promise.all(data.heroProductIds.map((id) => getDoc('products', id)));
    if (products.some((p) => !p || p.archived || !p.onSale)) bad('特色商品必须是正在售卖的商品');
  }
  // 只写本次改动的字段，避免两人同时保存不同设置时整份覆盖对方的修改
  try {
    await C('settings')
      .doc('shop')
      .update({ data: { ...data, updatedAt: now() } });
  } catch (_) {
    await C('settings')
      .doc('shop')
      .set({ data: { ...old, ...data, updatedAt: now() } });
  }
  // 新设的自动补货时间如果今天已经过了，就从明天开始：不然一保存就会立刻补一次，把今天卖掉的库存又加回来
  const at = data.autoRestockTime;
  if (at && at !== old.autoRestockTime && cnHM() >= at) {
    await C('counters')
      .doc('auto-restock')
      .set({ data: { date: cnDate(), at: now(), skipped: true } });
  }
  return getSettings();
}

module.exports = {
  login,
  joinAdmin,
  isAdmin,
  staff,
  removeStaff,
  renameStaff,
  transferOwner,
  inviteInfo,
  setInviteCode,
  dashboard,
  stats,
  adminOrders,
  adminOrder,
  serveOrder,
  readyOrder,
  shipOrder,
  completeOrder,
  refundOrder,
  deleteOrder,
  groupSummary,
  tableQrcode,
  saveSettings,
  requireOwner,
  ownerOf,
  restoreOrder,
};
