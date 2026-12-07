const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const _ = db.command;
const C = (name) => db.collection(name);

const COLLECTIONS = [
  'users',
  'categories',
  'products',
  'tables',
  'groups',
  'orders',
  'settings',
  'counters',
  'payments',
  'refunds',
  'ledger',
  'topups',
  'order_changes',
  'verifications',
  'shipments',
  'shipment_batches',
  'integration_events',
  'shipping_refund_batches',
  'label_printer_pairs',
  'label_printers',
  'label_print_jobs',
  'payment_alerts',
];

class BizError extends Error {
  constructor(msg, code = 400) {
    super(msg);
    this.code = code;
  }
}
const bad = (msg, code) => {
  throw new BizError(msg, code);
};

const now = () => Date.now();
/** 时间预算：返回一个函数，预算内为 true（定时任务在60秒上限内分段执行） */
const budget = (ms) => {
  const end = Date.now() + ms;
  return () => Date.now() < end;
};

/** 事务包装：保证事务里抛出的业务错误（如「卖完啦」）原样传回给顾客 */
const PROGRAM_ERRORS = [TypeError, ReferenceError, SyntaxError, RangeError];
const TXN_ATTEMPTS = 4;
const RETRYABLE =
  /conflict|冲突|transaction|事务|abort|write ?lock|busy|timeout|timed out|ECONNRESET|ETIMEDOUT|-50[0-9]{4}/i;
const isRetryable = (e) =>
  RETRYABLE.test(String((e && (e.errCode || e.code)) || '') + ' ' + String((e && (e.errMsg || e.message)) || ''));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * 事务包装：
 * - 事务里抛出的业务错误（如「卖完啦」）原样传回给顾客，不重试；
 * - 开团抢购等高峰时多个事务同时写同一文档（团购库存/参团人数、当日取餐号计数）会发生写冲突，
 *   数据库回滚后这里自动退避重试（事务体只做数据库读写，整体重跑是安全的）；
 * - 重试用尽仍冲突时，给顾客友好提示而不是“服务开小差”。
 */
async function txn(fn) {
  let lastErr;
  for (let attempt = 1; attempt <= TXN_ATTEMPTS; attempt++) {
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
      if (bizErr) throw bizErr;
      // 只重试写冲突/事务中止/短暂网络类错误；文档不存在、权限等其他错误原样抛出，避免误导排查
      if (PROGRAM_ERRORS.some((T) => e instanceof T) || !isRetryable(e)) throw e;
      lastErr = e;
      if (attempt < TXN_ATTEMPTS) await sleep(20 * 2 ** attempt + Math.floor(Math.random() * 40));
    }
  }
  console.error('txn conflict', lastErr && lastErr.message);
  throw new BizError('现在下单的人有点多，请稍等几秒再试', 409);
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
    const pageSize = Math.min(100, max - skip);
    const r = await query.skip(skip).limit(pageSize).get();
    out.push(...r.data);
    if (r.data.length < pageSize) break;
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
  pickupOpen: true, // 到店自取：先下单，晚点来店里拿
  mailOpen: true,
  shippingFee: 1200, // 固定邮费（分）
  freeShippingOver: 12800, // 满多少包邮（分），0 = 不包邮
  mailNote: '顺丰冷链，下单后 2–3 天内烤好发出',
  autoRestockTime: '', // 每天几点自动补货（HH:mm），空 = 不自动，要手动点「一键补货」

  // ---------- 满减 ----------
  // 每张订单单独判断：满 over 减 off（分）。一单只取最高的一档，不叠加；只算商品金额，不含运费
  fullReduceTiers: [],

  // ---------- 同城配送（外卖） ----------
  deliveryOpen: false, // 外卖跑腿默认关闭，配好门店坐标和阶梯运费后再开
  // 按直线距离分档：maxM = 这一档最远多少米（含），fee = 这一档配送费（分）
  deliveryTiers: [],
  deliveryMaxM: 5000, // 跑腿最远距离；普通点单超范围不允许邮寄
  deliveryFreeOver: 0, // 商品满多少免配送费（分），0 = 不免
  deliveryNote: '同城配送，按距离收配送费',

  // ---------- 联系店家 ----------
  contactPhone: '', // 顾客「联系店家」拨打的电话，空 = 用上面的电话
  contactQrcode: '', // 企业微信二维码（云存储 fileID）
  heroProductId: '',
  heroProductIds: [], // 首页特色商品轮播，按店铺设置中的顺序
  brandStoryImage: '/images/story.jpg',
  brandStoryBlocks: [],
  scheduleEnabled: false,
  openingHours: [], // [{ day: 0..6, slots: [{ start: '10:00', end: '19:00' }] }]
  temporarilyClosed: false,
  pauseUntil: 0, // 0 = 手动恢复；到期后暂停自动失效
  pauseReason: '',
  rechargeOpen: false,
  topupTiers: [], // 分；等额充值，不送余额
  memberLevels: [], // [{ id, name, threshold: 分 }]
};

