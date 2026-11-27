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
  txGet,
  trustedDoc,
  getServerDoc,
  getAllCapped,
  sumFields,
  getSettings,
  cleanSettings,
  storedImages,
  str,
  int,
} = require('./common');
const { PAID_STATES, stripOrder } = require('./orders');
const pay = require('./pay');
const notify = require('./notify');
const shop = require('../shop.config');
const auth = require('./auth');

// ---------- 身份 ----------
async function login(openid) {
  let u = await getDoc('users', openid);
  if (!u) {
    u = { role: 'customer', createdAt: now() };
    await C('users').doc(openid).set({ data: u });
  }
  const settings = await getSettings();
  const staff = auth.isAdminUser(u);
  const owner = staff ? ownerIn(await admins()) : null;
  return {
    isAdmin: staff,
    isOwner: !!owner && owner._id === openid,
    settings,
    mockPay: pay.isMock(),
    tmplIds: notify.tmplIds(),
  };
}

// ---------- 店主 ----------
// 店主是店里唯一能「移除别的店员、看和换邀请码、把店主交给别人」的人，普通店员只能处理日常（商品、订单）。
// 第一个成为店员的人就是店主；老数据里还没有标记时，最早加入的那位算店主（判断统一在 lib/auth.js）。
const { admins, ownerIn, ensureOwnerMark, requireOwner } = auth;

// ---------- 邀请码（评审2 P2-2）----------
// 店主在店员页生成或自定义邀请码：一次性、24 小时内有效，有人用它加入后立刻作废；存 settings/secret（顾客读不到）。
// shop.config.js 的 ADMIN_INVITE_CODE 只在模拟收款的测试环境生效（方便测试），正式环境只认店主生成的一次性码。
const INVITE_TTL_MS = 24 * 3600e3;
const INVITE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** 含 4 位以上连续递增/递减字符（1234、abcd、9876）。 */
function hasRun(code, len = 4) {
  const c = code.toLowerCase();
  let up = 1,
    down = 1;
  for (let i = 1; i < c.length; i++) {
    const d = c.charCodeAt(i) - c.charCodeAt(i - 1);
    up = d === 1 ? up + 1 : 1;
    down = d === -1 ? down + 1 : 1;
    if (up >= len || down >= len) return true;
  }
  return false;
}
/** 邀请码强度：返回不合格原因，合格返回空串。拒绝纯数字/纯字母、连续字符、重复字符。 */
function inviteWeakness(code) {
  const c = String(code || '');
  if (!/^[A-Za-z0-9_-]{8,32}$/.test(c)) return '邀请码要 8 到 32 位字母或数字，中间不能有空格';
  if (!/[A-Za-z]/.test(c) || !/\d/.test(c)) return '邀请码要同时包含字母和数字';
  if (/(.)\1\1/.test(c)) return '邀请码不能有连续 3 个相同字符';
  if (hasRun(c)) return '邀请码不能含 1234、abcd 这样的连续字符';
  if (new Set(c.toLowerCase()).size < 5) return '邀请码里不同的字符太少';
  return '';
}
const isWeakCode = (code) => !!inviteWeakness(code);
// 码比较先 sha256 再定长比较（评审3 P3-2），不按前缀逐字节短路。
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const sameCode = (a, b) => !!a && !!b && crypto.timingSafeEqual(sha(a), sha(b));
/** shop.config 的 ADMIN_INVITE_CODE 只在通过模拟二次确认的测试环境生效（评审3 P3-1 余项，与付款、内部入口同口径）。 */
const configInviteAllowed = async () => !!shop.ADMIN_INVITE_CODE && pay.isMock() && (await pay.mockConfirmed());
/**
 * 当前邀请码状态：active=还能用（未使用、未过期）。旧数据没有过期时间的邀请码按已过期处理，需店主重新生成。
 * configOk：调用方先用 configInviteAllowed() 算好（这里保持同步）。
 */
function inviteState(secret, t = now(), configOk = false) {
  const s = secret || {};
  if (s.inviteCode) {
    const expired = !s.inviteExpiresAt || s.inviteExpiresAt <= t;
    return {
      code: String(s.inviteCode),
      expiresAt: s.inviteExpiresAt || 0,
      usedAt: s.inviteUsedAt || 0,
      active: !s.inviteUsedAt && !expired,
      oneTime: true,
    };
  }
  if (configOk && shop.ADMIN_INVITE_CODE)
    return { code: String(shop.ADMIN_INVITE_CODE), expiresAt: 0, usedAt: 0, active: true, oneTime: false };
  return { code: '', expiresAt: 0, usedAt: 0, active: false, oneTime: true };
}

