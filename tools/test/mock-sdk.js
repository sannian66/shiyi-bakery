// wx-server-sdk 的内存版替身，只实现本项目用到的接口，用于本地跑业务逻辑测试
let store = {};
let idSeq = 1;
let transactionTail = Promise.resolve();
// 文档版本号：每次写入 +1，乐观事务提交时据此判断读过的文档有没有被别人改过（评审3 P2-10）。
let versions = new Map();
const vkey = (n, id) => n + '/' + id;
const versionOf = (n, id) => versions.get(vkey(n, id)) || 0;
const bump = (n, id) => versions.set(vkey(n, id), versionOf(n, id) + 1);
const state = {
  openid: 'user_A',
  payCalls: [],
  paidOrders: new Set(),
  paidAmounts: new Map(),
  refundStatuses: new Map(),
  refundFees: new Map(),
  msgCalls: [],
  msgFail: false,
  functionCalls: [],
  // 可选注入：payerOf(outTradeNo, record) 返回查单里的付款人字段（默认取付款记录 openid）。
  // payHooks.unifiedOrder/queryOrder/closeOrder(p) 返回对象即替代默认响应（如 ORDERNOTEXIST）；getHook(coll, id, { inTx }) 返回 Error 即让 doc().get() 抛出
  // （inTx 区分事务内读与普通读，用例据此在“事务读之后、提交之前”用写接口模拟并发写，不要依赖第几次读这类内部细节）。
  // updateHook(coll, id, data) 同理作用于事务外 doc().update()（评审4 P2-1 注入写失败）。
  paidTimes: new Map(),
  payHooks: {},
  closeCalls: [],
  queryCalls: [],
  getHook: null,
  env: TEST_ENV_DEFAULT(),
  source: undefined,
  uploadCalls: [],
  uploadHook: null,
  deleteCalls: [],
  deleteHook: null,
  // 事务语义（评审4-code P2-2：默认与真实云数据库一致）：txMode 'optimistic'（默认，快照隔离、写先缓冲、先提交者胜）| 'serial'
  // （仅供个别需要确定顺序的用例显式打开，或 SHIYI_TX=serial 全量对照）；txConflicts 为接下来几笔事务注入写冲突；
  // txYield 每次读写及提交前让出事件循环以交错并发事务（默认开）；txRetries 为冲突后自动重跑次数
  // （默认 2：与 wx-server-sdk runTransaction 默认最多执行 3 次、只在冲突时重试一致；设 0 则冲突直接抛 -502001）。
  // txStats 若由用例设为对象，则同时累计 commits/conflicts/retries（money4 用例用）；__txStats() 返回全局计数。
  ...TX_DEFAULTS(),
  txStats: null,
  // 聚合（评审5 P2-1）：默认与真实 SDK 一样有 aggregate；noAggregate=true 时集合不带 aggregate，走调用方的分页降级；aggregateCalls 计数。
  noAggregate: false,
  aggregateCalls: 0,
};
// SHIYI_TX=serial 时全量按旧的串行语义跑（只用于对照排查，CI 以默认乐观语义为准）。
function TX_DEFAULTS() {
  return process.env.SHIYI_TX === 'serial'
    ? { txMode: 'serial', txConflicts: 0, txYield: false, txRetries: 0 }
    : { txMode: 'optimistic', txConflicts: 0, txYield: true, txRetries: 2 };
}
function TEST_ENV_DEFAULT() {
  return 'test-env';
}
// 内存测试环境 test-env 视同店主在 shop.config.js 的 MOCK_ENVS 中登记的测试环境；
// 测试用邀请码 / 一次性开店码对应店主在后台或云函数环境变量里配置的值，生产默认均为空。
const TEST_INVITE_CODE = 'TESTJOIN88';
// 下单上限（P1-1）：每次 __reset 恢复为 shop.config.js 里的默认值，个别批量造数据的用例可临时设为 0。
let shopRef = null,
  shopLimits = {};
