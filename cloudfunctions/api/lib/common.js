const crypto = require('crypto');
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
  'errors',
  'product_logs',
  'payment_callbacks',
  'verification_qrcodes',
];
// 集合清单版本：新增集合时改这个数，冷启动只读一次 counters/schema 标记，缺失时才建集合。
const SCHEMA_VERSION = COLLECTIONS.length + ':2026-11-26';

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

/** SDK 对「文档或集合不存在」会抛错；只有这类错误当作 null，网络、限流、权限等异常继续抛出。 */
const NOT_FOUND_CODES = [
  -502004,
  -502005,
  'DATABASE_DOCUMENT_NOT_EXIST',
  'DATABASE_COLLECTION_NOT_EXIST',
  'RESOURCE_NOT_FOUND',
];
function isNotFound(e) {
  if (!e) return false;
  if (NOT_FOUND_CODES.includes(e.errCode) || NOT_FOUND_CODES.includes(e.code)) return true;
  return /cannot find document|does not exist|not exists?\b|document.*not found|collection.*not (exist|found)|不存在/i.test(
    String(e.errMsg || e.message || ''),
  );
}
// 空 id 的文档不可能存在：直接当“不存在”，不把空 id 交给 SDK（真实 SDK 对空 docId 抛参数错误，会变成 500）。
const blankId = (id) => id === undefined || id === null || String(id) === '';
async function getDoc(coll, id) {
  if (blankId(id)) return null;
  try {
    const r = await C(coll).doc(String(id)).get();
    return r.data || null;
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}
/** 事务内读单个文档：不存在返回 null，其他异常抛出让事务整体失败。 */
async function txGet(tx, coll, id) {
  if (blankId(id)) return null;
  try {
    const r = await tx.collection(coll).doc(String(id)).get();
    return (r && r.data) || null;
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}
/** 事务内用 txGet，事务外（只读报价等）用 getDoc；两者都只把“不存在”当 null。 */
const readDoc = (tx, coll, id) => (tx ? txGet(tx, coll, id) : getDoc(coll, id));

/** 读取上限：任何「取全部」都不允许无上限读取（云函数 60 秒、回包 1MB）。 */
const READ_CAP = 5000;
/** 取全部（突破单次 100 条限制），最多 max 条（不超过 READ_CAP）；需要知道是否截断用 getAllCapped。 */
async function getAll(query, max = 1000) {
  return (await getAllCapped(query, max)).rows;
}
/** 分页读取至多 max 条，返回 { rows, truncated }：读到上限时 truncated=true，调用方必须把它告诉前端。 */
async function getAllCapped(query, max = 1000) {
  const cap = Math.min(READ_CAP, Number.isFinite(Number(max)) && Number(max) > 0 ? Math.floor(Number(max)) : READ_CAP);
  const out = [];
  for (let skip = 0; skip < cap; skip += 100) {
    const pageSize = Math.min(100, cap - skip);
    const r = await query.skip(skip).limit(pageSize).get();
    out.push(...r.data);
    if (r.data.length < pageSize) return { rows: out, truncated: false };
  }
  // 恰好读满：再探一条判断是否还有
  const more = await query.skip(cap).limit(1).get();
  return { rows: out, truncated: more.data.length > 0 };
}
/** 按 _id 批量读（每批 100 个 _.in），返回 Map(_id → 文档)；不存在的 id 不在 Map 里（评审5 P3-6：原 wxbill、reconcile 各一份）。 */
async function docsByIds(coll, ids) {
  const map = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    (
      await C(coll)
        .where({ _id: _.in(chunk) })
        .limit(chunk.length)
        .get()
    ).data.forEach((d) => map.set(d._id, d));
  }
  return map;
}
/**
 * 按条件求和（评审5 P2-1 / P3-6：原 admin.cashFlowSince 与 ledger.sumLedger 各一份）。fields 形如
 * { 输出名: '字段' | ['字段', '旧字段'] }。生产走聚合 match → group(_id:null, $sum) 一次算出（聚合只认第一个字段名）；
 * SDK 没有聚合时按 createdAt+_id 分页累加（取第一个非 0 的字段），读到 READ_CAP 上限时 truncated=true 交给前端提示。
 */
async function sumFields(collName, where, fields) {
  const coll = C(collName);
  const names = Object.keys(fields);
  const keys = (k) => [].concat(fields[k]);
  const zero = () => names.reduce((o, k) => ({ ...o, [k]: 0 }), {});
  if (typeof coll.aggregate === 'function') {
    const group = { _id: null };
    for (const k of names) group[k] = _.aggregate.sum('$' + keys(k)[0]);
    const r = await coll.aggregate().match(where).group(group).end();
    const x = (r.list && r.list[0]) || {};
    return names.reduce((o, k) => ({ ...o, [k]: x[k] || 0 }), { truncated: false });
  }
  const { rows, truncated } = await getAllCapped(
    coll.where(where).orderBy('createdAt', 'asc').orderBy('_id', 'asc'),
    READ_CAP,
  );
  const sum = zero();
  for (const row of rows) for (const k of names) sum[k] += keys(k).reduce((v, f) => v || row[f] || 0, 0);
  return { ...sum, truncated };
}

/**
 * 首次运行自动建集合：冷启动先读 counters/schema 标记，版本一致就不再调用 createCollection；
 * 缺失或版本变化时才逐个创建并写标记。进程内只做一次。
 * 评审2 P2-6：只有“集合已存在”当作正常；其他失败（权限、配额、网络）写 errors 记录、不写版本标记，
 * 1 分钟后的下一次调用重试，不再静默吞掉。新集合的客户端读写权限按 security-rules/ 与上线指南设置（云函数不受影响）。
 */
const ALREADY_EXISTS = /table exist|already exist|ALREADY_EXIST|已存在|^exists$/i;
const isAlreadyExists = (e) =>
  !!e &&
  (ALREADY_EXISTS.test(String(e.errMsg || e.message || '')) || ALREADY_EXISTS.test(String(e.errCode || e.code || '')));
const SCHEMA_RETRY_MS = 60e3;
let ensured = false;
let ensuring = null;
let schemaFailedAt = 0;
async function createMissingCollections() {
  const failed = [];
  await Promise.all(
    COLLECTIONS.map((n) =>
      db.createCollection(n).catch((e) => {
        if (!isAlreadyExists(e)) failed.push({ name: n, e });
      }),
    ),
  );
  return failed;
}
async function ensureCollections() {
  if (ensured || now() - schemaFailedAt < SCHEMA_RETRY_MS) return;
  if (!ensuring)
    ensuring = (async () => {
      let mark = null;
      try {
        mark = await getDoc('counters', 'schema');
      } catch (e) {
        mark = null;
      }
      if (!mark || mark.version !== SCHEMA_VERSION) {
        const failed = await createMissingCollections();
        if (failed.length) {
          schemaFailedAt = now();
          await logError('schema', failed.map((f) => f.name).join(','), failed[0].e, {
            failed: failed.map((f) => f.name),
          });
          return; // 不写标记，稍后重试
        }
        try {
          await C('counters')
            .doc('schema')
            .set({ data: { version: SCHEMA_VERSION, at: now() } });
        } catch (e) {
          console.error('schema mark', e && e.message);
        }
      }
      ensured = true;
    })().finally(() => {
      ensuring = null;
    });
  return ensuring;
}

/**
 * RC7：资金等关键路径的错误不再静默吞掉。写一条 errors 记录（截断、不含敏感字段），自身失败只打日志，绝不抛出。
 * scope 如 'refund'、'balance'、'late'；refId 为相关单据 id。
 */
async function logError(scope, refId, e, extra) {
  const row = {
    scope: String(scope || '').slice(0, 40),
    refId: String(refId || '').slice(0, 80),
    code: String((e && (e.code || e.errCode)) || '').slice(0, 60),
    msg: String((e && (e.message || e.errMsg)) || e || '').slice(0, 300),
    at: now(),
  };
  // 评审5 P3-9：操作者（operator / xxxBy / payer）可能是 openid，只留 sha256 前 12 位，便于同一人归并又不留原文。
  const safe = (k, v) => {
    if (/openid|secret|token|sign|key/i.test(k)) return undefined;
    if (/^operator$|By$|^payer$/i.test(k) && v) return 'h:' + hashId(v);
    return v;
  };
  if (extra && typeof extra === 'object') row.extra = String(JSON.stringify(extra, safe) || '').slice(0, 1000);
  if (extra && typeof extra.action === 'string') row.action = extra.action.slice(0, 60); // 评审3 P2-9：维护子任务 / 意外 500 带上 action，便于在 errors 里筛
  console.error('[' + row.scope + ']', row.refId, row.code, row.msg);
  try {
    await C('errors').add({ data: row });
  } catch (err) {
    console.error('logError write failed', err && err.message);
  }
  return row;
}
/** openid 等标识的短散列（sha256 前 12 位十六进制），日志里代替原文。 */
const hashId = (v) => crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 12);

