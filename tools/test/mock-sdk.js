// wx-server-sdk 的内存版替身，只实现本项目用到的接口，用于本地跑业务逻辑测试
let store = {};
let idSeq = 1;
const state = { openid: 'user_A', payCalls: [], paidOrders: new Set(), msgCalls: [], msgFail: false };
const clone = (x) => JSON.parse(JSON.stringify(x));

const CMD = Symbol('cmd');
const cmd = (op, v) => ({ [CMD]: op, v });
const command = {
  in: (v) => cmd('in', v), neq: (v) => cmd('neq', v), gt: (v) => cmd('gt', v), gte: (v) => cmd('gte', v),
  lt: (v) => cmd('lt', v), or: (arr) => ({ [CMD]: 'or', v: arr }),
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
    }
  }
  return val === cond;
}
function match(doc, q) {
  if (!q) return true;
  if (q[CMD] === 'or') return q.v.some((sub) => match(doc, sub));
  return Object.entries(q).every(([k, c]) => matchVal(doc[k], c));
}
const coll = (n) => (store[n] ||= {});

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
    async update({ data }) { const l = self._list(); l.forEach((d) => Object.assign(d, clone(data))); return { stats: { updated: l.length } }; },
    doc: (id) => docRef(name, id),
    async add({ data }) { const id = 'id' + idSeq++; coll(name)[id] = { _id: id, ...clone(data) }; return { _id: id }; },
  };
  return self;
}
function docRef(name, id) {
  return {
    async get() { const d = coll(name)[id]; if (!d) throw new Error('document not exists'); return { data: clone(d) }; },
    async set({ data }) { coll(name)[id] = { _id: id, ...clone(data) }; return {}; },
    async update({ data }) { const d = coll(name)[id]; if (!d) throw new Error('not exists'); Object.assign(d, clone(data)); return { stats: { updated: 1 } }; },
    async remove() { delete coll(name)[id]; return {}; },
  };
}
const db = {
  command,
  collection: (n) => query(n),
  async createCollection(n) { if (store[n]) throw new Error('exists'); store[n] = {}; },
  async runTransaction(fn) {
    const snap = clone(store);
    try { return await fn({ collection: (n) => ({ doc: (id) => docRef(n, id) }) }); }
    catch (e) { store = snap; throw e; }
  },
};
module.exports = {
  DYNAMIC_CURRENT_ENV: 'env',
  init() {},
  database: () => db,
  getWXContext: () => ({ OPENID: state.openid, ENV: 'test-env', CLIENTIP: '1.2.3.4' }),
  cloudPay: {
    async unifiedOrder(p) { state.payCalls.push(p); return { returnCode: 'SUCCESS', result_code: 'SUCCESS', payment: { package: 'prepay_id=x', paySign: 's' } }; },
    async queryOrder(p) { return state.paidOrders.has(p.outTradeNo) ? { returnCode: 'SUCCESS', trade_state: 'SUCCESS', transaction_id: 'TX' + p.outTradeNo } : { returnCode: 'SUCCESS', trade_state: 'NOTPAY' }; },
    async closeOrder() { return {}; },
    async refund(p) { state.payCalls.push({ refund: p }); return { returnCode: 'SUCCESS', result_code: 'SUCCESS' }; },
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
  async callFunction() { return {}; },
  __state: state,
  __reset() { store = {}; idSeq = 1; state.payCalls = []; state.paidOrders = new Set(); state.msgCalls = []; state.msgFail = false; },
  __store: () => store,
};
