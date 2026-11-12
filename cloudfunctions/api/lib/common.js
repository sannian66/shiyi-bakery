const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const _ = db.command;
const C = (name) => db.collection(name);

const COLLECTIONS = ['users', 'categories', 'products', 'tables', 'groups', 'orders', 'settings', 'counters'];

class BizError extends Error {
  constructor(msg, code = 400) { super(msg); this.code = code; }
}
const bad = (msg, code) => { throw new BizError(msg, code); };

const now = () => Date.now();

/** 事务包装：保证事务里抛出的业务错误（如「卖完啦」）原样传回给顾客 */
async function txn(fn) {
  let bizErr = null;
  try {
    return await db.runTransaction(async (tx) => {
      try {
        return await fn(tx);
      } catch (e) {
        if (e instanceof BizError) bizErr = e;
        throw e;
      }
    });
  } catch (e) {
    throw bizErr || e;
  }
}

/** 北京时间日期串 YYYYMMDD（云函数运行在 UTC） */
function cnDate(ts = now()) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}
/** 北京时间的「时:分」，如 07:30（两个这样的串可以直接比大小） */
function cnHM(ts = now()) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(11, 16);
}
const isHM = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
/** 北京时间当日 0 点的时间戳 */
function cnDayStart(ts = now()) {
  const d = new Date(ts + 8 * 3600 * 1000);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime() - 8 * 3600 * 1000;
}

async function getDoc(coll, id) {
  try {
    const r = await C(coll).doc(String(id)).get();
    return r.data || null;
  } catch (e) {
    return null; // 文档不存在时 SDK 会抛错
  }
}

/** 取全部（突破单次 100 条限制） */
async function getAll(query, max = 1000) {
  const out = [];
  for (let skip = 0; skip < max; skip += 100) {
    const r = await query.skip(skip).limit(100).get();
    out.push(...r.data);
    if (r.data.length < 100) break;
  }
  return out;
}

/** 首次运行自动建集合（已存在会报错，忽略） */
let ensured = false;
async function ensureCollections() {
  if (ensured) return;
  await Promise.all(COLLECTIONS.map((n) => db.createCollection(n).catch(() => {})));
  ensured = true;
}

// ---------- 店铺设置 ----------
const DEFAULT_SETTINGS = {
  shopName: '十一的面包',
  slogan: '每天只烤一炉，卖完就收工',
  notice: '',
  address: '',
  latitude: 0,
  longitude: 0,
  phone: '',
  hours: '10:00 – 19:00',
  dineinOpen: true,
  pickupOpen: true,         // 到店自取：先下单，晚点来店里拿
  mailOpen: true,
  shippingFee: 1200,        // 固定邮费（分）
  freeShippingOver: 12800,  // 满多少包邮（分），0 = 不包邮
  mailNote: '顺丰冷链，下单后 2–3 天内烤好发出',
  autoRestockTime: '',      // 每天几点自动补货（HH:mm），空 = 不自动，要手动点「一键补货」
};

async function getSettings() {
  const doc = await getDoc('settings', 'shop');
  const s = { ...DEFAULT_SETTINGS };
  if (doc) for (const k of Object.keys(DEFAULT_SETTINGS)) if (doc[k] !== undefined) s[k] = doc[k];
  return s;
}

function cleanSettings(patch) {
  const out = {};
  for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (typeof def === 'number') out[k] = k === 'latitude' || k === 'longitude' ? Number(v) || 0 : Math.max(0, Math.round(Number(v) || 0));
    else if (typeof def === 'boolean') out[k] = !!v;
    else if (k === 'autoRestockTime') out[k] = isHM(v) ? String(v) : '';
    else out[k] = String(v == null ? '' : v).slice(0, 500);
  }
  return out;
}

const str = (v, max = 200) => String(v == null ? '' : v).trim().slice(0, max);
const int = (v, d = 0) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : d);

module.exports = {
  cloud, db, _, C, BizError, bad, now, txn, cnDate, cnHM, isHM, cnDayStart, getDoc, getAll,
  ensureCollections, getSettings, cleanSettings, DEFAULT_SETTINGS, str, int,
};