try {
  const shop = require('../../cloudfunctions/api/shop.config');
  if (!Array.isArray(shop.MOCK_ENVS)) shop.MOCK_ENVS = [];
  if (!shop.MOCK_ENVS.includes('test-env')) shop.MOCK_ENVS.push('test-env');
  if (!shop.ADMIN_INVITE_CODE) shop.ADMIN_INVITE_CODE = TEST_INVITE_CODE;
  if (!process.env.ADMIN_BOOTSTRAP_CODE) process.env.ADMIN_BOOTSTRAP_CODE = shop.ADMIN_INVITE_CODE;
  shopRef = shop;
  shopLimits = { UNPAID_ORDER_LIMIT: shop.UNPAID_ORDER_LIMIT, MAX_QTY_PER_SKU: shop.MAX_QTY_PER_SKU };
} catch (_) {
  /* 非本仓库目录下使用时忽略 */
}
const clone = (x) => JSON.parse(JSON.stringify(x));
/** 北京时间 'YYYY-MM-DD HH:mm:ss'（微信 V2 查单/查退款的时间格式）。 */
const cnWxTime = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');

const CMD = Symbol('cmd');
const cmd = (op, v) => ({ [CMD]: op, v });
const command = {
  in: (v) => cmd('in', v),
  neq: (v) => cmd('neq', v),
  gt: (v) => cmd('gt', v),
  gte: (v) => cmd('gte', v),
  lt: (v) => cmd('lt', v),
  lte: (v) => cmd('lte', v),
  exists: (v) => cmd('exists', v),
  or: (arr) => ({ [CMD]: 'or', v: arr }),
  and: (arr) => ({ [CMD]: 'and', v: arr }),
  inc: (v) => cmd('inc', v),
  remove: () => cmd('remove'),
  push: (v) => cmd('push', v),
  // 聚合操作符（只实现 ledger / 资金流水汇总用到的 $sum，评审5 P2-1）
  aggregate: { sum: (f) => ({ $sum: f }), max: (f) => ({ $max: f }) },
};
function matchVal(val, cond) {
  if (cond && cond[CMD]) {
    const { v } = cond;
    switch (cond[CMD]) {
      case 'in':
        return v.includes(val);
      case 'neq':
        return val !== v;
      case 'gt':
        return val > v;
      case 'gte':
        return val >= v;
      case 'lt':
        return val < v;
      case 'lte':
        return val <= v;
      case 'exists':
        return v ? val !== undefined : val === undefined;
    }
  }
  return val === cond;
}
function match(doc, q) {
  if (!q) return true;
  if (q[CMD] === 'or') return q.v.some((sub) => match(doc, sub));
  if (q[CMD] === 'and') return q.v.every((sub) => match(doc, sub));
  return Object.entries(q).every(([k, c]) =>
    matchVal(
      k.split('.').reduce((v, p) => v && v[p], doc),
      c,
    ),
  );
}
const coll = (n) => (store[n] ||= {});

function patchDoc(doc, data) {
  for (const [key, value] of Object.entries(data)) {
    const parts = key.split('.');
    const last = parts.pop();
    let target = doc;
    for (const part of parts) target = target[part] ||= {};
    if (value && value[CMD] === 'remove') delete target[last];
    else if (value && value[CMD] === 'inc') target[last] = (target[last] || 0) + value.v;
    else if (value && value[CMD] === 'push')
      target[last] = [...(target[last] || []), ...clone(Array.isArray(value.v) ? value.v : [value.v])];
    else target[last] = value === undefined ? undefined : clone(value);
  }
}

// 评审5 P3-11：与服务端 SDK 一致，单次 get 默认 100 条、limit 最多 1000 条，超出直接抛错（不再比真实库宽松）。
const MAX_LIMIT = 1000;
function checkLimit(n) {
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT)
    throw new Error('limit 必须是 1~' + MAX_LIMIT + ' 的整数（实际 ' + n + '）');
  return n;
}
// 排序口径与云数据库（MongoDB）一致：缺失字段与 null 排在数字之前（升序），再是字符串、对象、布尔；
// 以前把缺失当 0，遇到负数或字符串字段会与真实库顺序不同（评审5 P3-11）。
const typeRank = (v) =>
  v === undefined || v === null
    ? 0
    : typeof v === 'number'
      ? 1
      : typeof v === 'string'
        ? 2
        : typeof v === 'boolean'
          ? 4
          : 3;
function compareField(a, b) {
  const ra = typeRank(a),
    rb = typeRank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (ra === 0 || ra === 3) return 0;
  return a > b ? 1 : a < b ? -1 : 0;
}
/**
 * 聚合（评审5 P2-1）：只实现 match → group({ _id: null | '$字段', 字段: $.sum('$字段' | 数字) | $.max('$字段') }) → end()，
 * 够资金流水汇总与 errors 按 scope 汇总（评审6-code P2-1）用；
 * 其他阶段或分组键直接抛错，免得测试比真实库宽松。与 MongoDB 一致：非数字值不计入 $sum，没有匹配文档时 list 为空。
 */