async function inviteInfo(openid) {
  await requireOwner(openid);
  const [secret, global] = await Promise.all([getServerDoc('settings', 'secret'), getDoc('counters', GLOBAL_ID)]);
  const t = now();
  const st = inviteState(secret, t, await configInviteAllowed());
  let usedBy = '';
  if (st.usedAt && secret.inviteUsedBy)
    usedBy = ((await getDoc('users', secret.inviteUsedBy)) || {}).nickname || '店员';
  // 评审4 P3-1：全店输错达到阈值进入严格模式时提醒店主「有人在乱试」，可重新生成邀请码
  const probing = !!global && global.lockedUntil > t;
  return {
    code: st.code,
    expiresAt: st.expiresAt,
    usedAt: st.usedAt,
    usedBy,
    active: st.active,
    oneTime: st.oneTime,
    probing,
  };
}
/** 10 位随机码，去掉了容易看混的 0/O、1/I/L；生成到通过强度校验为止。 */
function randomCode() {
  for (;;) {
    const c = Array.from({ length: 10 }, () => INVITE_ABC[crypto.randomInt(INVITE_ABC.length)]).join('');
    if (!isWeakCode(c)) return c;
  }
}
async function setInviteCode(openid, { code, random }) {
  await requireOwner(openid);
  const c = random ? randomCode() : str(code, 40);
  const weak = inviteWeakness(c);
  if (weak) bad(weak);
  const t = now();
  const data = {
    inviteCode: c,
    inviteCreatedAt: t,
    inviteCreatedBy: openid,
    inviteExpiresAt: t + INVITE_TTL_MS,
    inviteUsedAt: 0,
    inviteUsedBy: '',
  };
  // P3-3：只改邀请码字段，保留开店码使用记录等其他字段。
  await txn(async (tx) => {
    // 评审5 P2-1：客户端写入的 secret 不可信，整文档覆盖（服务端 set 不带 _openid）
    const cur = trustedDoc(await txGet(tx, 'settings', 'secret'));
    if (cur) await tx.collection('settings').doc('secret').update({ data });
    else await tx.collection('settings').doc('secret').set({ data });
    // 评审3 P3-3：店主换了新码，之前别人乱试攒下的全店计数/锁作废（与打印配对一致），新店员不必等一小时。
    if (await txGet(tx, 'counters', GLOBAL_ID))
      await tx
        .collection('counters')
        .doc(GLOBAL_ID)
        .update({ data: { fails: 0, lockedUntil: 0, windowAt: 0, resetAt: t, resetBy: openid } });
  });
  return { code: c, expiresAt: data.inviteExpiresAt };
}

// 邀请码输对就是管理员（能退款、能看顾客电话地址），所以要防「一个个试」：
// 同一个微信连续输错 JOIN_MAX_FAILS 次，锁 JOIN_LOCK_MIN 分钟，锁定期间输对也不算；
// 另有全店计数（评审4 P3-1 改）：只在店里有一个还能用的店员邀请码时，才把输错计入全店（没有码可猜时乱输不算）；
// 一小时内合计输错 GLOBAL_MAX_FAILS 次，进入一小时「严格模式」：每个微信只剩一次机会，输错立刻个人锁一小时，
// 但输对的新店员照常加入（不再全店暂停，顾客刷不掉店员加入）。邀请码是 10 位随机码，N 个微信号每小时只能猜 N 次。
// 店主在店员页会看到「有人在乱试」，可重新生成邀请码（清零全店计数）。计数文档的 lockedUntil 即严格模式截止时间。
const JOIN_MAX_FAILS = 5;
const JOIN_LOCK_MIN = 60;
const GLOBAL_MAX_FAILS = 20;
const GLOBAL_ID = 'join-fails-global';

/** 在事务里判断这次输入的码：开店码（店里还没有店员时）或店主的一次性邀请码。 */
async function matchJoinCode(tx, { first, input, t, configOk }) {
  // 评审5 P2-1：带 _openid 的 secret 是小程序端写入的，里面的开店码 / 邀请码一律不认（告警在 joinAdmin 事务外补记）
  const secret = trustedDoc(await txGet(tx, 'settings', 'secret'));
  if (first) {
    const bootstrap = String(
      (secret && secret.bootstrapCode) ||
        (!(secret && secret.bootstrapUsedAt) && process.env.ADMIN_BOOTSTRAP_CODE) ||
        '',
    );
    if (!sameCode(input, bootstrap)) return null;
    // 评审3 P3-2：太弱的开店码（1234、纯数字等）一律不生效；只有输入的正是这个码时才告诉对方原因，乱试的人看不到。
    if (inviteWeakness(bootstrap)) return { kind: 'weakBootstrap' };
    const patch = { bootstrapCode: '', bootstrapUsedAt: t, bootstrapUsedBy: '' };
    return { kind: 'bootstrap', patch, exists: !!secret };
  }
  const st = inviteState(secret, t, configOk);
  if (!st.active || !sameCode(input, st.code)) return { kind: 'miss', countGlobal: st.active };
  return { kind: st.oneTime ? 'invite' : 'config', exists: !!secret };
}
async function recordJoinFail(tx, u, ref, t, global, { countGlobal = false, strict = false } = {}) {
  // 上一次输错已经是很久以前的事（超过锁定时长）就重新计数，偶尔手滑不会攻成一次锁定
  const recent = u && u.joinFailAt > t - JOIN_LOCK_MIN * 60e3;
  const fails = (recent ? u.joinFails || 0 : 0) + 1;
  // 严格模式下输错一次就个人锁一小时
  const lock = fails >= JOIN_MAX_FAILS || strict;
  const patch = { joinFails: lock ? 0 : fails, joinFailAt: t, joinLockedUntil: lock ? t + JOIN_LOCK_MIN * 60e3 : 0 };
  if (u) await ref.update({ data: patch });
  else await ref.set({ data: { role: 'customer', createdAt: t, ...patch } });
  // 开店码阶段、没有可用邀请码时的输错不计入全店，也不动已有的严格模式
  if (countGlobal) {
    const inWindow = global && global.windowAt > t - 60 * 60e3;
    const gFails = (inWindow ? global.fails || 0 : 0) + 1;
    const gLock = gFails >= GLOBAL_MAX_FAILS;
    const keepLock = global && global.lockedUntil > t ? global.lockedUntil : 0;
    await tx
      .collection('counters')
      .doc(GLOBAL_ID)
      .set({
        data: {
          windowAt: inWindow ? global.windowAt : t,
          fails: gLock ? 0 : gFails,
          lockedUntil: gLock ? t + JOIN_LOCK_MIN * 60e3 : keepLock,
          lastLockAt: gLock ? t : (global && global.lastLockAt) || 0,
        },
      });
  }
  return { left: JOIN_MAX_FAILS - fails, lockedMin: lock ? JOIN_LOCK_MIN : 0, strict };
}

