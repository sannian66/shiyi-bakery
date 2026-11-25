// 评审复现脚本（只读评审，不进仓库）。运行：node --test /workspace/work/r2-orders-repro/repro.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const ROOT = '/workspace/work/r2-orders';
const mock = require(ROOT + '/tools/test/mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? require.resolve(ROOT + '/tools/test/mock-sdk') : resolve.call(this, req, ...rest); };
const load = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './fulfillment' && parent && /lib\/orders\.js$/.test(parent.filename)) return { providerReady: async () => ({ ready: true }) };
  return load.call(this, req, parent, ...rest);
};
const shop = require(ROOT + '/cloudfunctions/api/shop.config');
const common = require(ROOT + '/cloudfunctions/api/lib/common');
const catalog = require(ROOT + '/cloudfunctions/api/lib/catalog');
const orders = require(ROOT + '/cloudfunctions/api/lib/orders');
const finance = require(ROOT + '/cloudfunctions/api/lib/finance');
const changes = require(ROOT + '/cloudfunctions/api/lib/changes');
const realNow = Date.now; let clock;
const put = (c, id, d) => common.C(c).doc(id).set({ data: d });
const read = async (c, id) => (await common.C(c).doc(id).get()).data;
const stock = async (sku = 's') => (await read('products', 'p')).skus.find((s) => s.id === sku).stock;
const P = (qty, sku = 's') => ({ source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: sku, qty }] });
async function buy(who, qty, requestId, sku) {
  mock.__state.openid = who;
  const q = await orders.checkoutQuote(who, P(qty, sku));
  return orders.createOrder(who, { ...P(qty, sku), quoteToken: q.quoteToken, requestId });
}
test.beforeEach(async () => {
  mock.__reset(); clock = 1800000000000; Date.now = () => clock; shop.MCH_ID = ''; shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  for (const u of ['alice', 'bob', 'mallory']) await put('users', u, { role: 'customer' });
  await put('counters', 'timer', { at: clock });
  await put('settings', 'shop', {});
  await put('products', 'p', { name: '可颂', onSale: true, dinein: true, pickup: true, categoryId: 'c1',
    skus: [{ id: 's', name: '单个', price: 1200, stock: 10, dailyStock: 10 }, { id: 's2', name: '双拼', price: 2000, stock: 10, dailyStock: 10 }] });
  await put('categories', 'c1', { name: '面包' });
});
test.afterEach(() => { Date.now = realNow; });

test('X1 单个顾客可无限创建未付款单锁死全部库存（无每人未付款单数/数量上限）', async () => {
  for (let i = 0; i < 10; i++) await buy('mallory', 1, 'm' + i); // 10 张未付款单
  assert.equal(await stock(), 0);
  await assert.rejects(buy('bob', 1, 'b1'), /卖完啦/);
  const unpaid = Object.values(mock.__store ? mock.__store.orders || {} : {}).length;
  console.log('X1: mallory 未付款单 10 张，库存=', await stock(), '；bob 下单被拒');
});

test('X2 补货时间戳在事务前取：补货期间提交的订单扣减被覆盖，取消后再返还 → 当日可售超过日产', async () => {
  const T = clock;
  clock = T + 5;              // 订单在 restock 取 t 之后、商品事务之前提交
  const o = await buy('alice', 3, 'race');
  assert.equal(await stock(), 7);
  clock = T;                  // restock 的 t=now() 是更早的时刻
  let first = true; const tick = Date.now; Date.now = () => { if (first) { first = false; return T; } return T + 10; };
  await catalog.restock();
  Date.now = tick; clock = T + 20;
  console.log('X2: 补货后库存=', await stock(), '（订单 3 份已被覆盖，carry 未顺延）');
  await orders.cancelUnpaid(o._id, 'timeout');
  console.log('X2: 取消该单后库存=', await stock(), '（日产 10）');
  assert.ok(await stock() > 10, '当日可售超过日产');
});

test('X3 补货后改单「增加原行数量」：整行 reservedAt 变成改单时间，退款时把补货前旧批次也返还到今天', async () => {
  const o = await buy('alice', 2, 'o'); await finance.payOrder('alice', { id: o._id });
  assert.equal(await stock(), 8);
  clock += 3600e3; await catalog.restock(); assert.equal(await stock(), 10);
  clock += 60e3;
  const c = await changes.createOrderChange('boss', { id: o._id, requestId: 'c1', items: [{ productId: 'p', skuId: 's', qty: 3 }] });
  mock.__state.openid = 'alice'; await changes.payChange('alice', { id: c._id });
  assert.equal(await stock(), 9, '只新增 1 份从今天扣');
  const line = (await read('orders', o._id)).items[0];
  await finance.refundOrder('boss', { id: o._id, requestId: 'f1', items: [{ lineId: line.lineId, qty: 3 }], reason: 'x' });
  console.log('X3: 退款后库存=', await stock(), '（应为 10：旧批次 2 份不应返还到今天）');
  assert.equal(await stock(), 12);
});
