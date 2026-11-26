// fix/orders5 回归（评审3-订单）：改团时间同步可恢复、部分退款后只改备注/地址、团购改单参团人数、改单撤销预算等。
// 内存数据库与虚拟时钟，不产生真实支付或物流费用。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest); };
const load = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './fulfillment' && parent && /lib\/orders\.js$/.test(parent.filename)) return { providerReady: async () => ({ ready: true }) };
  return load.call(this, req, parent, ...rest);
};
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const { C } = common;
const catalog = require(path.join(API_DIR, 'lib/catalog.js'));

const store = () => mock.__store();
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const db = mock.database();
const realNow = Date.now, realCollection = db.collection;
let clock;
const H = 3600e3;
test.beforeEach(async () => {
  mock.__reset(); common.resetSecretCache(); mock.__state.getHook = null; db.collection = realCollection;
  clock = 1800000000000; Date.now = () => clock;
  shop.MCH_ID = ''; shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('settings', 'shop', { memberLevels: [] });
  await put('products', 'p', { name: '卷', onSale: true, dinein: true, pickup: true, skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }] });
});
test.afterEach(() => { Date.now = realNow; mock.__state.getHook = null; db.collection = realCollection; });

// 让 orders 集合的批量 where().update 失败 n 次（模拟网络/数据库抖动）
function failOrderBatchUpdate(times = 1) {
  let left = times;
  db.collection = (name) => {
    const q = realCollection(name);
    if (name !== 'orders') return q;
    const wrap = (inner) => ({ ...inner, where: (w) => { const r = inner.where(w); return { ...r, update: async (arg) => { if (left > 0) { left--; throw new Error('网络抖动'); } return r.update(arg); } }; } });
    return wrap(q);
  };
}

// ---------- P2-3 改团同步订单时间：失败后可恢复 ----------
async function groupWithOrders() {
  const start = clock + H, end = clock + 3 * H;
  const g = await catalog.saveGroup({ group: { title: '周末团', startAt: clock - H, endAt: clock + 2 * H, allowedFulfillments: ['pickup'], pickupStartAt: start, pickupEndAt: end,
    items: [{ productId: 'p', skuId: 's', price: 1000, stock: 20 }] }, requestId: 'g1' });
  const line = { lineId: 'p:s', productId: 'p', skuId: 's', name: '卷', price: 1000, qty: 1, refundedQty: 0 };
  await put('orders', 'o1', { openid: 'alice', source: 'group', groupId: g._id, fulfillment: 'pickup', mode: 'takeout', items: [line], pickupStartAt: start, pickupEndAt: end, status: 'paid', mock: true, transactionId: 'MOCK' });
  return { id: g._id, end, form: { ...store().groups[g._id], _id: g._id } };
}

test('O5-P2-3 改团同步订单时间失败：团已保存并记下待同步，店员再点保存（时间没再变）也会补做同步', async () => {
  const { id, form } = await groupWithOrders();
  failOrderBatchUpdate(1);
  const r1 = await catalog.saveGroup({ group: { ...form, pickupEndAt: clock + 5 * H } });
  assert.equal(r1.syncPending, true, '同步失败要告诉店员稍后会自动补做');
  assert.equal(store().groups[id].pickupEndAt, clock + 5 * H);
  assert.ok(store().groups[id].timesSyncPendingAt > 0);
  assert.deepEqual(store().groups[id].timesSyncFields, ['pickupEndAt']);
  assert.equal(store().orders.o1.pickupEndAt, clock + 3 * H, '这次没同步上');
  clock += 60e3;
  const r2 = await catalog.saveGroup({ group: { ...form, pickupEndAt: clock - 60e3 + 5 * H } });
  assert.deepEqual(r2.timesChanged, ['pickupEndAt']);
  assert.equal(r2.syncedOrders, 1);
  assert.ok(!r2.syncPending);
  assert.equal(store().orders.o1.pickupEndAt, clock - 60e3 + 5 * H);
  assert.ok(store().orders.o1.groupTimesChangedAt > 0);
  assert.equal(store().groups[id].timesSyncPendingAt, 0);
});

test('O5-P2-3 改团同步失败后由定时维护补做（店员没有再保存）', async () => {
  const api = require(path.join(API_DIR, 'index.js'));
  const { id, form } = await groupWithOrders();
  failOrderBatchUpdate(1);
  await catalog.saveGroup({ group: { ...form, pickupStartAt: clock + 2 * H, pickupEndAt: clock + 6 * H } });
  assert.equal(store().orders.o1.pickupEndAt, clock + 3 * H);
  await put('counters', 'timer', { at: clock });
  mock.__state.openid = '';
  const out = await api.main({ Type: 'Timer' });
  assert.equal(out.restocked.groupTimes.groups, 1);
  assert.equal(store().orders.o1.pickupStartAt, clock + 2 * H);
  assert.equal(store().orders.o1.pickupEndAt, clock + 6 * H);
  assert.deepEqual(store().orders.o1.groupTimesChanged.sort(), ['pickupEndAt', 'pickupStartAt']);
  assert.equal(store().groups[id].timesSyncPendingAt, 0);
});

test('O5-P2-3 同步进行中又改了一次且新同步失败：先跑完的旧同步不会清掉新的待同步标记，维护再补做', async () => {
  const { id, form } = await groupWithOrders();
  let injected = false;
  db.collection = (name) => {
    const q = realCollection(name);
    if (name !== 'orders' || injected) return q;
    return { ...q, where: (w) => { const r = q.where(w); return { ...r, update: async (arg) => {
      injected = true;
      // 第一次保存的同步执行到一半：另一位店员又改了发货时间，且他那次同步失败
      failOrderBatchUpdate(1);
      const b = await catalog.saveGroup({ group: { ...form, pickupEndAt: clock + 5 * H, shipAt: clock + 9 * H } });
      assert.equal(b.syncPending, true);
      db.collection = realCollection;
      return r.update(arg);
    } }; } };
  };
  await catalog.saveGroup({ group: { ...form, pickupEndAt: clock + 5 * H } });
  assert.ok(store().groups[id].timesSyncPendingAt > 0, '新的待同步还在');
  assert.deepEqual(store().groups[id].timesSyncFields.sort(), ['pickupEndAt', 'shipAt']);
  const r = await catalog.syncPendingGroupTimes({ deadline: clock + 30e3 });
  assert.equal(r.groups, 1);
  assert.equal(store().orders.o1.shipAt, clock + 9 * H);
  assert.equal(store().groups[id].timesSyncPendingAt, 0);
});