async function joinAdmin(openid, { code, nickname }) {
  const t = now();
  const input = str(code, 40);
  // 店里还一个店员都没有：只能用一次性开店码（settings/secret.bootstrapCode，或云函数环境变量 ADMIN_BOOTSTRAP_CODE）成为店主，
  // 普通邀请码在首位店主出现前不生效；开店码、邀请码都在下面的事务里核销，并发也只有一个人成功。
  // 评审5 P2-1：只数服务端写入的店员（客户端自写的 role=admin 不算）；顺带对可疑的 secret 告警
  const first = !(await admins()).length;
  await getServerDoc('settings', 'secret');
  const configOk = first ? false : await configInviteAllowed();
  // 「查次数 → 比对 → 记一笔」放在同一个事务里：同时发很多次请求也只能一次一次地算，绕不过次数限制。
  // 注意事务里不能直接抛错（会把刚记的失败次数一起回滚），所以先把结果带出来再报错。
  const r = await txn(async (tx) => {
    const ref = tx.collection('users').doc(openid);
    // 评审5 P2-1：自己从小程序端写的 users 文档按不存在处理，下面 set 整文档覆盖掉伪造字段
    const u = trustedDoc(await txGet(tx, 'users', openid));
    if (u && u.joinLockedUntil > t) return { lockedMin: Math.ceil((u.joinLockedUntil - t) / 60e3) };
    const global = await txGet(tx, 'counters', GLOBAL_ID);
    // 评审3 P3-3：全店计数只管店员邀请码；店里还没有店员时（开店码）不受影响，否则任何顾客都能让店开不起来。
    // 开店码仍受个人 5 次锁，且必须足够强（P3-2），逐个微信号去猜不现实。
    // 评审4 P3-1：严格模式不挡输对的人，只让输错的人立刻个人锁定。
    const strict = !first && !!global && global.lockedUntil > t;
    const hit = input ? await matchJoinCode(tx, { first, input, t, configOk }) : null;
    if (!hit || hit.kind === 'miss')
      return recordJoinFail(tx, u, ref, t, global, { countGlobal: !!hit && hit.countGlobal, strict });
    if (hit.kind === 'weakBootstrap') return { weakBootstrap: true };
    // 已经是店员的人再输一次：只更新称呼，不动加入时间和店主身份，也不消耗一次性邀请码
    const already = auth.isAdminUser(u);
    const secretRef = tx.collection('settings').doc('secret');
    if (hit.kind === 'bootstrap') {
      const patch = { ...hit.patch, bootstrapUsedBy: openid };
      if (hit.exists) await secretRef.update({ data: patch });
      else await secretRef.set({ data: patch });
    } else if (hit.kind === 'invite' && !already)
      await secretRef.update({ data: { inviteUsedAt: t, inviteUsedBy: openid } });
    const data = {
      role: 'admin',
      nickname: str(nickname, 20) || (already && u.nickname) || '店员',
      joinFails: 0,
      joinLockedUntil: 0,
    };
    if (!already) Object.assign(data, { createdAt: t, owner: first });
    if (u) await ref.update({ data });
    else await ref.set({ data });
    return { ok: true };
  });
  if (r.ok) return { isAdmin: true };
  if (r.weakBootstrap)
    bad(
      '开店码太简单，已停用：请到云开发数据库 settings/secret 把 bootstrapCode 换成 8 位以上、字母数字混合、无 1234 这类连续字符的新码（环境变量 ADMIN_BOOTSTRAP_CODE 同理）',
    );
  if (r.strict) bad(`最近有人在乱试邀请码，现在每个微信只能试一次：请向店主确认邀请码，${r.lockedMin} 分钟后再试`);
  if (r.lockedMin) bad(`输错太多次了，请 ${r.lockedMin} 分钟后再试`);
  bad(`邀请码不对或已失效，还能试 ${r.left} 次`);
}

const isAdmin = auth.isAdmin;

