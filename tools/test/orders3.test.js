// 第三轮订单评审（评审2-订单）回归测试：内存数据库与虚拟时钟，不产生真实支付或物流费用。
// X1/X2/X3 为评审复现用例，修复后断言正确行为。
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
const common = require('../../cloudfunctions/api/lib/common');
const catalog = require('../../cloudfunctions/api/lib/catalog');
const orders = require('../../cloudfunctions/api/lib/orders');
const finance = require('../../cloudfunctions/api/lib/finance');
const changes = require('../../cloudfunctions/api/lib/changes');
const realNow = Date.now;
let clock;
const put = (c, id, d) => common.C(c).doc(id).set({ data: d });
const read = async (c, id) => (await common.C(c).doc(id).get()).data;
const stock = async (sku = 's') => (await read('products', 'p')).skus.find((s) => s.id === sku).stock;
const P = (qty, sku = 's') => ({ source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: sku, qty }] });
async function buy(who, qty, requestId, sku, extra = {}) {
  mock.__state.openid = who;
  const q = await orders.checkoutQuote(who, P(qty, sku));
  return orders.createOrder(who, { ...P(qty, sku), ...extra, quoteToken: q.quoteToken, requestId });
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

// ---------- P1-1 未付款单上限与规格单笔上限 ----------
test('X1/P1-1 同一顾客未付款单达到上限后被拒，库存不被一人锁光；付款或取消后名额释放', async () => {
  assert.equal(shop.UNPAID_ORDER_LIMIT, 3);
  const mine = [];
  for (let i = 0; i < 3; i++) mine.push(await buy('mallory', 1, 'm' + i));
  await assert.rejects(buy('mallory', 1, 'm3'), (e) => e.code === 'UNPAID_LIMIT' && /请先支付或取消/.test(e.message));
  assert.equal(await stock(), 7, '第 4 张没有扣库存');
  const bob = await buy('bob', 2, 'b1');
  assert.equal(bob.status, 'unpaid', '其他顾客照常下单');
  // 同一请求号重试仍返回原单，不受上限影响
  assert.equal((await buy('mallory', 1, 'm0'))._id, mine[0]._id);
  await finance.payOrder('mallory', { id: mine[0]._id });
  assert.equal((await buy('mallory', 1, 'm4')).status, 'unpaid', '付款后空出名额');
  await orders.cancelOrder('mallory', { id: mine[1]._id });
  assert.equal((await buy('mallory', 1, 'm5')).status, 'unpaid', '取消后空出名额');
  await assert.rejects(buy('mallory', 1, 'm6'), /请先支付或取消/);
});

test('P1-1 已过付款时限的未付款单不再占名额（等定时取消也不会卡住顾客）', async () => {
  for (let i = 0; i < 3; i++) await buy('mallory', 1, 'e' + i);
  clock += shop.UNPAID_TIMEOUT_MIN * 60e3 + 1;
  assert.equal((await buy('mallory', 1, 'e3')).status, 'unpaid');
});

test('P1-1 规格单笔上限：默认 MAX_QTY_PER_SKU，规格自带 maxPerOrder 优先；0 为不限', async () => {
  assert.equal(shop.MAX_QTY_PER_SKU, 10);
  await put('products', 'p', { ...(await read('products', 'p')), skus: [{ id: 's', name: '单个', price: 1200, stock: 50, dailyStock: 50 },
    { id: 's2', name: '双拼', price: 2000, stock: 50, maxPerOrder: 2 }] });
  await assert.rejects(buy('alice', 11, 'q1'), (e) => e.code === 'QTY_LIMIT' && /每单最多买 10 份/.test(e.message));
  await assert.rejects(orders.checkoutQuote('alice', P(3, 's2')), /每单最多买 2 份/);
  assert.equal((await buy('alice', 10, 'q2')).items[0].qty, 10);
  shop.MAX_QTY_PER_SKU = 0;
  assert.equal((await buy('bob', 30, 'q3')).items[0].qty, 30);
  assert.equal(await stock(), 10);
});

test('P1-1 团购商品同样受单笔上限（团购商品 maxPerOrder 优先）', async () => {
  await put('groups', 'g', { title: '周末团', startAt: clock - 1, endAt: clock + 3600e3, closed: false, joined: 0, allowedFulfillments: ['express'],
    items: [{ productId: 'p', skuId: 's', name: '可颂', skuName: '单个', price: 1000, stock: 100, sold: 0, maxPerOrder: 3 }] });
  mock.__state.openid = 'alice';
  const params = { source: 'group', mode: 'takeout', fulfillment: 'express', groupId: 'g', items: [{ productId: 'p', skuId: 's', qty: 4 }] };
  await assert.rejects(orders.checkoutQuote('alice', params), /每单最多买 3 份/);
});

test('P1-1 店主保存商品/团购时可设 maxPerOrder，没传时沿用原值', async () => {
  await catalog.saveProduct({ product: { _id: 'p', skus: [{ id: 's', name: '单个', price: 1200, maxPerOrder: 4 }, { id: 's2', name: '双拼', price: 2000 }] } });
  let p = await read('products', 'p');
  assert.equal(p.skus[0].maxPerOrder, 4);
  await catalog.saveProduct({ product: { _id: 'p', skus: [{ id: 's', name: '单个', price: 1300 }, { id: 's2', name: '双拼', price: 2000 }] } });
  p = await read('products', 'p');
  assert.equal(p.skus[0].maxPerOrder, 4, '编辑页没传上限时不清掉');
  await assert.rejects(buy('alice', 5, 'cap'), /每单最多买 4 份/);
});