async function getSettings() {
  const doc = await getDoc('settings', 'shop');
  // 深拷贝：设置里有数组（满减档位、配送阶梯），直接共用默认值会被后续修改带跑
  const s = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  if (doc)
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (doc[k] !== undefined) s[k] = JSON.parse(JSON.stringify(doc[k]));
  if (doc && doc.heroProductIds === undefined && doc.heroProductId) s.heroProductIds = [doc.heroProductId];
  s.heroProductId = s.heroProductIds[0] || '';
  return s;
}

const MAX_TIERS = 10;

/** 保存受控图文块，不存任意 HTML；旧纯文本可作为一个段落读取。 */
function cleanContentBlocks(list) {
  if (!Array.isArray(list)) return [];
  if (list.length > 60) bad('图文内容最多60块');
  const seen = new Set();
  return list
    .map((b, i) => {
      const type = ['heading', 'paragraph', 'image'].includes(b && b.type) ? b.type : 'paragraph';
      const id = str(b && b.id, 40) || 'block-' + i;
      if (seen.has(id)) bad('图文内容标识重复');
      seen.add(id);
      if (type === 'image') {
        const image = str(b.image || b.src, 500);
        if (image && !/^(cloud:\/\/|https:\/\/|\/images\/)/.test(image)) bad('请上传有效图片');
        return { id, type, image };
      }
      return { id, type, text: str(b && b.text, 4000), bold: !!(b && b.bold) };
    })
    .filter((b) => (b.type === 'image' ? b.image : b.text));
}

function cleanOpeningHours(list) {
  if (!Array.isArray(list)) return [];
  const days = new Set();
  return list
    .map((d) => {
      const day = Number(d && d.day);
      if (!Number.isInteger(day) || day < 0 || day > 6 || days.has(day)) bad('每周营业日期无效或重复');
      days.add(day);
      const slots = (Array.isArray(d.slots) ? d.slots : []).map((s) => {
        if (!s || !isHM(s.start) || !isHM(s.end) || s.start === s.end) bad('请填写有效的营业起止时间');
        return { start: String(s.start), end: String(s.end) };
      });
      if (slots.length > 4) bad('每天最多设置4段营业时间');
      return { day, slots };
    })
    .sort((a, b) => a.day - b.day);
}

function cleanMemberLevels(list) {
  if (!Array.isArray(list)) return [];
  const ids = new Set();
  if (list.length > 20) bad('会员等级最多20级');
  return list
    .map((l, i) => {
      const id = str(l && l.id, 40) || 'level-' + i;
      const name = str(l && l.name, 30);
      const threshold = Number(l && l.threshold);
      if (!name || !Number.isSafeInteger(threshold) || threshold < 0 || ids.has(id))
        bad('请填写有效的会员名称、门槛和独立标识');
      ids.add(id);
      return { id, name, threshold };
    })
    .sort((a, b) => a.threshold - b.threshold);
}

/** 满减档位：只保留 0 < 减免 < 门槛 的档，按门槛从低到高 */
function cleanFullReduce(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((t) => ({ over: int(t && t.over), off: int(t && t.off) }))
    .filter((t) => t.over > 0 && t.off > 0 && t.off < t.over)
    .sort((a, b) => a.over - b.over)
    .slice(0, MAX_TIERS);
}

/** 配送阶梯：只要最远距离至少 100 米、费用非负的档，按距离从近到远 */
function cleanDeliveryTiers(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((t) => ({ maxM: int(t && t.maxM), fee: int(t && t.fee) }))
    .filter((t) => t.maxM >= 100 && t.fee >= 0)
    .sort((a, b) => a.maxM - b.maxM)
    .slice(0, MAX_TIERS);
}

function cleanSettings(patch) {
  const out = {};
  for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (k === 'fullReduceTiers') {
      out[k] = cleanFullReduce(v);
      continue;
    }
    if (k === 'deliveryTiers') {
      out[k] = cleanDeliveryTiers(v);
      continue;
    }
    if (k === 'openingHours') {
      out[k] = cleanOpeningHours(v);
      continue;
    }
    if (k === 'brandStoryBlocks') {
      out[k] = cleanContentBlocks(v);
      continue;
    }
    if (k === 'memberLevels') {
      out[k] = cleanMemberLevels(v);
      continue;
    }
    if (k === 'heroProductIds') {
      if (!Array.isArray(v) || v.length > 10 || v.some((id) => typeof id !== 'string' || !id.trim() || id.length > 100))
        bad('特色商品最多选择10个有效商品');
      out[k] = [...new Set(v.map((id) => id.trim()))];
      continue;
    }
    if (k === 'topupTiers') {
      if (!Array.isArray(v) || v.length > 20 || v.some((n) => !Number.isSafeInteger(Number(n)) || Number(n) <= 0))
        bad('请填写有效充值档位');
      out[k] = [...new Set(v.map(Number))].sort((a, b) => a - b);
      continue;
    }
    if (typeof def === 'number')
      out[k] = k === 'latitude' || k === 'longitude' ? Number(v) || 0 : Math.max(0, Math.round(Number(v) || 0));
    else if (typeof def === 'boolean') out[k] = !!v;
    else if (k === 'autoRestockTime') out[k] = isHM(v) ? String(v) : '';
    else out[k] = String(v == null ? '' : v).slice(0, 500);
  }
  if ('heroProductIds' in out) out.heroProductId = out.heroProductIds[0] || '';
  else if ('heroProductId' in out) out.heroProductIds = out.heroProductId ? [out.heroProductId] : [];
  return out;
}