// ---------- 小程序端写入的文档（评审5 P2-1） ----------
// 云函数写入的文档不带 _openid；只有小程序端 wx.cloud.database() 直写才会被平台自动加上 _openid。
// 所有集合客户端本应 write=false，出现带 _openid 的身份 / 密钥文档说明某个集合权限没关、有人从小程序端伪造了数据：
// 服务端一律当作不存在（不信任），并写 errors 告警（scope=client-write，同一文档每个实例10分钟内只记一次）。
const clientWritten = (doc) => !!doc && typeof doc === 'object' && Object.prototype.hasOwnProperty.call(doc, '_openid');
/** 同步过滤：客户端写入的文档返回 null（事务内用，告警由调用方在事务外 serverDoc 补记）。 */
const trustedDoc = (doc) => (clientWritten(doc) ? null : doc);
const CLIENT_WRITE_ALERT_MS = 10 * 60e3;
const clientWriteAlerted = new Map();
async function alertClientWrite(coll, id) {
  const k = coll + '/' + id;
  const last = clientWriteAlerted.get(k) || 0;
  if (now() - last < CLIENT_WRITE_ALERT_MS) return;
  clientWriteAlerted.set(k, now());
  // 评审6-sec P3-2：users 文档 id 即 openid，errors 里只留 sha256 前 12 位（与 logError 的 operator/payer 口径一致）。
  const safeId = coll === 'users' ? 'h:' + hashId(id) : id;
  await logError(
    'client-write',
    coll + '/' + safeId,
    new Error(
      '发现小程序端写入的数据（带 _openid），已按不可信忽略；请检查该集合的数据库权限是否为 read:false / write:false',
    ),
    { collection: coll, id: safeId },
  );
}
/** 事务外读到的文档：客户端写入的告警后返回 null，否则原样返回。 */
async function serverDoc(coll, id, doc) {
  if (!clientWritten(doc)) return doc;
  await alertClientWrite(coll, id);
  return null;
}
/** getDoc 的可信版：身份、密钥文档用它读。 */
const getServerDoc = async (coll, id) => serverDoc(coll, id, await getDoc(coll, id));

