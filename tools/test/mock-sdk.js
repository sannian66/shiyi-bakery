// wx-server-sdk 的内存版替身，只实现本项目用到的接口，用于本地跑业务逻辑测试
let store = {};
let idSeq = 1;
let transactionTail = Promise.resolve();
const state = { openid: 'user_A', payCalls: [], paidOrders: new Set(), paidAmounts: new Map(), refundStatuses: new Map(), refundFees: new Map(), msgCalls: [], msgFail: false, functionCalls: [],
  // 可选注入：payerOf(outTradeNo, record) 返回查单里的付款人字段（默认取付款记录 openid）。
  // payHooks.unifiedOrder/queryOrder/closeOrder(p) 返回对象即替代默认响应（如 ORDERNOTEXIST）；getHook(coll, id) 返回 Error 即让 doc().get() 抛出。
  paidTimes: new Map(), payHooks: {}, closeCalls: [], queryCalls: [], getHook: null, env: TEST_ENV_DEFAULT(), source: undefined };
function TEST_ENV_DEFAULT() { return 'test-env'; }
// 内存测试环境 test-env 视同店主在 shop.config.js 的 MOCK_ENVS 中登记的测试环境；
// 测试用邀请码 / 一次性开店码对应店主在后台或云函数环境变量里配置的值，生产默认均为空。
const TEST_INVITE_CODE = 'TESTJOIN88';
// 下单上限（P1-1）：每次 __reset 恢复为 shop.config.js 里的默认值，个别批量造数据的用例可临时设为 0。
let shopRef = null, shopLimits = {};
try {
  const shop = require('../../cloudfunctions/api/shop.config');
  if (!Array.isArray(shop.MOCK_ENVS)) shop.MOCK_ENVS = [];
  if (!shop.MOCK_ENVS.includes('test-env')) shop.MOCK_ENVS.push('test-env');
  if (!shop.ADMIN_INVITE_CODE) shop.ADMIN_INVITE_CODE = TEST_INVITE_CODE;
  if (!process.env.ADMIN_BOOTSTRAP_CODE) process.env.ADMIN_BOOTSTRAP_CODE = shop.ADMIN_INVITE_CODE;
  shopRef = shop; shopLimits = { UNPAID_ORDER_LIMIT: shop.UNPAID_ORDER_LIMIT, MAX_QTY_PER_SKU: shop.MAX_QTY_PER_SKU };
} catch (_) { /* 非本仓库目录下使用时忽略 */ }
const clone = (x) => JSON.parse(JSON.stringify(x));

const CMD = Symbol('cmd');
const cmd = (op, v) => ({ [CMD]: op, v });
const command = {
  in: (v) => cmd('in', v), neq: (v) => cmd('neq', v), gt: (v) => cmd('gt', v), gte: (v) => cmd('gte', v),
  lt: (v) => cmd('lt', v), lte: (v) => cmd('lte', v), exists: (v) => cmd('exists', v),
  or: (arr) => ({ [CMD]: 'or', v: arr }), and: (arr) => ({ [CMD]: 'and', v: arr }),
  inc: (v) => cmd('inc', v), remove: () => cmd('remove'), push: (v) => cmd('push', v),
};
function matchVal(val, cond) {
  if (cond && cond[CMD]) {
    const { v } = cond;
    switch (cond[CMD]) {
      case 'in': return v.includes(val);
      case 'neq': return val !== v;
      case 'gt': return val > v;
      case 'gte': return val >= v;
      case 'lt': return val < v;
      case 'lte': return val <= v;
      case 'exists': return v ? val !== undefined : val === undefined;
    }
  }
  return val === cond;
}
function match(doc, q) {
  if (!q) return true;
  if (q[CMD] === 'or') return q.v.some((sub) => match(doc, sub));
  if (q[CMD] === 'and') return q.v.every((sub) => match(doc, sub));
  return Object.entries(q).every(([k, c]) => matchVal(k.split('.').reduce((v, p) => v && v[p], doc), c));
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
    else if (value && value[CMD] === 'push') target[last] = [...target[last] || [], ...clone(Array.isArray(value.v) ? value.v : [value.v])];
    else target[last] = value === undefined ? undefined : clone(value);
  }
}

