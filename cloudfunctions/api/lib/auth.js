// 身份与内部调用鉴权（评审2 P2-1、P2-8）：店员/店主判断和内部入口共享密钥都只在这里实现一份。
// 只依赖 common 和 pay（模拟环境判断），不依赖任何业务模块，admin / finance / fulfillment / label-printing 都从这里取。
const crypto = require('crypto');
const { C, bad, now, getDoc, getAll } = require('./common');
const pay = require('./pay');

// ---------- 店员 / 店主 ----------
const admins = () => getAll(C('users').where({ role: 'admin' }).orderBy('_id', 'asc'));
/** 店主：带 owner 标记的店员；旧数据没有标记时按最早加入的店员算（只读，不在读路径里写库）。 */
function ownerIn(list) {
  return list.find((u) => u.owner) || [...list].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0] || null;
}
/** 旧数据补店主标记：只在店员管理等写操作里调用一次，读接口不写库（评审2 P3-4）。 */
async function ensureOwnerMark(list) {
  const owner = ownerIn(list);
  if (owner && !owner.owner) await C('users').doc(owner._id).update({ data: { owner: true } });
  return owner;
}
async function isAdmin(openid) {
  if (!openid) return false;
  const u = await getDoc('users', openid);
  return !!u && u.role === 'admin';
}
async function requireAdmin(openid) {
  if (!(await isAdmin(openid))) bad('没有管理权限', 403);
}
async function isOwner(openid) {
  if (!openid) return false;
  const owner = ownerIn(await admins());
  return !!owner && owner._id === openid;
}
async function requireOwner(openid) {
  if (!(await isOwner(openid))) bad('只有店主可以操作', 403);
}

// ---------- 内部入口共享密钥 ----------
// payNotify / logisticsNotify / printBridge / fulfillmentWorker 调 api 时带上同一个云函数环境变量 INTERNAL_KEY。
// api 先校验密钥再处理内部 action；不再只凭“没有 OPENID”就相信调用方（HTTP 访问、匿名访问也没有 OPENID）。
const INTERNAL_KEY_ENV = 'INTERNAL_KEY';
const INTERNAL_ACTIONS = ['__payNotify', '__logisticsNotify', '__fulfillmentWorker', '__labelPrinterBridge'];
const internalKey = () => String(process.env[INTERNAL_KEY_ENV] || '');
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
const sameSecret = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

async function recordInternalAlert(action, reason) {
  // 固定一个文档覆盖写：后台首页据此提醒店主，不会被刷出大量记录。
  try {
    await C('counters').doc('internal-auth-alert').set({ data: { at: now(), action: String(action).slice(0, 40), reason } });
  } catch (e) {
    console.error('internal auth alert write failed', e && e.message);
  }
}
/**
 * 校验内部调用。返回 { ok, trusted }：trusted=true 表示密钥已核对，调用方提供的 clientIp 等信封字段才可信。
 * 没配置 INTERNAL_KEY：只有模拟收款的测试环境放行（trusted=false），正式环境拒绝并写清楚日志。
 */
async function checkInternalCall(event, openid) {
  const action = event && event.action;
  if (openid) return { ok: false, reason: 'openid' };
  const key = internalKey();
  if (!key) {
    if (pay.isMock()) return { ok: true, trusted: false };
    console.error('[内部入口] 云函数环境变量 INTERNAL_KEY 未配置，已拒绝 ' + action +
      '。请按 docs/上线指南.md 给 api、payNotify、logisticsNotify、printBridge、fulfillmentWorker 配置同一个 INTERNAL_KEY。');
    await recordInternalAlert(action, 'unconfigured');
    return { ok: false, reason: 'unconfigured' };
  }
  const given = event && event.internalKey;
  if (typeof given !== 'string' || !given || !sameSecret(given, key)) {
    console.error('[内部入口] 共享密钥缺失或不匹配，已拒绝 ' + action);
    return { ok: false, reason: 'bad-key' };
  }
  return { ok: true, trusted: true };
}
/** 后台首页提醒：正式环境没配内部密钥时，支付回调、物流回调、打印桥都会被拒绝。 */
const internalKeyMissing = () => !internalKey() && !pay.isMock();

module.exports = {
  admins, ownerIn, ensureOwnerMark, isAdmin, requireAdmin, isOwner, requireOwner,
  INTERNAL_KEY_ENV, INTERNAL_ACTIONS, checkInternalCall, internalKeyMissing,
};