/** 便于 promise.catch(logFail('refund', id)) 的写法 */
const logFail = (scope, refId, extra) => (e) => logError(scope, refId, e, extra);

/** 给外部调用（微信支付等）加显式超时：超时抛 code=TIMEOUT，结果视为「不确定」，由调用方按退避重试/核对。 */
function withTimeout(promise, ms, label = '外部接口') {
  let timer;
  const t = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(label + '超时'), { code: 'TIMEOUT' })), ms);
  });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

// ---------- 服务端密钥（报价签名） ----------
// 密钥存 settings/secret.quoteSecret（顾客读不到），首次使用时事务内自动生成；也可用云函数环境变量 QUOTE_SECRET 覆盖。
// 评审5 P3-7：环境变量 QUOTE_SECRET 与 INTERNAL_KEY 同一强度要求（至少 32 位、不同字符不少于 10 个），
// 太弱一律忽略、改用 settings/secret 里自动生成的密钥，并写 errors 告警（scope=quote-secret，每个实例只记一次，不记密钥内容）。
const SECRET_MIN_LEN = 32;
const SECRET_MIN_DISTINCT = 10;
const weakSecret = (k) => String(k).length < SECRET_MIN_LEN || new Set(String(k)).size < SECRET_MIN_DISTINCT;
let quoteSecretCache = '';
let weakQuoteWarned = false;
/** 环境变量 QUOTE_SECRET 配了但太弱（后台首页提醒用）。 */
const quoteSecretEnvWeak = () => !!process.env.QUOTE_SECRET && weakSecret(process.env.QUOTE_SECRET);
async function quoteSecret() {
  const env = process.env.QUOTE_SECRET;
  if (env && !weakSecret(env)) return env;
  if (env && !weakQuoteWarned) {
    weakQuoteWarned = true;
    await logError(
      'quote-secret',
      'QUOTE_SECRET',
      new Error('环境变量 QUOTE_SECRET 太弱，已忽略并改用自动生成的密钥'),
      {
        length: String(env).length,
      },
    );
  }
  if (quoteSecretCache) return quoteSecretCache;
  // 评审5 P2-1：小程序端写入的 settings/secret（带 _openid）不可信，里面的 quoteSecret 不用，重新生成并整文档覆盖。
  const doc = await serverDoc('settings', 'secret', await getDoc('settings', 'secret'));
  if (doc && doc.quoteSecret) return (quoteSecretCache = doc.quoteSecret);
  quoteSecretCache = await txn(async (tx) => {
    const cur = trustedDoc(await txGet(tx, 'settings', 'secret'));
    if (cur && cur.quoteSecret) return cur.quoteSecret;
    const secret = crypto.randomBytes(32).toString('hex');
    if (cur)
      await tx
        .collection('settings')
        .doc('secret')
        .update({ data: { quoteSecret: secret } });
    else
      await tx
        .collection('settings')
        .doc('secret')
        .set({ data: { quoteSecret: secret } });
    return secret;
  });
  return quoteSecretCache;
}
const canonical = (data) => (typeof data === 'string' ? data : JSON.stringify(data));
/** 报价签名：HMAC-SHA256(服务端密钥, data)，data 为字符串或可 JSON 序列化对象，返回 64 位十六进制。 */
async function quoteSign(data) {
  return crypto
    .createHmac('sha256', await quoteSecret())
    .update(canonical(data))
    .digest('hex');
}
/** 校验报价签名（常量时间比较）；签名格式不对直接 false。 */
async function quoteVerify(data, sig) {
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const expect = Buffer.from(await quoteSign(data), 'hex');
  return crypto.timingSafeEqual(expect, Buffer.from(sig, 'hex'));
}
/** 测试用：清掉进程内密钥缓存（内存数据库重置后） */
const resetSecretCache = () => {
  quoteSecretCache = '';
  weakQuoteWarned = false;
  clientWriteAlerted.clear();
  ensured = false;
  schemaFailedAt = 0;
};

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
  deliveryOpen: true, // 外卖接单开关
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