function aggregate(name) {
  let where = null;
  let groupSpec = null;
  const chain = {
    match(w) {
      if (groupSpec) throw new Error('模拟聚合只支持先 match 再 group');
      where = w;
      return chain;
    },
    group(g) {
      if (!g || !(g._id === null || (typeof g._id === 'string' && /^\$[\w.]+$/.test(g._id))))
        throw new Error('模拟聚合的 group 只支持 _id: null 或 "$字段"');
      for (const [k, v] of Object.entries(g))
        if (k !== '_id' && !(v && Object.keys(v).length === 1 && ('$sum' in v || '$max' in v)))
          throw new Error('模拟聚合的 group 只支持 $sum / $max（' + k + '）');
      groupSpec = g;
      return chain;
    },
    async end() {
      state.aggregateCalls++;
      const rows = Object.values(coll(name)).filter((d) => match(d, where));
      if (!groupSpec) return { list: clone(rows) };
      if (!rows.length) return { list: [] };
      const pick = (d, src) =>
        typeof src === 'string' && src[0] === '$'
          ? src
              .slice(1)
              .split('.')
              .reduce((o, p) => o && o[p], d)
          : src;
      // 分组键：_id: null 全部一组；_id: '$字段' 按字段值分组（缺字段归 null 一组，与 MongoDB 一致）
      const buckets = new Map();
      for (const d of rows) {
        const key = groupSpec._id === null ? null : (pick(d, groupSpec._id) ?? null);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(d);
      }
      const list = [...buckets].map(([key, docs]) => {
        const out = { _id: key };
        for (const [k, v] of Object.entries(groupSpec)) {
          if (k === '_id') continue;
          if ('$max' in v) {
            // 与 MongoDB 一致：只比较有值的字段，全都没有时为 null
            const vals = docs.map((d) => pick(d, v.$max)).filter((x) => x !== undefined && x !== null);
            out[k] = vals.length ? vals.reduce((m, x) => (compareField(x, m) > 0 ? x : m)) : null;
            continue;
          }
          out[k] = docs.reduce((sum, d) => {
            const x = pick(d, v.$sum);
            return typeof x === 'number' ? sum + x : sum;
          }, 0);
        }
        return out;
      });
      return { list };
    },
  };
  return chain;
}
function query(name, q = null, ord = [], sk = 0, lim = 100) {
  const self = {
    where: (w) => query(name, w, ord, sk, lim),
    orderBy: (f, d) => query(name, q, [...ord, [f, d]], sk, lim),
    skip: (n) => query(name, q, ord, n, lim),
    limit: (n) => query(name, q, ord, sk, checkLimit(n)),
    _list() {
      let l = Object.values(coll(name)).filter((d) => match(d, q));
      for (const [f, d] of [...ord].reverse()) l.sort((a, b) => compareField(a[f], b[f]) * (d === 'desc' ? -1 : 1));
      return l;
    },
    async get() {
      return { data: clone(self._list().slice(sk, sk + lim)) };
    },
    async count() {
      return { total: self._list().length };
    },
    async update({ data }) {
      const l = self._list();
      l.forEach((d) => {
        patchDoc(d, data);
        bump(name, d._id);
      });
      return { stats: { updated: l.length } };
    },
    async remove() {
      const l = self._list();
      l.forEach((d) => {
        delete coll(name)[d._id];
        bump(name, d._id);
      });
      return { stats: { removed: l.length } };
    },
    doc: (id) => docRef(name, id),
    ...(state.noAggregate ? {} : { aggregate: () => aggregate(name) }),
    async add({ data }) {
      const id = 'id' + idSeq++;
      coll(name)[id] = { _id: id, ...clone(data) };
      bump(name, id);
      return { _id: id };
    },
  };
  return self;
}
function docRef(name, id) {
  return {
    async get() {
      const injected = state.getHook && state.getHook(name, id, { inTx: false });
      if (injected) throw injected;
      const d = store[name] && store[name][id];
      if (!d) throw new Error('document not exists');
      return { data: clone(d) }; // 读不建集合
    },
    async set({ data }) {
      coll(name)[id] = { _id: id, ...clone(data) };
      bump(name, id);
      return {};
    },
    async update({ data }) {
      const injected = state.updateHook && state.updateHook(name, id, data);
      if (injected) throw injected; // 注入写失败（评审4 P2-1）
      const d = coll(name)[id];
      if (!d) throw new Error('not exists');
      patchDoc(d, data);
      bump(name, id);
      return { stats: { updated: 1 } };
    },
    async remove() {
      delete coll(name)[id];
      bump(name, id);
      return {};
    },
  };
}

