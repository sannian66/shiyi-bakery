// 商品库存、补货、桌码与新建幂等：内存数据库，不产生真实支付。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest); };
const load = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './fulfillment' && parent && /lib\/orders\.js$/.test(parent.filename)) return { providerReady: async () => ({ ready: true }) };
  return load.call(this, req, parent, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const { C } = require('../../cloudfunctions/api/lib/common');
const catalog = require('../../cloudfunctions/api/lib/catalog');
const orders = require('../../cloudfunctions/api/lib/orders');
const finance = require('../../cloudfunctions/api/lib/finance');
const api = require('../../cloudfunctions/api/index');
const real = { now: Date.now, MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY };
let clock;
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const read = async (coll, id) => (await C(coll).doc(id).get()).data;
const stock = async (id = 'p', sku = 's') => (await read('products', id)).skus.find((s) => s.id === sku).stock;
async function buy(qty, extra = {}) {
  const params = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty }], ...extra };
  const q = await orders.checkoutQuote('alice', params);
  return orders.createOrder('alice', { ...params, quoteToken: q.quoteToken });
}
async function call(action, data, openid = 'boss') { mock.__state.openid = openid; return api.main({ action, ...data }, {}); }

test.beforeEach(async () => {
  mock.__reset(); clock = 1800000000000; Date.now = () => clock; shop.MCH_ID = ''; shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('counters', 'timer', { at: clock });
  await put('products', 'p', { name: '海盐卷', onSale: true, dinein: true, pickup: true, delivery: true, sort: 1, createdAt: 1,
    skus: [{ id: 's', name: '单个', price: 1000, stock: 5, dailyStock: 10 }, { id: 'u', name: '整盒', price: 4000, stock: null }] });
  await put('settings', 'shop', {});
});
test.afterEach(() => { Date.now = real.now; shop.MCH_ID = real.MCH_ID; shop.MOCK_PAY = real.MOCK_PAY; });

test('O1 编辑商品资料不覆盖打开页面后被买走的库存', async () => {
  const opened = (await catalog.adminProducts()).products[0];
  await buy(5); assert.equal(await stock(), 0);
  // 旧前端：把打开时的 stock=5 原样发回，没有 stockBase → 库存保持数据库当前值
  await catalog.saveProduct({ product: { ...opened, name: '海盐黄油卷' } });
  const p = await read('products', 'p');
  assert.equal(p.name, '海盐黄油卷'); assert.equal(await stock(), 0); assert.equal(await stock('p', 'u'), null);
  await assert.rejects(buy(1), /卖完啦/);
});

test('O1 编辑页带 stockBase 时按改动量叠加到当前库存；切换不限量按输入值', async () => {
  const opened = (await catalog.adminProducts()).products[0];
  await buy(2); // 当前 3
  const skus = opened.skus.map((s) => (s.id === 's' ? { ...s, stock: 8, stockBase: s.stock } : { ...s, stock: 6, stockBase: s.stock }));
  await catalog.saveProduct({ product: { _id: 'p', skus } });
  assert.equal(await stock(), 6, '打开时 5 改成 8 = +3，当前 3 + 3');
  assert.equal(await stock('p', 'u'), 6, '原来不限量 → 设定为输入值');
  const again = (await catalog.adminProducts()).products[0];
  await catalog.saveProduct({ product: { _id: 'p', skus: again.skus.map((s) => ({ ...s, stockBase: s.stock, stock: s.id === 's' ? 1 : '' })) } });
  assert.equal(await stock(), 1); assert.equal(await stock('p', 'u'), null);
  // 改成比已卖还少不会变负
  await catalog.saveProduct({ product: { _id: 'p', skus: [{ id: 's', name: '单个', price: 1000, stock: 0, stockBase: 9 }] } });
  assert.equal(await stock(), 0);
  const p = await read('products', 'p');
  assert.equal(p.skus.find((s) => s.id === 'u').archived, true, '没提交的规格归档');
});

test('O1 单独改库存：delta 增减；绝对值需 expectedStock 一致，否则 STOCK_CHANGED', async () => {
  await buy(2);
  assert.deepEqual(await catalog.adjustProductStock({ id: 'p', skuId: 's', delta: 4 }), { _id: 'p', skuId: 's', stock: 7 });
  assert.equal((await catalog.adjustProductStock({ id: 'p', skuId: 's', delta: -100 })).stock, 0);
  await assert.rejects(catalog.adjustProductStock({ id: 'p', skuId: 's', stock: 9, expectedStock: 5 }), (e) => e.code === 'STOCK_CHANGED' && /现在是0/.test(e.message));
  assert.equal((await catalog.adjustProductStock({ id: 'p', skuId: 's', stock: 9, expectedStock: 0 })).stock, 9);
  await assert.rejects(catalog.adjustProductStock({ id: 'p', skuId: 'u', delta: 1 }), /不限量/);
  await assert.rejects(catalog.adjustProductStock({ id: 'p', skuId: 's', stock: 3 }), /刷新/);
  const r = await call('adjustProductStock', { id: 'p', skuId: 'u', stock: 4, expectedStock: null });
  assert.equal(r.ok, true); assert.equal(r.data.stock, 4);
  assert.equal((await call('adjustProductStock', { id: 'p', skuId: 's', delta: 1 }, 'alice')).code, 403);
});

test('F8 新建商品和开团带 requestId 时重试返回同一条，不重复上架', async () => {
  const product = { name: '可颂', skus: [{ name: '单个', price: 900, stock: 3 }] };
  const a = await catalog.saveProduct({ product, requestId: 'req-1' });
  const b = await catalog.saveProduct({ product, requestId: 'req-1' });
  assert.equal(a._id, b._id); assert.equal(b.duplicate, true);
  assert.equal(Object.values(mock.__store().products).filter((p) => p.name === '可颂').length, 1);
  assert.equal((await read('products', a._id)).skus[0].stock, 3);
  assert.equal((await read('products', a._id)).skus[0].hasBase, undefined);
  const group = { title: '周末团', startAt: clock, endAt: clock + 3600e3, items: [{ productId: 'p', skuId: 's', price: 800, stock: 5 }] };
  const g1 = await catalog.saveGroup({ group, requestId: 'g-1' });
  const g2 = await catalog.saveGroup({ group, requestId: 'g-1' });
  assert.equal(g1._id, g2._id);
  assert.equal(Object.keys(mock.__store().groups).length, 1);
  const g3 = await catalog.saveGroup({ group });
  assert.notEqual(g3._id, g1._id, '不带 requestId 仍按原方式新建');
});