async function staff(openid) {
  const list = await admins();
  const owner = ownerIn(list);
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
  const owner = await ensureOwnerMark(list);
  if (id === owner._id) bad('店主不能被移除，要先把店主交给别的店员');
  if (openid !== owner._id && id !== openid) bad('只有店主可以移除别的店员', 403);
  await C('users')
    .doc(id)
    .update({ data: { role: 'customer', owner: false } });
  return { ok: true };
}
/** 把店主交给另一位店员（自己变回普通店员）：两处标记在同一个事务里改，中途失败不会出现两个店主或没有店主（P3-4）。 */
async function transferOwner(openid, { id }) {
  const list = await admins();
  const owner = await ensureOwnerMark(list);
  if (!owner || owner._id !== openid) bad('只有店主可以操作', 403);
  if (id === openid || !list.some((u) => u._id === id)) bad('只能交给店里的其他店员');
  await txn(async (tx) => {
    const [me, next] = [await txGet(tx, 'users', openid), await txGet(tx, 'users', id)];
    if (!me || me.role !== 'admin' || !me.owner) bad('只有店主可以操作', 403);
    if (!next || next.role !== 'admin') bad('只能交给店里的其他店员');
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
// 来源/履约方式、资金锁判断统一在 order-model（评审2 P2-8）：此前这里的副本不认 local 别名、没有 mode 回退。
const { fulfillmentOf, sourceOf, hasFinancialLock, isMockOrder } = require('./order-model');
const netReceived = (o) => Math.max(0, (o.paidAmount == null ? o.total || 0 : o.paidAmount) - (o.refundAmount || 0));
const netQty = (o, i) => (o.status === 'refunded' ? 0 : Math.max(0, i.qty - (i.refundedQty || 0)));
const netItemAmount = (o, i) =>
  o.status === 'refunded'
    ? 0
    : Math.max(0, (i.netAmount == null ? i.price * i.qty : i.netAmount) - (i.refundedAmount || 0));
function assertNoFinancialLock(o) {
  if (hasFinancialLock(o)) bad('这单有改单或退款正在处理，请先完成');
  if (isMockOrder(o) && !pay.isMock()) bad('测试订单不能在正式营业中交付，请使用真实付款订单');
  if (o.paidAfterCancel) bad('这单是取消后晚到的付款，请先退款或人工核对库存后再处理');
}

// ---------- 统计 ----------
const DAY = 24 * 3600e3;
const TIMER_STALE_MIN = 30; // 定时任务每 2 分钟跑一次；这么久没动静就当它没在运行

// 待处理订单按履约方式分组的查询条件（兼容旧 type 字段），首页只做 count()。
const PENDING_KINDS = {
  instore: { fulfillment: IN_STORE, legacy: IN_STORE },
  courier: { fulfillment: ['courier', 'delivery'], legacy: ['delivery'] },
  express: { fulfillment: ['express', 'mail'], legacy: ['mail', 'group'] },
};
function pendingWhere(kind) {
  const k = PENDING_KINDS[kind];
  const conds = [
    { status: 'paid', archived: _.neq(true) },
    _.or([{ fulfillment: _.in(k.fulfillment) }, { fulfillment: _.exists(false), type: _.in(k.legacy) }]),
  ];
  if (!pay.isMock()) conds.push({ mock: _.neq(true), transactionId: _.neq('MOCK') });
  return _.and(conds);
}
/**
 * 评审4 P3-9：到店单（堂食/自取，普通与团购）超过领取时间仍未核销的提醒。不自动结案：顾客可能确实没来取，
 * 自动完成会让营收/会员消费与实际不符，留给店员核销、延长领取或退款。
 * 领取截止：团购取 max(延长后截止, 领取窗口结束)；普通预约自取取预约时间 + 2 小时；其余（堂食、未预约自取）付款后 12 小时。
 */
const OVERDUE_AFTER_PICKUP_MS = 2 * 3600e3;
const OVERDUE_DEFAULT_MS = 12 * 3600e3;
function inStoreDeadline(o) {
  const group = Math.max(Number(o.pickupExtendedUntil) || 0, Number(o.pickupEndAt) || 0);
  if (group) return group;
  if (Number(o.pickupAt) > 0) return Number(o.pickupAt) + OVERDUE_AFTER_PICKUP_MS;
  return (Number(o.paidAt) || 0) + OVERDUE_DEFAULT_MS;
}
/**
 * 评审5-订单 P3-3：按领取截止时间本身筛选，不再取最早付款的 100 单再过滤（提前很久付款的团购单会把真正超时的单挤掉）。
 * 截止时间由三种依据之一决定（与 inStoreDeadline 同口径），各自一条按依据字段排序的查询，用 count() 计总数、取最早 10 单展示：
 * 团购领取窗口（pickupEndAt，延长后取较晚者）、普通预约自取（pickupAt + 2 小时）、其余（付款后 12 小时）。
 */
const unset = (field) => _.or([{ [field]: _.exists(false) }, { [field]: 0 }]);
function overdueQueries(t) {
  const base = [pendingWhere('instore'), unset('verificationAt')];
  return [
    {
      field: 'pickupEndAt',
      where: _.and([
        ...base,
        { pickupEndAt: _.gt(0) },
        { pickupEndAt: _.lt(t) },
        _.or([{ pickupExtendedUntil: _.exists(false) }, { pickupExtendedUntil: _.lt(t) }]),
      ]),
    },
    {
      field: 'pickupAt',
      where: _.and([
        ...base,
        unset('pickupEndAt'),
        { pickupAt: _.gt(0) },
        { pickupAt: _.lt(t - OVERDUE_AFTER_PICKUP_MS) },
      ]),
    },
    {
      field: 'paidAt',
      where: _.and([...base, unset('pickupEndAt'), unset('pickupAt'), { paidAt: _.lt(t - OVERDUE_DEFAULT_MS) }]),
    },
  ];
}
async function overdueInStore() {
  const t = now();
  const parts = await Promise.all(
    overdueQueries(t).map(async (q) => {
      const [list, total] = await Promise.all([
        C('orders').where(q.where).orderBy(q.field, 'asc').orderBy('_id', 'asc').limit(10).get(),
        C('orders').where(q.where).count(),
      ]);
      return { list: list.data, total: total.total };
    }),
  );
  const list = parts
    .flatMap((x) => x.list)
    .filter((o) => inStoreDeadline(o) < t)
    .sort((a, b) => inStoreDeadline(a) - inStoreDeadline(b));
  return {
    overdueInStore: parts.reduce((n, x) => n + x.total, 0),
    overdueInStoreOrders: list.slice(0, 10).map((o) => ({
      _id: o._id,
      orderNo: o.orderNo || o._id,
      pickupNo: o.pickupNo || '',
      deadline: inStoreDeadline(o),
    })),
  };
}
async function dashboard(openid) {
  const start = cnDayStart();
  // 评审5-UI P3-13：部署级告警（内部密钥、内部调用被拒、定时心跳、维护失败）只返回给店主，店员处理不了
  const ownerP = openid ? auth.isOwner(openid) : Promise.resolve(true);
  const [
    today,
    pendingDinein,
    pendingDelivery,
    pendingShip,
    unpaid,
    secret,
    beat,
    testCount,
    authAlerts,
    maintenanceState,
    keyMissing,
    courier,
    transport,
    changePayments,
    overdue,
    keyWeak,
    shipmentAttention,
    workerOk,
  ] = await Promise.all([
    getAllCapped(
      C('orders')
        .where({
          paidAt: _.gte(start),
          status: _.in([...PAID_STATES, 'refunded']),
          mock: _.neq(true),
          transactionId: _.neq('MOCK'),
        })
        .orderBy('paidAt', 'asc')
        .orderBy('_id', 'asc'),
      Infinity,
    ),
    C('orders').where(pendingWhere('instore')).count(),
    C('orders').where(pendingWhere('courier')).count(),
    C('orders').where(pendingWhere('express')).count(),
    C('orders').where({ status: 'unpaid' }).count(),
    getServerDoc('settings', 'secret'),
    getDoc('counters', 'timer'),
    C('orders')
      .where(
        _.and([
          { paidAt: _.gte(start), status: _.in([...PAID_STATES, 'refunded']) },
          _.or([{ mock: true }, { transactionId: 'MOCK' }]),
        ]),
      )
      .count(),
    auth.internalAuthAlerts(), // 评审3 P2-2：内部调用被拒（缺密钥 / 不一致）逐条提醒，按来源云函数各一条
    getDoc('counters', 'maintenance-state'),
    auth.internalKeyMissing(),
    require('./fulfillment').courierCancelAlert(),
    require('./fulfillment').transportExceptionAlert(),
    require('./changes').awaitingChangePayments(), // 评审4 P2-3：等顾客补款的改单
    overdueInStore(), // 评审4 P3-9：到店单超过领取时间未核销
    auth.internalKeyWeak(), // 评审4 P3-2
    require('./fulfillment').shipmentAttentionAlert(), // 评审6-订单 P2-1：运单失败/卡住
    require('./fulfillment').fulfillmentWorkerOk(), // 评审6-订单 P2-1：fulfillmentWorker 心跳
  ]);
  const owner = await ownerP;
  const todayOrders = today.rows;
  const income = todayOrders.reduce((s, o) => s + netReceived(o), 0);
  const invite = inviteState(secret, now(), await configInviteAllowed());
  return {
    todayCount: todayOrders.length,
    todayIncome: income,
    todayTruncated: today.truncated, // 评审3 P3-12：读到上限时首页注明“只统计了前若干单”
    testCount: testCount.total,
    pendingDinein: pendingDinein.total,
    pendingDelivery: pendingDelivery.total,
    pendingShip: pendingShip.total,
    unpaid: unpaid.total,
    mockPay: pay.isMock(),
    // 只在有一个还能用的弱邀请码时提醒（一次性邀请码平时没有可用码是正常状态）
    weakInviteCode: invite.active && isWeakCode(invite.code),
    internalKeyMissing: owner ? keyMissing : false,
    internalKeyWeak: owner ? keyWeak : false,
    internalAuthAlerts: owner ? authAlerts : [],
    // 「超时未付款自动取消」「每天自动补货」都靠定时任务；它没在跑时在首页提醒店主（店员不返回，null）
    timerOk: owner ? !!beat && beat.at > now() - TIMER_STALE_MIN * 60e3 : null,
    // 评审6-订单 P2-1：api 心跳正常不代表运单在推进；fulfillmentWorker 心跳单独看（店员不返回，null）
    fulfillmentWorkerOk: owner ? workerOk : null,
    // 评审3 P2-9：心跳正常不等于维护成功；某个子任务连续失败达到阈值单独提醒“维护任务异常”
    maintenanceAlerts: owner ? maintenanceAlerts(maintenanceState) : [],
    ...courier, // O4-P2：跑腿被配送平台取消、待重新发单
    ...transport, // O5-P2-1：退签/退回/返回中等运单异常
    ...shipmentAttention, // 评审6-订单 P2-1：运单需处理（失败、待核对、排队过久、物流订阅失败）
    awaitingChangePayments: changePayments,
    ...overdue,
  };
}

const MAINTENANCE_ALERT_FAILS = 3;
const MAINTENANCE_NAMES = {
  changes: '撤销超时改单',
  expire: '超时未付款取消',
  restock: '每日自动补货',
  finance: '退款核对与资金对账',
  labels: '打印任务超时处理',
};
/** 维护子任务连续失败 ≥3 轮：逐条给出任务名、次数与最近错误（截断），详细记录在 errors（scope=maintenance）。 */
function maintenanceAlerts(state) {
  const fails = state && state.fails && typeof state.fails === 'object' ? state.fails : {};
  const last = state && state.lastError && typeof state.lastError === 'object' ? state.lastError : {};
  return Object.keys(fails)
    .filter((k) => Number(fails[k]) >= MAINTENANCE_ALERT_FAILS)
    .sort()
    .map((task) => {
      const msg = String((last[task] && last[task].msg) || '').slice(0, 60);
      return {
        task,
        fails: Number(fails[task]),
        at: Number(last[task] && last[task].at) || 0,
        text: (MAINTENANCE_NAMES[task] || task) + '连续失败 ' + Number(fails[task]) + ' 轮' + (msg ? '：' + msg : ''),
      };
    });
}

/**
 * 资金流水净额：优先用聚合一次算出，不支持聚合时分页累加；分页读到上限时 truncated=true 交给前端提示，
 * 不能悄悄少算（评审4-code P3-5）。
 */
async function cashFlowSince(start) {
  const { sum, truncated } = await sumFields(
    'ledger',
    { createdAt: _.gte(start), mock: _.neq(true) },
    { sum: 'cashDelta' },
  );
  return { sum, truncated };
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
        .orderBy('_id', 'asc')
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
  const [cashFlow, testCount] = await Promise.all([
    cashFlowSince(start),
    C('orders')
      .where(
        _.and([
          { paidAt: _.gte(start), status: _.in([...PAID_STATES, 'refunded']) },
          _.or([{ mock: true }, { transactionId: 'MOCK' }]),
        ]),
      )
      .count(),
    require('./fulfillment').courierCancelAlert(),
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
    cashFlow: cashFlow.sum,
    cashFlowTruncated: cashFlow.truncated,
    testCount: testCount.total,
    truncated: actualTotal > total,
  };
}

// ---------- 订单 ----------
async function adminOrders({ tab = 'dinein', page = 0, groupId, since, includeArchived = false }) {
  const base = includeArchived ? {} : { archived: _.neq(true) };
  if (groupId) base.groupId = str(groupId, 64); // 评审4 P3-7：与其他店员查询一致先转字符串，对象不会变成嵌套字段匹配
  if (since) base.paidAt = _.gt(int(since));
  const meanings = { dinein: ['dinein', 'pickup'], delivery: ['courier', 'delivery'], ship: ['express', 'mail'] };
  const others = {
    shipped: { status: 'shipped' },
    done: { status: _.in(['completed', 'refunded']) },
    all: { status: _.neq('unpaid') },
  };
  const has = (m, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(m, k); // tab='constructor' 等原型键不当成筛选
  let where;
  if (has(meanings, tab)) {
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
  } else where = { ...base, ...(has(others, tab) ? others[tab] : { status: _.neq('unpaid') }) };
  const asc = tab === 'dinein' || tab === 'delivery' || tab === 'ship'; // 待处理按先来后到
  const r = await C('orders')
    .where(where)
    .orderBy(asc ? 'paidAt' : 'createdAt', asc ? 'asc' : 'desc')
    .orderBy('_id', asc ? 'asc' : 'desc')
    .skip(Math.max(0, int(page)) * 20)
    .limit(20)
    .get();
  return r.data.map(stripOrder);
}

async function adminOrder({ id, includeArchived = false }) {
  const o = await getDoc('orders', id);
  if (!o || (o.archived && !includeArchived)) bad('订单不存在');
  return require('./orders').enrichOrder(o);
}

// 删除订单：只允许删已经结束的单（已取消/已完成/已退款）。
// 还在「待出餐 / 待发货 / 已发货」的单必须先处理完，避免把正在进行的生意删掉；
// 未付款的单也不能删：它还占着库存，要等超时自动取消（库存那时才还回去）之后再删。
const DELETABLE = ['cancelled', 'completed', 'refunded'];
async function deleteOrder({ id }, operator = '') {
  // 评审5-订单 P3-6：已制作退款待返库存的单不归档（退款单只追加，事务外按订单号查一次即可）
  const refunds = await C('refunds')
    .where({ orderId: str(id, 64) || '-' })
    .get();
  const unreturned = refunds.data.some((r) => r.status === 'success' && r.requiresReturn && !r.stockReturned);
  // 评审3 P2-3 / P3-11：事务内重读再归档，记录操作者与时间。
  await txn(async (tx) => {
    const o = await txGet(tx, 'orders', str(id, 64) || '-');
    if (!o) bad('订单不存在');
    if (o.status === 'unpaid') bad('这单还没付款，超时会自动取消，取消后再删');
    if (!DELETABLE.includes(o.status)) bad('这单还没处理完，先出餐或发货，再删除');
    if (o.archived) bad('订单不存在');
    // 评审5-订单 P3-6：退款/改单进行中、取消后到账待处理、已制作退款待返库的单先处理完再归档
    if (hasFinancialLock(o) || o.shippingRefundBatchId) bad('这单还有退款或改单在处理，处理完再删除');
    if (o.paidAfterCancel) bad('这单取消后又收到付款，请先在资金页核实处理再删除');
    if (unreturned) bad('这单有已退款但还没返库存的商品，请先在订单详情处理返库再删除');
    await tx
      .collection('orders')
      .doc(o._id)
      .update({ data: { archived: true, archivedAt: now(), archivedBy: String(operator || '') } });
  });
  return { ok: true };
}

async function restoreOrder({ id }, operator = '') {
  await txn(async (tx) => {
    const o = await txGet(tx, 'orders', str(id, 64) || '-');
    if (!o || !o.archived) bad('订单未归档');
    await tx
      .collection('orders')
      .doc(o._id)
      .update({ data: { archived: false, restoredAt: now(), restoredBy: String(operator || '') } });
  });
  return { ok: true };
}

/** 店员确认出餐/取走；资金锁检查与状态更新在同一事务。 */
/**
 * 店员手工“出餐/取走”。O15：没有出示核销码的手工确认，核销记录标明 via=serve、manual=true 并带原因（前端可传 reason，未传记默认原因），
 * 与扫码核销同用订单 id 作键；领取窗口与扫码一致。是否强制要求核销码由店主决定（见交接文档），目前保持店员可手工确认。
 */
/** 北京时间“11月28日 10:00”。 */
function cnDayTime(ts) {
  const d = new Date(ts + 8 * 3600e3);
  return d.getUTCMonth() + 1 + '月' + d.getUTCDate() + '日 ' + cnHM(ts);
}
/** 手工出餐/取走的领取窗口，与扫码核销一致。 */
async function assertServeWindow(tx, o) {
  // 评审6-订单 P1-1：领取窗口只约束“到店核销”这一刻。已在窗口内核销（verifyOrder 已查过窗口）的团购堂食，
  // 制作完成时窗口已过也要能出餐/完成，否则订单既不能出餐、又因已核销不能延长，永远停在进行中。
  if (o.verificationAt) return;
  // 评审5-订单 P3-2：领取开始前与扫码核销一样拒绝（旧单没有快照时看团上的时间）。
  const g = !int(o.pickupStartAt) && o.groupId ? await txGet(tx, 'groups', o.groupId) : null;
  const startAt = int(o.pickupStartAt || (g && g.pickupStartAt));
  if (startAt && now() < startAt) bad('还没到约定的领取时间（' + cnDayTime(startAt) + ' 起），不能提前出餐或取走');
  // P3-5：领取窗口与扫码核销一致，过期须先延长领取时间或退款，店员“取走”不能绕过。
  const endAt = Math.max(Number(o.pickupExtendedUntil) || 0, Number(o.pickupEndAt) || 0); // O4-P2：改团同步后取较晚者
  if (endAt && now() > endAt) bad('已经超过约定的领取时间，请先延长领取时间或退款');
}
async function serveOrder({ id, reason }, operator) {
  const why = str(reason, 60) || '店员手工确认出餐/取走';
  let original;
  await txn(async (tx) => {
    const o = await txGet(tx, 'orders', id);
    if (!o || !IN_STORE.includes(fulfillmentOf(o)) || o.status !== 'paid') bad('订单状态不对');
    assertNoFinancialLock(o);
    if (sourceOf(o) === 'group' && fulfillmentOf(o) === 'dinein' && !o.verificationAt) bad('预约堂食请先到店核销');
    if (o.schemaVersion === 3 && fulfillmentOf(o) === 'pickup' && !o.readyAt) bad('请先备好商品再核销取走');
    await assertServeWindow(tx, o);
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
    // P3-5：核销记录与扫码核销同一个键（订单 id），对账按订单查一处即可。
    if (!o.verificationAt)
      await tx
        .collection('verifications')
        .doc(id)
        .set({
          data: {
            orderId: id,
            code: o.verificationCode || '',
            verifiedAt: now(),
            verifiedBy: operator || '',
            fulfillment: fulfillmentOf(o),
            via: 'serve',
            manual: true,
            reason: why,
            items: require('./order-model')
              .remaining(o)
              .map((i) => ({ lineId: i.lineId || '', productId: i.productId, skuId: i.skuId, qty: i.qty })),
          },
        });
  });
  return { ok: true, notified: fulfillmentOf(original) === 'dinein' ? await notify.send('ready', original) : false };
}

/** 历史订单手工发货兜底，自动运单须在履约管理操作。 */
async function shipOrder({ id, expressCompany, expressNo }, operator = '') {
  const no = str(expressNo, 40);
  if (!no) bad('请填写快递单号');
  const company = str(expressCompany, 20) || '顺丰速运';
  let original,
    first = false;
  await txn(async (tx) => {
    const o = await txGet(tx, 'orders', id);
    if (!o || fulfillmentOf(o) !== 'express' || !['paid', 'shipped'].includes(o.status)) bad('订单状态不对');
    assertNoFinancialLock(o);
    if (o.shipmentId) bad('这单已有运单，请在发货管理中处理');
    original = o;
    first = o.status === 'paid';
    // 评审3 P2-3：手工填单号记操作者；首次发货记 shippedBy，之后改单号记 expressNoBy/expressNoAt。
    await tx
      .collection('orders')
      .doc(id)
      .update({
        data: {
          status: 'shipped',
          expressCompany: company,
          expressNo: no,
          shippedAt: o.shippedAt || now(),
          shippedBy: o.shippedBy || String(operator || ''),
          shipVia: o.shipVia || 'manual',
          expressNoBy: String(operator || ''),
          expressNoAt: now(),
          deliveryCostIncurred: true,
          ...(o.awaitingReshipAt ? { awaitingReshipAt: 0, logisticsExceptionAt: 0, logisticsStatus: '' } : {}),
        },
      });
  });
  return {
    ok: true,
    notified: first ? await notify.send('shipped', { ...original, expressCompany: company, expressNo: no }) : false,
  };
}

async function completeOrder({ id, reason }, operator) {
  const prior = await getDoc('orders', id);
  if (prior && IN_STORE.includes(fulfillmentOf(prior))) return serveOrder({ id, reason }, operator);
  await txn(async (tx) => {
    const o = await txGet(tx, 'orders', id);
    if (!o || !['paid', 'shipped'].includes(o.status)) bad('订单状态不对');
    assertNoFinancialLock(o);
    // 配送单由运单状态驱动：已取号或待揽收的包裹未交寄，不能直接完成。
    if (o.shipmentId) {
      const s = await txGet(tx, 'shipments', o.shipmentId);
      if (!s || !(s.handedOverAt || ['in_transit', 'completed'].includes(s.state)))
        bad('运单还没有交寄，请先在发货管理确认交寄或取消运单');
    } else if (o.fulfillmentLocked) bad('配送任务处理中，请在发货管理处理');
    else if (fulfillmentOf(o) === 'express' && o.status !== 'shipped') bad('快递订单请先填写快递单号发货，再完成');
    await tx
      .collection('orders')
      .doc(id)
      .update({ data: { status: 'completed', finishedAt: now(), completedBy: operator || '' } });
  });
  return { ok: true };
}

/** 开团汇总：备货清单 + 发货名单 */
async function groupSummary({ id }) {
  const g = await getDoc('groups', id);
  if (!g) bad('团不存在');
  const where = { groupId: id, status: _.in(PAID_STATES) };
  if (!pay.isMock()) Object.assign(where, { mock: _.neq(true), transactionId: _.neq('MOCK') });
  const { rows: orders, truncated } = await getAllCapped(
    C('orders').where(where).orderBy('paidAt', 'asc').orderBy('_id', 'asc'),
    Infinity,
  );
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
    truncated, // 评审3 P3-12：订单超过读取上限时页面提示汇总不完整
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
  return { fileID: up.fileID };
}

// ---------- 设置 ----------
// 顾客联系店家、付款金额和充值本金都依赖这些设置，只有店主能改；营业时间、公告、商品展示等日常设置店员可改。
const IMAGE_KEYS = ['brandStoryImage', 'contactQrcode', 'brandStoryBlocks']; // 已存图片原样提交不拦（评审3 P3-6）
const OWNER_SETTINGS = [
  'shopName',
  'phone',
  'contactPhone',
  'contactQrcode',
  'address',
  'latitude',
  'longitude',
  'shippingFee',
  'freeShippingOver',
  'fullReduceTiers',
  'deliveryTiers',
  'deliveryMaxM',
  'deliveryFreeOver',
  'rechargeOpen',
  'topupTiers',
  'memberLevels',
];
async function saveSettings({ settings }, openid) {
  const old = await getSettings();
  const data = cleanSettings(settings || {}, storedImages(IMAGE_KEYS.map((k) => old[k])));
  // 店主专属（评审2 P2-3）：联系方式、地址、运费满减、充值会员等，店员原样提交（值没变）不拦，改了才要店主。
  const changed = OWNER_SETTINGS.filter((k) => k in data && JSON.stringify(data[k]) !== JSON.stringify(old[k]));
  const ownerAtStart = await auth.isOwner(openid);
  if (changed.length && !ownerAtStart) bad('联系电话、二维码、地址、运费满减、充值会员等设置只有店主可以修改', 403);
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
  // 评审3 P3-11：只写这次提交的项（事务内按当前文档 update），并发保存不同项不会用旧值互相覆盖。
  // 评审5 P3-1：店主字段的检查与写入放在同一事务：事务内重读设置和本人身份，店员只写自己可改的字段，
  // 原样带回的店主字段直接丢掉，不会把店主刚改的新值覆盖回旧值；期间店主已转交给别人也按店员处理。
  await txn(async (tx) => {
    const cur = await txGet(tx, 'settings', 'shop');
    const me = trustedDoc(await txGet(tx, 'users', openid));
    const ownerNow = ownerAtStart && !!me && me.role === 'admin' && me.owner !== false;
    const write = { ...data };
    if (!ownerNow) {
      const base = { ...old, ...(cur || {}) };
      for (const k of OWNER_SETTINGS) {
        if (!(k in write)) continue;
        const same = (v) => JSON.stringify(write[k]) === JSON.stringify(v);
        if (!same(old[k]) && !same(base[k]))
          bad('联系电话、二维码、地址、运费满减、充值会员等设置只有店主可以修改', 403);
        delete write[k];
      }
    }
    if (cur)
      await tx
        .collection('settings')
        .doc('shop')
        .update({ data: { ...write, updatedAt: now() } });
    else
      await tx
        .collection('settings')
        .doc('shop')
        .set({ data: { ...old, ...write, updatedAt: now() } });
  });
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
  shipOrder,
  completeOrder,
  deleteOrder,
  groupSummary,
  tableQrcode,
  saveSettings,
  requireOwner,
  restoreOrder,
  inviteWeakness,
  OWNER_SETTINGS,
  inStoreDeadline,
};