const str = (v, max = 200) =>
  String(v == null ? '' : v)
    .trim()
    .slice(0, max);
const int = (v, d = 0) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : d);

// ---------- 云存储临时链接（让免费体验版「仅创建者及管理员可读写」下顾客也能看图） ----------
const TEMP_URL_TTL_MS = 60 * 60e3; // 缓存 60 分钟（微信临时链接默认有效 2 小时）
const TEMP_URL_BATCH = 50; // getTempFileURL 单次最多 50 个
const TEMP_URL_CACHE_MAX = 500;
const tempUrlCache = new Map(); // fileID -> { url, expireAt }
const tempUrlReverse = new Map(); // tempFileURL -> fileID（防止老客户端回传临时链接写脏数据库）

const isPlainObject = (v) =>
  v !== null && typeof v === 'object' && Object.prototype.toString.call(v) === '[object Object]';

function collectCloudIds(value, out, seen = new WeakSet()) {
  if (typeof value === 'string') {
    if (value.startsWith('cloud://')) out.add(value);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectCloudIds(item, out, seen);
  } else if (isPlainObject(value)) {
    for (const v of Object.values(value)) collectCloudIds(v, out, seen);
  }
}

function replaceStrings(value, map) {
  if (typeof value === 'string') return map.get(value) || value;
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => replaceStrings(item, map));
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = replaceStrings(v, map);
    return out;
  }
  return value;
}

function rememberTempUrl(fileID, url, maxAgeSec) {
  const ttl = Math.min(TEMP_URL_TTL_MS, Math.max(60e3, (Number(maxAgeSec) || 7200) * 500));
  if (tempUrlCache.size >= TEMP_URL_CACHE_MAX) {
    const oldest = tempUrlCache.keys().next().value;
    if (oldest) tempUrlCache.delete(oldest);
  }
  tempUrlCache.set(fileID, { url, expireAt: now() + ttl });
  if (tempUrlReverse.size >= TEMP_URL_CACHE_MAX * 2) {
    const oldestUrl = tempUrlReverse.keys().next().value;
    if (oldestUrl) tempUrlReverse.delete(oldestUrl);
  }
  tempUrlReverse.set(url, fileID);
}

/** 仅返回 { [cloud://...]: tempHttpsUrl } 映射，供多店员后台展示他人上传的图，不改动原始 cloud:// 编辑字段 */
async function signUrlMap(value) {
  if (!value || typeof cloud.getTempFileURL !== 'function') return {};
  const ids = new Set();
  collectCloudIds(value, ids);
  if (!ids.size) return {};
  const t = now();
  const resolved = {};
  const missing = [];
  for (const id of ids) {
    const hit = tempUrlCache.get(id);
    if (hit && hit.expireAt > t) resolved[id] = hit.url;
    else {
      if (hit) tempUrlCache.delete(id);
      missing.push(id);
    }
  }
  for (let i = 0; i < missing.length; i += TEMP_URL_BATCH) {
    const batch = missing.slice(i, i + TEMP_URL_BATCH);
    try {
      const res = await cloud.getTempFileURL({ fileList: batch });
      for (const item of (res && res.fileList) || []) {
        if (item && item.fileID && item.tempFileURL && (item.status === 0 || item.status == null)) {
          rememberTempUrl(item.fileID, item.tempFileURL, item.maxAge);
          resolved[item.fileID] = item.tempFileURL;
        }
      }
    } catch (e) {
      console.error('getTempFileURL failed', e && e.message);
    }
  }
  return resolved;
}

/** 将返回给顾客的数据里的 cloud:// 文件 ID 批量换成有时效的临时 HTTPS 链接 */
async function signCloudUrls(value) {
  const mapObj = await signUrlMap(value);
  const resolved = new Map(Object.entries(mapObj));
  return resolved.size ? replaceStrings(value, resolved) : value;
}

/** 防护：若后台保存入参意外带有本机签发的临时 HTTPS 链接，自动还原成原始永久 cloud:// ID */
function restoreCloudUrls(value) {
  if (!value || !tempUrlReverse.size) return value;
  return replaceStrings(value, tempUrlReverse);
}

function clearTempUrlCache() {
  tempUrlCache.clear();
  tempUrlReverse.clear();
}

module.exports = {
  cloud,
  db,
  _,
  C,
  BizError,
  bad,
  now,
  budget,
  txn,
  cnDate,
  cnHM,
  isHM,
  cnDayStart,
  getDoc,
  getAll,
  ensureCollections,
  getSettings,
  cleanSettings,
  DEFAULT_SETTINGS,
  str,
  int,
  cleanContentBlocks,
  cleanOpeningHours,
  cleanMemberLevels,
  signCloudUrls,
  signUrlMap,
  restoreCloudUrls,
  clearTempUrlCache,
};