// ---------- 事务对象 ----------
const TX_FORBIDDEN = [
  'where',
  'orderBy',
  'skip',
  'limit',
  'get',
  'count',
  'add',
  'update',
  'remove',
  'field',
  'aggregate',
  'watch',
];
function txObject(docOf) {
  return {
    collection(n) {
      const c = {
        doc: (id) => {
          if (id === undefined || id === null || id === '') throw new Error('事务内 doc() 必须带文档 id');
          return docOf(n, String(id));
        },
      };
      for (const m of TX_FORBIDDEN)
        c[m] = () => {
          throw new Error('事务内不支持 collection().' + m + '()：云数据库事务只能按 doc(id) 读写（' + n + '）');
        };
      return c;
    },
  };
}
const conflictError = () =>
  Object.assign(new Error('DATABASE_TRANSACTION_CONFLICT: transaction write conflict'), { errCode: -502001 });
const txStats = { started: 0, committed: 0, conflicts: 0, retries: 0 };
/**
 * 乐观事务，按快照隔离（与云数据库一致：事务内读到的是开始时的快照，先提交者胜）：
 * 开始时拍下整库快照与版本号；读从快照取，写先缓冲在事务内；提交时只要写集里任何文档在事务开始后被别人改过，
 * 就抛写冲突（-502001）、不落任何写入。只读的文档不参与冲突判断，因此“写偏斜”这类并发缺陷在测试里也能暴露出来。
 */
