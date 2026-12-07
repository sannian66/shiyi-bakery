// wx-server-sdk 的内存版替身，只实现本项目用到的接口，用于本地跑业务逻辑测试
let store = {};
let idSeq = 1;
let transactionTail = Promise.resolve();
const state = {
  openid: 'user_A',
  payCalls: [],
  paidOrders: new Set(),
  paidAmounts: new Map(),
  refundStatuses: new Map(),
  msgCalls: [],
  msgFail: false,
  functionCalls: [],
  tempUrlCalls: [],
};
const clone = (x) => JSON.parse(JSON.stringify(x));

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

function query(name, q = null, ord = [], sk = 0, lim = 100) {
  const self = {
    where: (w) => query(name, w, ord, sk, lim),
    orderBy: (f, d) => query(name, q, [...ord, [f, d]], sk, lim),
    skip: (n) => query(name, q, ord, n, lim),
    limit: (n) => query(name, q, ord, sk, n),
    _list() {
      let l = Object.values(coll(name)).filter((d) => match(d, q));
      for (const [f, d] of [...ord].reverse())
        l.sort(
          (a, b) => ((a[f] ?? 0) > (b[f] ?? 0) ? 1 : (a[f] ?? 0) < (b[f] ?? 0) ? -1 : 0) * (d === 'desc' ? -1 : 1),
        );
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
      l.forEach((d) => patchDoc(d, data));
      return { stats: { updated: l.length } };
    },
    async remove() {
      const l = self._list();
      l.forEach((d) => delete coll(name)[d._id]);
      return { stats: { removed: l.length } };
    },
    doc: (id) => docRef(name, id),
    async add({ data }) {
      const id = 'id' + idSeq++;
      coll(name)[id] = { _id: id, ...clone(data) };
      return { _id: id };
    },
  };
  return self;
}
function docRef(name, id) {
  return {
    async get() {
      const d = coll(name)[id];
      if (!d) throw new Error('document not exists');
      return { data: clone(d) };
    },
    // 与真实云数据库一致：写入数据里不能带只读 _id
    async set({ data }) {
      if (data && '_id' in data) throw new Error('不能更新_id的值');
      coll(name)[id] = { _id: id, ...clone(data) };
      return {};
    },
    async update({ data }) {
      if (data && '_id' in data) throw new Error('不能更新_id的值');
      const d = coll(name)[id];
      if (!d) throw new Error('not exists');
      patchDoc(d, data);
      return { stats: { updated: 1 } };
    },
    async remove() {
      delete coll(name)[id];
      return {};
    },
  };
}
const db = {
  command,
  collection: (n) => query(n),
  async createCollection(n) {
    if (store[n]) throw new Error('exists');
    store[n] = {};
  },
  runTransaction(fn) {
    const run = transactionTail.then(async () => {
      const snap = clone(store);
      try {
        return await fn({ collection: (n) => query(n) });
      } catch (e) {
        store = snap;
        throw e;
      }
    });
    transactionTail = run.catch(() => {});
    return run;
  },
};
module.exports = {
  DYNAMIC_CURRENT_ENV: 'env',
  init() {},
  database: () => db,
  getWXContext: () => ({ OPENID: state.openid, ENV: 'test-env', CLIENTIP: '1.2.3.4' }),
  cloudPay: {
    async unifiedOrder(p) {
      state.payCalls.push(p);
      return { returnCode: 'SUCCESS', result_code: 'SUCCESS', payment: { package: 'prepay_id=x', paySign: 's' } };
    },
    async queryOrder(p) {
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
          }
        : { returnCode: 'SUCCESS', trade_state: 'NOTPAY' };
    },
    async closeOrder() {
      return {};
    },
    async refund(p) {
      state.payCalls.push({ refund: p });
      if (!state.refundStatuses.has(p.outRefundNo)) state.refundStatuses.set(p.outRefundNo, 'SUCCESS');
      return { returnCode: 'SUCCESS', result_code: 'SUCCESS' };
    },
    async queryRefund(p) {
      return {
        returnCode: 'SUCCESS',
        result_code: 'SUCCESS',
        refund_status_0: state.refundStatuses.get(p.outRefundNo) || 'NOTSURE',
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
  async uploadFile({ cloudPath }) {
    return { fileID: 'cloud://' + cloudPath };
  },
  async getTempFileURL({ fileList }) {
    state.tempUrlCalls.push(fileList);
    if (state.tempUrlHandler) return state.tempUrlHandler(fileList);
    return {
      fileList: (fileList || []).map((fileID) => ({
        fileID,
        status: 0,
        maxAge: 7200,
        tempFileURL: `https://mock-tcb.example/${String(fileID).replace(/^cloud:\/\//, '')}?sign=mock`,
      })),
    };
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
    state.msgCalls = [];
    state.msgFail = false;
    state.functionCalls = [];
    state.tempUrlCalls = [];
    delete state.functionHandler;
    delete state.tempUrlHandler;
  },
  __store: () => store,
};
