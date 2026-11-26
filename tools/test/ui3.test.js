// 评审2-UI 第三轮涉及后端的修复：商品编辑重复保存幂等（#1）、改单报价失效错误码（#17）。内存数据库，不产生真实支付。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const load = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './fulfillment' && parent && /lib\/orders\.js$/.test(parent.filename))
    return { providerReady: async () => ({ ready: true }) };
  return load.call(this, req, parent, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const { C } = require('../../cloudfunctions/api/lib/common');
const catalog = require('../../cloudfunctions/api/lib/catalog');
const orders = require('../../cloudfunctions/api/lib/orders');
const finance = require('../../cloudfunctions/api/lib/finance');
const changes = require('../../cloudfunctions/api/lib/changes');

async function put(coll, id, data) {
  await C(coll).doc(id).set({ data });
}
async function setup() {
  mock.__reset();
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('products', 'q', {
    name: '新商品',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1800, stock: 10 }],
  });
  await put('settings', 'shop', {});
}
test.beforeEach(setup);
const stockOf = (id = 'p') => mock.__store().products[id].skus[0].stock;
const edit = (stock, stockBase, requestId) =>
  catalog.saveProduct({
    product: { _id: 'p', name: '卷', skus: [{ id: 's', name: '单个', price: 1200, stock, stockBase }] },
    requestId,
  });

test('#1 编辑商品带 requestId：连点或超时重试只叠加一次库存增减量', async () => {
  const a = await edit(35, 30, 'edit-1');
  assert.equal(a.duplicate, undefined);
  assert.equal(stockOf(), 35);
  const b = await edit(35, 30, 'edit-1');
  assert.equal(b.duplicate, true, '同一请求号重复保存直接返回');
  assert.equal(stockOf(), 35, '库存没有再加 5');
  // 新的一次编辑（新请求号）照常按差值合并
  await edit(36, 35, 'edit-2');
  assert.equal(stockOf(), 36);
});

test('#1 编辑幂等只保留最近 10 个请求号，资料字段照常更新', async () => {
  for (let i = 0; i < 12; i++)
    await catalog.saveProduct({ product: { _id: 'p', subtitle: '第' + i + '次' }, requestId: 'r' + i });
  const p = mock.__store().products.p;
  assert.equal(p.subtitle, '第11次');
  assert.equal(p.editRequestIds.length, 10);
  assert.ok(!p.editRequestIds.includes('r0'));
  assert.equal(p.skus[0].stock, 30, '只改资料不动库存');
});

test('#1 编辑不带 requestId 的旧前端保持原行为（按差值合并），新建商品仍按请求号幂等', async () => {
  await edit(32, 30);
  await edit(32, 30);
  assert.equal(stockOf(), 34, '旧前端无请求号时无法去重，行为不变');
  const n1 = await catalog.saveProduct({
    product: { name: '新面包', skus: [{ name: '默认', price: 900, stock: 3 }] },
    requestId: 'new-1',
  });
  const n2 = await catalog.saveProduct({
    product: { name: '新面包', skus: [{ name: '默认', price: 900, stock: 3 }] },
    requestId: 'new-1',
  });
  assert.equal(n1._id, n2._id);
  assert.equal(n2.duplicate, true);
});

test('#1 编辑已归档或不存在的商品返回“商品不存在”，不写入请求号', async () => {
  await assert.rejects(catalog.saveProduct({ product: { _id: 'nope', name: 'x' }, requestId: 'x1' }), /商品不存在/);
});

test('#17 改单报价失效返回 CHANGE_QUOTE_CHANGED，请求内容不一致返回 CHANGE_REQUEST_MISMATCH', async () => {
  const o = await orders.createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
    quoteToken: (
      await orders.checkoutQuote('alice', {
        source: 'menu',
        mode: 'takeout',
        fulfillment: 'pickup',
        items: [{ productId: 'p', skuId: 's', qty: 2 }],
      })
    ).quoteToken,
  });
  await finance.payOrder('alice', { id: o._id });
  const preview = await changes.previewOrderChange('boss', {
    id: o._id,
    items: [{ productId: 'q', skuId: 's', qty: 1 }],
  });
  mock.__store().products.q.skus[0].price = 2000;
  await assert.rejects(
    changes.createOrderChange('boss', {
      id: o._id,
      items: [{ productId: 'q', skuId: 's', qty: 1 }],
      quoteToken: preview.quoteToken,
      requestId: 'c1',
    }),
    (e) => e.code === 'CHANGE_QUOTE_CHANGED' && /报价已变化/.test(e.message),
  );
  const fresh = await changes.previewOrderChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  await changes.createOrderChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
    quoteToken: fresh.quoteToken,
    requestId: 'c2',
  });
  await assert.rejects(
    changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 2 }], requestId: 'c2' }),
    (e) => e.code === 'CHANGE_REQUEST_MISMATCH',
  );
});