/**
 * 图片地址（评审2 P2-3、评审3 P3-6）：只允许当前云环境的 cloud:// 文件和小程序包内 /images/；空串表示不设置。
 * 外站 https、别的云环境文件不能新写入（防追踪外链和不当内容）；keep 是这条记录原来已存的地址，原样提交不拦（兼容旧数据）。
 */
const currentEnvId = () => {
  try {
    return String(cloud.getWXContext().ENV || '');
  } catch (_) {
    return '';
  }
};
function imageAllowed(image) {
  if (/^\/images\/[\w\-./]+$/.test(image)) return !image.includes('..');
  const m = /^cloud:\/\/([^./]+)\.[^/]+\/\S+$/.exec(image);
  if (!m) return false;
  const env = currentEnvId();
  return !env || env === m[1];
}
function cleanImageUrl(v, max = 500, keep = []) {
  const image = str(v, max);
  if (image && !imageAllowed(image) && !keep.includes(image)) bad('请上传有效图片');
  return image;
}
/** 收集一条记录里已存的图片地址（作 keep）。 */
const storedImages = (...vals) =>
  vals
    .flat(Infinity)
    .flatMap((v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? [v.image, v.src] : []))
    .filter((v) => typeof v === 'string' && v);
const IMAGE_SETTINGS = ['brandStoryImage', 'contactQrcode'];

