// 身份与内部调用鉴权（评审2 P2-1、P2-8）：店员/店主判断和内部入口共享密钥都只在这里实现一份。
// 只依赖 common 和 pay（模拟环境判断），不依赖任何业务模块，admin / finance / fulfillment / label-printing 都从这里取。
const crypto = require('crypto');
const {
  C,
  bad,
  now,
  getDoc,
  getAll,
  txn,
  txGet,
  cnHM,
  logError,
  clientWritten,
  getServerDoc,
  serverDoc,
} = require('./common');
const pay = require('./pay');

// ---------- 店员 / 店主 ----------
// 评审5 P2-1：小程序端写入的 users 文档（带 _openid）不算店员，告警后剔除，免得自写 role/owner 冒充店员或店主。
async function admins() {
  const list = await getAll(C('users').where({ role: 'admin' }).orderBy('_id', 'asc'));
  const kept = [];
  for (const u of list) if (await serverDoc('users', u._id, u)) kept.push(u);
  return kept;
}
/** 店主：带 owner 标记的店员；旧数据没有标记时按最早加入的店员算（只读，不在读路径里写库）。 */
function ownerIn(list) {
  return list.find((u) => u.owner) || [...list].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0] || null;
}
/** 旧数据补店主标记：只在店员管理等写操作里调用一次，读接口不写库（评审2 P3-4）。 */
async function ensureOwnerMark(list) {
  const owner = ownerIn(list);
  if (owner && !owner.owner)
    await C('users')
      .doc(owner._id)
      .update({ data: { owner: true } });
  return owner;
}
/** 已读到的用户文档是不是店员：店员判断只在这里写（评审4-code P3-3）。 */
const isAdminUser = (u) => !!u && u.role === 'admin' && !clientWritten(u);
async function isAdmin(openid) {
  if (!openid) return false;
  return isAdminUser(await getServerDoc('users', openid));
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
// 评审4 P3-2：正式环境的 INTERNAL_KEY 至少 32 位、不同字符不少于 10 个（`openssl rand -hex 32` 生成的 64 位十六进制满足）；
// 太短或太单调（1、abcabc…、全是同一个字符）一律按“没配置”拒绝并告警，不让弱密钥变成可信内部调用。
const INTERNAL_KEY_MIN_LEN = 32;
const INTERNAL_KEY_MIN_DISTINCT = 10;
const weakKey = (k) => k.length < INTERNAL_KEY_MIN_LEN || new Set(k).size < INTERNAL_KEY_MIN_DISTINCT;
const mockOk = async () => pay.isMock() && (await pay.mockConfirmed());

// 内部 action → 发起调用的云函数（评审3 P2-2：告警写明是哪个云函数被拒，店主知道该去改哪个的环境变量）。
const INTERNAL_SOURCE = {
  __payNotify: 'payNotify',
  __logisticsNotify: 'logisticsNotify',
  __fulfillmentWorker: 'fulfillmentWorker',
  __labelPrinterBridge: 'printBridge',
};
// 原因：unconfigured = api 自己没配 INTERNAL_KEY；weak = api 配的密钥太弱（评审4 P3-2）；missing = 调用方没带密钥（多半是那个云函数没配）；mismatch = 两边的值不一致。
const INTERNAL_ALERT_REASONS = ['unconfigured', 'weak', 'missing', 'mismatch'];
/**
 * 固定一个文档（counters/internal-auth-alert）：顶层是最近一次，sources.<云函数> 按来源各留最近一次和累计次数，
 * 不会被刷出大量记录；只记来源、原因和时间，不记任何密钥内容。后台首页 dashboard 读最近 24 小时的逐条提醒。
 */
async function recordInternalAlert(action, reason) {
  const source = INTERNAL_SOURCE[action] || 'unknown';
  const entry = { at: now(), action: String(action).slice(0, 40), reason, source };
  try {
    await txn(async (tx) => {
      const old = await txGet(tx, 'counters', 'internal-auth-alert');
      const sources = old && old.sources && typeof old.sources === 'object' ? { ...old.sources } : {};
      const prev = sources[source] || {};
      sources[source] = { ...entry, count: (Number(prev.count) || 0) + 1, firstAt: prev.firstAt || entry.at };
      await tx
        .collection('counters')
        .doc('internal-auth-alert')
        .set({ data: { ...entry, sources } });
    });
  } catch (e) {
    await logError('internal-auth', action, e, { reason, source }); // 评审3 P3-13：告警写失败也落库，不只打日志
  }
}
/** 调用链首段为 wx_paycallback（平台注入的 SOURCE，顾客无法伪造）。 */
const isPayCallbackChain = (source) => typeof source === 'string' && source.split(',')[0].trim() === 'wx_paycallback';
/**
 * 校验内部调用。返回 { ok, trusted }：trusted=true 表示密钥已核对，调用方提供的 clientIp 等信封字段才可信。
 * 没配置 INTERNAL_KEY：只有模拟收款的测试环境放行（trusted=false），正式环境拒绝并写清楚日志。
 */
async function checkInternalCall(event, openid, source = '') {
  const action = event && event.action;
  // 评审4 P2-1：微信支付回调链（payNotify 被 wx_paycallback 触发，再调 api，SOURCE 为 "wx_paycallback,scf"）可能带着付款人 OPENID，
  // 只有这一种带 OPENID 的内部调用放行（仍要核对密钥）；其他带 OPENID 的调用（小程序端 wx_client 等）一律拒绝。
  if (openid && !(action === '__payNotify' && isPayCallbackChain(source))) return { ok: false, reason: 'openid' };
  const key = internalKey();
  if (!key) {
    // 评审3 P3-1：与付款一致，模拟环境还要过第二道确认（环境 ID 像测试环境，或 settings/secret.mockPayEnv 等于当前环境），否则按正式环境拒绝。
    if (await mockOk()) return { ok: true, trusted: false };
    console.error(
      '[内部入口] 云函数环境变量 INTERNAL_KEY 未配置，已拒绝 ' +
        action +
        '。请按 docs/上线指南.md 给 api、payNotify、logisticsNotify、printBridge、fulfillmentWorker 配置同一个 INTERNAL_KEY。',
    );
    await recordInternalAlert(action, 'unconfigured');
    return { ok: false, reason: 'unconfigured' };
  }
  // 弱密钥只在通过二次确认的模拟测试环境照常比对（方便本地/测试环境），正式环境拒绝。
  if (weakKey(key) && !(await mockOk())) {
    console.error(
      '[内部入口] 云函数环境变量 INTERNAL_KEY 太弱（要求至少 ' +
        INTERNAL_KEY_MIN_LEN +
        ' 位、不同字符不少于 ' +
        INTERNAL_KEY_MIN_DISTINCT +
        ' 个），已拒绝 ' +
        action +
        '。请按 docs/上线指南.md 重新生成并给5个云函数配置同一个值。',
    );
    await recordInternalAlert(action, 'weak');
    return { ok: false, reason: 'weak-key' };
  }
  const given = event && event.internalKey;
  if (typeof given !== 'string' || !given || !sameSecret(given, key)) {
    const reason = typeof given === 'string' && given ? 'mismatch' : 'missing';
    console.error(
      '[内部入口] 共享密钥' +
        (reason === 'missing' ? '缺失' : '不匹配') +
        '，已拒绝 ' +
        action +
        '（来源 ' +
        (INTERNAL_SOURCE[action] || 'unknown') +
        '）',
    );
    await recordInternalAlert(action, reason);
    return { ok: false, reason: 'bad-key' };
  }
  return { ok: true, trusted: true };
}
/** 后台首页提醒：正式环境（含未通过二次确认的模拟环境）没配内部密钥时，支付回调、物流回调、打印桥都会被拒绝。 */
const internalKeyMissing = async () => !internalKey() && !(await mockOk());
/** 后台首页提醒（评审4 P3-2）：正式环境配了 INTERNAL_KEY 但太弱，内部调用会被拒绝。 */
const internalKeyWeak = async () => !!internalKey() && weakKey(internalKey()) && !(await mockOk());

const ALERT_WINDOW_MS = 24 * 3600e3;
const ALERT_TEXT = {
  unconfigured: (fn) => 'api 没配 INTERNAL_KEY，' + fn + ' 的调用被拒绝',
  weak: (fn) => 'api 的 INTERNAL_KEY 太弱（不足32位或字符太单调），' + fn + ' 的调用被拒绝',
  missing: (fn) => fn + ' 调用 api 没带内部密钥（多半是 ' + fn + ' 没配 INTERNAL_KEY），已被拒绝',
  mismatch: (fn) => fn + ' 的 INTERNAL_KEY 与 api 不一致，调用被拒绝',
};
/** 首页逐条提醒：最近 24 小时内被拒的内部调用，按云函数各一条（不含密钥）。 */
async function internalAuthAlerts(at = now()) {
  const doc = await getDoc('counters', 'internal-auth-alert');
  if (!doc) return [];
  const sources =
    doc.sources && typeof doc.sources === 'object'
      ? Object.values(doc.sources)
      : [
          {
            at: doc.at,
            action: doc.action,
            reason: doc.reason,
            source: INTERNAL_SOURCE[doc.action] || 'unknown',
            count: 1,
          },
        ]; // 旧格式只有最近一次
  return sources
    .filter((x) => x && Number(x.at) > at - ALERT_WINDOW_MS && INTERNAL_ALERT_REASONS.includes(x.reason))
    .sort((a, b) => b.at - a.at)
    .map((x) => ({
      source: String(x.source || 'unknown'),
      reason: x.reason,
      at: Number(x.at),
      count: Number(x.count) || 1,
      text:
        ALERT_TEXT[x.reason](String(x.source || 'unknown')) +
        '（最近一次 ' +
        cnHM(Number(x.at)) +
        '，累计 ' +
        (Number(x.count) || 1) +
        ' 次）',
    }));
}

module.exports = {
  admins,
  ownerIn,
  ensureOwnerMark,
  isAdminUser,
  isAdmin,
  requireAdmin,
  isOwner,
  requireOwner,
  INTERNAL_KEY_ENV,
  INTERNAL_ACTIONS,
  INTERNAL_SOURCE,
  checkInternalCall,
  isPayCallbackChain,
  internalKeyMissing,
  internalKeyWeak,
  internalAuthAlerts,
};