async function optimisticTransaction(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await optimisticAttempt(fn);
    } catch (e) {
      if (e.errCode !== -502001 || !e.mockConflict || attempt >= (state.txRetries || 0)) throw e;
      txStats.retries++;
      if (state.txStats) state.txStats.retries++;
    }
  }
}
const txYieldTurn = () => (state.txYield ? new Promise((r) => setImmediate(r)) : null);
function countConflict() {
  txStats.conflicts++;
  if (state.txStats) state.txStats.conflicts++;
  return Object.assign(conflictError(), { mockConflict: true });
}
async function optimisticAttempt(fn) {
  txStats.started++;
  const snap = clone(store);
  const startVersions = new Map(versions);
  const local = new Map(); // key -> 事务内当前视图（null 表示已删除/不存在）
  const writes = new Set();
  const view = (n, id) => {
    const k = vkey(n, id);
    if (!local.has(k)) local.set(k, snap[n] && snap[n][id] ? clone(snap[n][id]) : null);
    return k;
  };
  const docOf = (n, id) => ({
    async get() {
      const k = view(n, id);
      const injected = state.getHook && state.getHook(n, id, { inTx: true });
      if (injected) throw injected;
      await txYieldTurn();
      const d = local.get(k);
      if (!d) throw new Error('document not exists');
      return { data: clone(d) };
    },
    async set({ data }) {
      await txYieldTurn();
      const k = view(n, id);
      local.set(k, { _id: id, ...clone(data) });
      writes.add(k);
      return {};
    },
    async update({ data }) {
      await txYieldTurn();
      const k = view(n, id);
      const d = local.get(k);
      if (!d) throw new Error('not exists');
      patchDoc(d, data);
      writes.add(k);
      return { stats: { updated: 1 } };
    },
    async remove() {
      await txYieldTurn();
      const k = view(n, id);
      local.set(k, null);
      writes.add(k);
      return {};
    },
  });
  const r = await fn(txObject(docOf));
  await txYieldTurn();
  // 提交（同步、原子）。
  if (state.txConflicts > 0) {
    state.txConflicts--;
    throw countConflict();
  }
  for (const k of writes) {
    if ((versions.get(k) || 0) !== (startVersions.get(k) || 0)) throw countConflict();
  }
  for (const k of writes) {
    const i = k.indexOf('/');
    const n = k.slice(0, i),
      id = k.slice(i + 1);
    const d = local.get(k);
    if (d) coll(n)[id] = d;
    else delete coll(n)[id];
    bump(n, id);
  }
  txStats.committed++;
  if (state.txStats) state.txStats.commits++;
  return r;
}
const db = {
  command,
  collection: (n) => query(n),
  async createCollection(n) {
    if (state.createCollectionHook) {
      const e = state.createCollectionHook(n);
      if (e) throw e;
    }
    if (store[n])
      throw Object.assign(
        new Error('createCollection:fail -501001 resource system error. [ResourceUnavailable] Table exist.'),
        { errCode: -501001 },
      );
    store[n] = {};
  },
  // 事务（评审3 P2-10）：事务对象只暴露 collection(n).doc(id) 的 get/set/update/remove，
  // 调用 where/orderBy/skip/limit/get/count/add/集合级 update/remove 直接抛错（云数据库事务只支持文档接口）。
  // 默认乐观（评审4-code P2-2）：并发执行、写入先缓冲，按快照隔离提交：写集里的文档在事务开始后被别人（事务或事务外写接口）改过
  // 就抛写冲突（-502001）并按 txRetries 重跑；失败只丢弃本事务的写集。state.txConflicts 注入冲突、state.txYield 让出以交错执行。
  // 显式 txMode='serial'：事务排队逐个执行、直接写库；失败只把本事务写过的文档恢复成写前的样子（不回滚别人在事务外的写入）。
  runTransaction(fn) {
    if (state.txMode !== 'serial') return optimisticTransaction(fn);
    txStats.started++;
    const run = transactionTail.then(async () => {
      const before = new Map(); // 本事务写集的写前快照：key -> [文档或 null, 版本号]
      const remember = (n, id) => {
        const k = vkey(n, id);
        if (before.has(k)) return;
        before.set(k, [store[n] && store[n][id] ? clone(store[n][id]) : null, versions.get(k), !!store[n]]);
      };
      const docOf = (n, id) => {
        const ref = docRef(n, id);
        const tracked = (m) => (a) => {
          remember(n, id);
          return ref[m](a);
        };
        return { get: ref.get, set: tracked('set'), update: tracked('update'), remove: tracked('remove') };
      };
      try {
        const r = await fn(txObject(docOf));
        if (state.txConflicts > 0) {
          state.txConflicts--;
          throw countConflict();
        }
        txStats.committed++;
        return r;
      } catch (e) {
        for (const [k, [doc, version, hadCollection]] of before) {
          const i = k.indexOf('/');
          const n = k.slice(0, i),
            id = k.slice(i + 1);
          if (doc) coll(n)[id] = doc;
          else if (store[n]) {
            delete store[n][id];
            if (!hadCollection && !Object.keys(store[n]).length) delete store[n];
          }
          if (version === undefined) versions.delete(k);
          else versions.set(k, version);
        }
        throw e;
      }
    });
    // 队列只管先后顺序：本笔的结果与错误已经由 run 交给调用方，这里不再重复处理。
    const ignore = () => undefined;
    transactionTail = run.then(ignore, ignore);
    return run;
  },
};
module.exports = {
  DYNAMIC_CURRENT_ENV: 'env',
  init() {},
  database: () => db,
  // SOURCE 默认：有 OPENID 视为小程序端，无 OPENID 视为平台定时触发（与旧测试的 Timer 调用兼容）
  getWXContext: () => ({
    OPENID: state.openid,
    ENV: state.env,
    CLIENTIP: '1.2.3.4',
    SOURCE: state.source !== undefined ? state.source : state.openid ? 'wx_client' : 'wx_trigger',
  }),
  cloudPay: {
    async unifiedOrder(p) {
      const hooked = state.payHooks.unifiedOrder && state.payHooks.unifiedOrder(p);
      if (hooked) return hooked;
      state.payCalls.push(p);
      return { returnCode: 'SUCCESS', result_code: 'SUCCESS', payment: { package: 'prepay_id=x', paySign: 's' } };
    },
    async queryOrder(p) {
      state.queryCalls.push(p.outTradeNo);
      const hooked = state.payHooks.queryOrder && state.payHooks.queryOrder(p);
      if (hooked) return hooked;
      const request = state.payCalls.find((x) => x.outTradeNo === p.outTradeNo);
      const record = (store.payments || {})[p.outTradeNo] || (store.orders || {})[p.outTradeNo] || {};
      const amount = state.paidAmounts.has(p.outTradeNo)
        ? state.paidAmounts.get(p.outTradeNo)
        : request
          ? request.totalFee
          : record.amount || record.total;
      return state.paidOrders.has(p.outTradeNo)
        ? {
            returnCode: 'SUCCESS',
            trade_state: 'SUCCESS',
            transaction_id: 'TX' + p.outTradeNo,
            total_fee: amount,
            out_trade_no: p.outTradeNo,
            ...(state.paidTimes.has(p.outTradeNo) ? { time_end: state.paidTimes.get(p.outTradeNo) } : {}),
            ...(state.payerOf ? state.payerOf(p.outTradeNo, record) : record.openid ? { openid: record.openid } : {}),
          }
        : { returnCode: 'SUCCESS', trade_state: 'NOTPAY' };
    },
    async closeOrder(p) {
      state.closeCalls.push(p && p.outTradeNo);
      const hooked = state.payHooks.closeOrder && state.payHooks.closeOrder(p);
      return hooked || {};
    },
    async refund(p) {
      state.payCalls.push({ refund: p });
      if (!state.refundStatuses.has(p.outRefundNo)) state.refundStatuses.set(p.outRefundNo, 'SUCCESS');
      if (!state.refundFees.has(p.outRefundNo)) state.refundFees.set(p.outRefundNo, p.refundFee);
      return { returnCode: 'SUCCESS', result_code: 'SUCCESS' };
    },
    // 查退款带 refund_fee_0（微信实际退款金额）；测试可改 refundFees 模拟金额不一致。
    async queryRefund(p) {
      const fee = state.refundFees.get(p.outRefundNo);
      return {
        returnCode: 'SUCCESS',
        result_code: 'SUCCESS',
        refund_status_0: state.refundStatuses.get(p.outRefundNo) || 'NOTSURE',
        // 退款成功时间按当前（可被用例改写的）Date.now 生成北京时间；以前写死 2026-11-26 10:00:00，
        // 换一天运行对账用例就把退款归到别的日子（评审5-订单 G-1 排查时发现）。
        ...(fee !== undefined ? { refund_fee_0: fee, refund_success_time_0: cnWxTime(Date.now()) } : {}),
      };
    },
    async refundQuery(p) {
      return this.queryRefund(p);
    },
  },
  openapi: {
    wxacode: {
      async getUnlimited() {
        return { buffer: Buffer.from('png') };
      },
    },
    // 订阅消息：msgFail 为 true 时模拟「顾客没点允许」（43101）
    subscribeMessage: {
      async send(p) {
        if (state.msgFail) throw Object.assign(new Error('user refuse to accept the msg'), { errCode: 43101 });
        state.msgCalls.push(p);
        return { errCode: 0 };
      },
    },
  },
  // uploadCalls 记录服务端上传（含内容长度）；uploadHook(cloudPath) 返回 Error 即让这次上传失败。
  async uploadFile({ cloudPath, fileContent }) {
    const injected = state.uploadHook && state.uploadHook(cloudPath);
    if (injected) throw injected;
    state.uploadCalls.push({ cloudPath, size: fileContent ? fileContent.length : 0 });
    return { fileID: 'cloud://' + cloudPath };
  },
  // deleteCalls 记录服务端删除的云文件；deleteHook(fileList) 返回 Error 即让这次删除失败。
  async deleteFile({ fileList }) {
    const injected = state.deleteHook && state.deleteHook(fileList);
    if (injected) throw injected;
    state.deleteCalls.push(...fileList);
    return { fileList: fileList.map((fileID) => ({ fileID, status: 0 })) };
  },
  async callFunction(p) {
    state.functionCalls.push(p);
    return state.functionHandler ? state.functionHandler(p) : {};
  },
  __state: state,
  __reset() {
    store = {};
    idSeq = 1;
    transactionTail = Promise.resolve();
    state.payCalls = [];
    state.paidOrders = new Set();
    state.paidAmounts = new Map();
    state.refundStatuses = new Map();
    state.refundFees = new Map();
    state.msgCalls = [];
    state.msgFail = false;
    state.functionCalls = [];
    delete state.functionHandler;
    state.payHooks = {};
    state.payerOf = null;
    state.paidTimes = new Map();
    state.closeCalls = [];
    state.queryCalls = [];
    state.getHook = null;
    state.updateHook = null;
    state.env = TEST_ENV_DEFAULT();
    state.source = undefined;
    state.createCollectionHook = null;
    state.uploadCalls = [];
    state.uploadHook = null;
    state.paidTimes = new Map();
    state.deleteCalls = [];
    state.deleteHook = null;
    state.noAggregate = false;
    state.aggregateCalls = 0;
    Object.assign(state, TX_DEFAULTS());
    state.txStats = null;
    versions = new Map();
    Object.assign(txStats, { started: 0, committed: 0, conflicts: 0, retries: 0 });
    if (shopRef) Object.assign(shopRef, shopLimits);
  },
  __store: () => store,
  __txStats: () => ({ ...txStats }),
};