/** 保存受控图文块，不存任意 HTML；旧纯文本可作为一个段落读取。 */
function cleanContentBlocks(list, keep = []) {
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
        return { id, type, image: cleanImageUrl(b.image || b.src, 500, keep) };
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

/** 有专门清洗规则的设置项：(值, 已存图片) → 清洗后的值。 */
const SETTING_CLEANERS = {
  fullReduceTiers: (v) => cleanFullReduce(v),
  deliveryTiers: (v) => cleanDeliveryTiers(v),
  openingHours: (v) => cleanOpeningHours(v),
  brandStoryBlocks: (v, keep) => cleanContentBlocks(v, keep),
  memberLevels: (v) => cleanMemberLevels(v),
  heroProductIds: (v) => {
    if (!Array.isArray(v) || v.length > 10 || v.some((id) => typeof id !== 'string' || !id.trim() || id.length > 100))
      bad('特色商品最多选择10个有效商品');
    return [...new Set(v.map((id) => id.trim()))];
  },
  topupTiers: (v) => {
    if (!Array.isArray(v) || v.length > 20 || v.some((n) => !Number.isSafeInteger(Number(n)) || Number(n) <= 0))
      bad('请填写有效充值档位');
    return [...new Set(v.map(Number))].sort((a, b) => a - b);
  },
};
/** 普通设置项按默认值的类型清洗（纯函数）。 */
function cleanPlainSetting(k, def, v) {
  if (typeof def === 'number')
    return k === 'latitude' || k === 'longitude' ? Number(v) || 0 : Math.max(0, Math.round(Number(v) || 0));
  if (typeof def === 'boolean') return !!v;
  if (k === 'autoRestockTime') return isHM(v) ? String(v) : '';
  return String(v == null ? '' : v).slice(0, 500);
}
function cleanSettings(patch, keep) {
  // keep：已存图片，见 cleanImageUrl
  const out = {};
  for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (SETTING_CLEANERS[k]) out[k] = SETTING_CLEANERS[k](v, keep);
    else if (IMAGE_SETTINGS.includes(k)) out[k] = cleanImageUrl(v, 500, keep);
    else out[k] = cleanPlainSetting(k, def, v);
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

module.exports = {
  cloud,
  db,
  _,
  C,
  BizError,
  bad,
  now,
  txn,
  cnDate,
  cnHM,
  isHM,
  cnDayStart,
  getDoc,
  txGet,
  readDoc,
  isNotFound,
  getAll,
  getAllCapped,
  docsByIds,
  sumFields,
  READ_CAP,
  ensureCollections,
  isAlreadyExists,
  logError,
  logFail,
  hashId,
  clientWritten,
  trustedDoc,
  serverDoc,
  getServerDoc,
  weakSecret,
  quoteSecretEnvWeak,
  withTimeout,
  quoteSecret,
  quoteSign,
  quoteVerify,
  resetSecretCache,
  COLLECTIONS,
  getSettings,
  cleanSettings,
  DEFAULT_SETTINGS,
  str,
  int,
  cleanContentBlocks,
  cleanOpeningHours,
  cleanMemberLevels,
  cleanImageUrl,
  storedImages,
};