function query(name, q = null, ord = [], sk = 0, lim = 100) {
  const self = {
    where: (w) => query(name, w, ord, sk, lim),
    orderBy: (f, d) => query(name, q, [...ord, [f, d]], sk, lim),
    skip: (n) => query(name, q, ord, n, lim),
    limit: (n) => query(name, q, ord, sk, n),
    _list() {
      let l = Object.values(coll(name)).filter((d) => match(d, q));
      for (const [f, d] of [...ord].reverse()) l.sort((a, b) => ((a[f] ?? 0) > (b[f] ?? 0) ? 1 : (a[f] ?? 0) < (b[f] ?? 0) ? -1 : 0) * (d === 'desc' ? -1 : 1));
      return l;
    },
    async get() { return { data: clone(self._list().slice(sk, sk + lim)) }; },
    async count() { return { total: self._list().length }; },
    async update({ data }) { const l = self._list(); l.forEach((d) => { patchDoc(d, data); bump(name, d._id); }); return { stats: { updated: l.length } }; },
    async remove() { const l = self._list(); l.forEach((d) => { delete coll(name)[d._id]; bump(name, d._id); }); return { stats: { removed: l.length } }; },
    doc: (id) => docRef(name, id),
    async add({ data }) { const id = 'id' + idSeq++; coll(name)[id] = { _id: id, ...clone(data) }; bump(name, id); return { _id: id }; },
  };
  return self;
}
function docRef(name, id) {
  return {
    async get() {
      const injected = state.getHook && state.getHook(name, id); if (injected) throw injected;
      const d = coll(name)[id]; if (!d) throw new Error('document not exists'); return { data: clone(d) };
    },
    async set({ data }) { coll(name)[id] = { _id: id, ...clone(data) }; bump(name, id); return {}; },
    async update({ data }) { const d = coll(name)[id]; if (!d) throw new Error('not exists'); patchDoc(d, data); bump(name, id); return { stats: { updated: 1 } }; },
    async remove() { delete coll(name)[id]; bump(name, id); return {}; },
  };
}
// 评审3 P3-4：乐观并发事务（state.txMode = 'optimistic' 时启用，默认仍是全局串行）。
// 模拟真实云数据库：事务内读取的是首次读到的快照，写入先缓存、提交时才落库；提交前发现读过或写过的文档
// 已被别的事务或事务外写入改过就冲突。与 wx-server-sdk runTransaction(callback) 一样冲突自动重跑（最多 3 次），仍冲突抛错。
// 每次读写都让出一次事件循环，使两个并发请求真正交错执行。state.txStats 记录提交、冲突与重跑次数。
const versions = new Map();
const vkey = (n, id) => n + '/' + id;
function bump(n, id) { versions.set(vkey(n, id), (versions.get(vkey(n, id)) || 0) + 1); }
const yieldTurn = () => new Promise((r) => setImmediate(r));
async function optimisticTransaction(fn) {
  const stats = state.txStats ||= { commits: 0, conflicts: 0, retries: 0 };
  for (let attempt = 0; ; attempt++) {
    const seen = new Map(); const snap = new Map(); const writes = new Map();
    const touch = (n, id) => {
      const k = vkey(n, id);
      if (!seen.has(k)) { seen.set(k, versions.get(k) || 0); snap.set(k, coll(n)[id] ? clone(coll(n)[id]) : null); }
      return k;
    };
    const current = (n, id) => { const k = touch(n, id); return writes.has(k) ? writes.get(k).doc : snap.get(k); };
    const docOf = (n, id) => ({
      async get() {
        await yieldTurn();
        const injected = state.getHook && state.getHook(n, id); if (injected) throw injected;
        const d = current(n, id); if (!d) throw new Error('document not exists'); return { data: clone(d) };
      },
      async set({ data }) { await yieldTurn(); const k = touch(n, id); writes.set(k, { n, id, doc: { _id: id, ...clone(data) } }); return {}; },
      async update({ data }) {
        await yieldTurn(); const d = current(n, id); if (!d) throw new Error('not exists');
        const next = clone(d); patchDoc(next, data); writes.set(vkey(n, id), { n, id, doc: next }); return { stats: { updated: 1 } };
      },
      async remove() { await yieldTurn(); const k = touch(n, id); writes.set(k, { n, id, doc: null }); return {}; },
    });
    const tx = { collection: (n) => ({ ...query(n), doc: (id) => docOf(n, String(id)) }) };
    const result = await fn(tx);
    await yieldTurn();
    const conflict = [...seen].some(([k, v]) => (versions.get(k) || 0) !== v);
    if (!conflict) {
      for (const [k, w] of writes) { if (w.doc) coll(w.n)[w.id] = w.doc; else delete coll(w.n)[w.id]; versions.set(k, (versions.get(k) || 0) + 1); }
      stats.commits++;
      return result;
    }
    stats.conflicts++;
    if (attempt >= 2) throw Object.assign(new Error('Transaction conflict (mock optimistic)'), { errCode: -502001 });
    stats.retries++;
  }
}
const db = {
  command,
  collection: (n) => query(n),
  async createCollection(n) { if (state.createCollectionHook) { const e = state.createCollectionHook(n); if (e) throw e; } if (store[n]) throw Object.assign(new Error('createCollection:fail -501001 resource system error. [ResourceUnavailable] Table exist.'), { errCode: -501001 }); store[n] = {}; },
  runTransaction(fn) {
    if (state.txMode === 'optimistic') return optimisticTransaction(fn);
    const run = transactionTail.then(async () => {
      const snap = clone(store);
      try { return await fn({ collection: (n) => query(n) }); }
      catch (e) { store = snap; throw e; }
    });
    transactionTail = run.catch(() => {});
    return run;
  },
};
module.exports = {
  DYNAMIC_CURRENT_ENV: 'env',
  init() {},
  database: () => db,
  // SOURCE 默认：有 OPENID 视为小程序端，无 OPENID 视为平台定时触发（与旧测试的 Timer 调用兼容）
  getWXContext: () => ({ OPENID: state.openid, ENV: state.env, CLIENTIP: '1.2.3.4', SOURCE: state.source !== undefined ? state.source : state.openid ? 'wx_client' : 'wx_trigger' }),
  cloudPay: {
    async unifiedOrder(p) {
      const hooked = state.payHooks.unifiedOrder && state.payHooks.unifiedOrder(p); if (hooked) return hooked;
      state.payCalls.push(p); return { returnCode: 'SUCCESS', result_code: 'SUCCESS', payment: { package: 'prepay_id=x', paySign: 's' } };
    },
    async queryOrder(p) {
      state.queryCalls.push(p.outTradeNo);
      const hooked = state.payHooks.queryOrder && state.payHooks.queryOrder(p); if (hooked) return hooked;
      const request = state.payCalls.find((x) => x.outTradeNo === p.outTradeNo);
      const record = (store.payments || {})[p.outTradeNo] || (store.orders || {})[p.outTradeNo] || {};
      const amount = state.paidAmounts.has(p.outTradeNo) ? state.paidAmounts.get(p.outTradeNo) : request ? request.totalFee : record.amount || record.total;
      return state.paidOrders.has(p.outTradeNo) ? { returnCode: 'SUCCESS', trade_state: 'SUCCESS', transaction_id: 'TX' + p.outTradeNo, total_fee: amount, out_trade_no: p.outTradeNo,
          ...(state.paidTimes.has(p.outTradeNo) ? { time_end: state.paidTimes.get(p.outTradeNo) } : {}),
          ...(state.payerOf ? state.payerOf(p.outTradeNo, record) : record.openid ? { openid: record.openid } : {}) }
        : { returnCode: 'SUCCESS', trade_state: 'NOTPAY' };
    },
    async closeOrder(p) { state.closeCalls.push(p && p.outTradeNo); const hooked = state.payHooks.closeOrder && state.payHooks.closeOrder(p); return hooked || {}; },
    async refund(p) {
      state.payCalls.push({ refund: p });
      if (!state.refundStatuses.has(p.outRefundNo)) state.refundStatuses.set(p.outRefundNo, 'SUCCESS');
      if (!state.refundFees.has(p.outRefundNo)) state.refundFees.set(p.outRefundNo, p.refundFee);
      return { returnCode: 'SUCCESS', result_code: 'SUCCESS' };
    },
    // 查退款带 refund_fee_0（微信实际退款金额）；测试可改 refundFees 模拟金额不一致。
    async queryRefund(p) {
      const fee = state.refundFees.get(p.outRefundNo);
      return { returnCode: 'SUCCESS', result_code: 'SUCCESS', refund_status_0: state.refundStatuses.get(p.outRefundNo) || 'NOTSURE',
        ...(fee !== undefined ? { refund_fee_0: fee, refund_success_time_0: '2026-11-26 10:00:00' } : {}) };
    },
    async refundQuery(p) { return this.queryRefund(p); },
  },
  openapi: {
    wxacode: { async getUnlimited() { return { buffer: Buffer.from('png') }; } },
    // 订阅消息：msgFail 为 true 时模拟「顾客没点允许」（43101）
    subscribeMessage: {
      async send(p) {
        if (state.msgFail) throw Object.assign(new Error('user refuse to accept the msg'), { errCode: 43101 });
        state.msgCalls.push(p);
        return { errCode: 0 };
      },
    },
  },
  async uploadFile({ cloudPath }) { return { fileID: 'cloud://' + cloudPath }; },
  async callFunction(p) { state.functionCalls.push(p); return state.functionHandler ? state.functionHandler(p) : {}; },
  __state: state,
  __reset() { store = {}; idSeq = 1; transactionTail = Promise.resolve(); state.payCalls = []; state.paidOrders = new Set(); state.paidAmounts = new Map(); state.refundStatuses = new Map();
    state.refundFees = new Map(); state.msgCalls = []; state.msgFail = false; state.functionCalls = []; delete state.functionHandler;
    state.payHooks = {}; state.payerOf = null; state.paidTimes = new Map();
    state.closeCalls = []; state.queryCalls = []; state.getHook = null; state.env = TEST_ENV_DEFAULT(); state.source = undefined;
    state.createCollectionHook = null;
    state.txMode = ''; state.txStats = null; versions.clear();
    if (shopRef) Object.assign(shopRef, shopLimits); },
  __store: () => store,
};
