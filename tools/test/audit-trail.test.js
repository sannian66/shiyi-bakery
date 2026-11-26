// 评审3 P2-3：店员写操作留痕——订单归档/恢复/手工发货、商品改价/改库存/下架都记录操作者与时间。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const { C } = require('../../cloudfunctions/api/lib/common');

const store = () => mock.__store();
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (action, p = {}) => api.main({ action, ...p }, {});
async function ok(action, p) {
  const r = await call(action, p);
  assert.equal(r.ok, true, action + '：' + JSON.stringify(r));
  return r.data;
}
const logs = (productId) =>
  Object.values(store().product_logs || {}).filter((l) => !productId || l.productId === productId);
const originalError = console.error;
test.beforeEach(async () => {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  console.error = () => {};
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  await C('users')
    .doc('staff')
    .set({ data: { role: 'admin', createdAt: 2 } });
  await C('counters')
    .doc('timer')
    .set({ data: { at: Date.now() } }); // 定时任务在跑：管理页不做兜底维护，快照更干净
});
test.afterEach(() => {
  console.error = originalError;
});

test('订单归档 / 恢复记录 archivedBy、restoredBy 与时间；事务内重读状态', async () => {
  await C('orders')
    .doc('O1')
    .set({ data: { openid: 'c1', status: 'completed', total: 100, items: [], createdAt: 1 } });
  await C('orders')
    .doc('O2')
    .set({ data: { openid: 'c1', status: 'paid', total: 100, items: [], createdAt: 1 } });
  as('staff');
  await ok('deleteOrder', { id: 'O1' });
  let o = store().orders.O1;
  assert.equal(o.archived, true);
  assert.equal(o.archivedBy, 'staff');
  assert.ok(o.archivedAt > 0);
  assert.match((await call('deleteOrder', { id: 'O1' })).msg, /不存在/, '已归档不能重复归档');
  assert.match((await call('deleteOrder', { id: 'O2' })).msg, /还没处理完/);
  assert.match((await call('deleteOrder', {})).msg, /不存在/);
  as('boss');
  await ok('restoreOrder', { id: 'O1' });
  o = store().orders.O1;
  assert.equal(o.archived, false);
  assert.equal(o.restoredBy, 'boss');
  assert.ok(o.restoredAt > 0);
  assert.equal(o.archivedBy, 'staff', '归档人保留');
  assert.match((await call('restoreOrder', { id: 'O1' })).msg, /未归档/);
});

test('手工发货记录 shippedBy（首次）与 expressNoBy（每次改单号），自动运单不受影响', async () => {
  await C('orders')
    .doc('E1')
    .set({
      data: {
        openid: 'c1',
        source: 'group',
        fulfillment: 'express',
        status: 'paid',
        total: 100,
        items: [],
        createdAt: 1,
      },
    });
  as('staff');
  await ok('shipOrder', { id: 'E1', expressNo: 'SF100' });
  let o = store().orders.E1;
  assert.equal(o.status, 'shipped');
  assert.equal(o.shippedBy, 'staff');
  assert.equal(o.shipVia, 'manual');
  assert.equal(o.expressNoBy, 'staff');
  assert.ok(o.expressNoAt > 0);
  as('boss');
  await ok('shipOrder', { id: 'E1', expressNo: 'SF200' });
  o = store().orders.E1;
  assert.equal(o.expressNo, 'SF200');
  assert.equal(o.shippedBy, 'staff', '首次发货人不被覆盖');
  assert.equal(o.expressNoBy, 'boss', '改单号的人');
});

test('商品新建 / 编辑记录 createdBy、updatedBy；改价、改库存（编辑页合并）各写一条 product_logs', async () => {
  as('staff');
  const { _id } = await ok('saveProduct', {
    product: { name: '卷', skus: [{ id: 's', name: '单个', price: 1200, stock: 10 }] },
    requestId: 'new-1',
  });
  let p = store().products[_id];
  assert.equal(p.createdBy, 'staff');
  assert.equal(p.updatedBy, 'staff');
  assert.equal(logs(_id).length, 0, '新建不写改价改库存流水');
  as('boss');
  await ok('saveProduct', {
    product: {
      _id,
      name: '卷',
      skus: [
        { id: 's', name: '单个', price: 1500, stock: 13, stockBase: 10 },
        { id: 't', name: '两个', price: 2000, stock: 5 },
      ],
    },
    requestId: 'edit-1',
  });
  p = store().products[_id];
  assert.equal(p.updatedBy, 'boss');
  assert.equal(p.skus[0].price, 1500);
  assert.equal(p.skus[0].stock, 13);
  const rows = logs(_id);
  const price = rows.find((l) => l.kind === 'price'),
    stock = rows.find((l) => l.kind === 'stock'),
    add = rows.find((l) => l.kind === 'sku-add');
  assert.deepEqual(
    [price.skuId, price.before, price.after, price.operator, price.requestId],
    ['s', 1200, 1500, 'boss', 'edit-1'],
  );
  assert.deepEqual(
    [stock.skuId, stock.before, stock.after, stock.via, stock.operator],
    ['s', 10, 13, 'saveProduct', 'boss'],
  );
  assert.equal(add.skuId, 't');
  assert.equal(add.operator, 'boss');
  for (const l of rows) assert.ok(l.at > 0, '带时间');
  // 同一 requestId 重放不重复写流水
  await ok('saveProduct', {
    product: { _id, name: '卷', skus: [{ id: 's', name: '单个', price: 1500, stock: 16, stockBase: 13 }] },
    requestId: 'edit-1',
  });
  assert.equal(logs(_id).length, rows.length);
  // 只改名字不写流水
  await ok('saveProduct', { product: { _id, name: '肉桂卷' }, requestId: 'edit-2' });
  assert.equal(logs(_id).length, rows.length);
});

test('单独改库存（增减量 / 绝对值）写 product_logs，带操作者、改前改后；STOCK_CHANGED 不写', async () => {
  await C('products')
    .doc('p')
    .set({ data: { name: '卷', onSale: true, skus: [{ id: 's', name: '单个', price: 1200, stock: 10 }] } });
  as('staff');
  await ok('adjustProductStock', { id: 'p', skuId: 's', delta: -3 });
  as('boss');
  await ok('adjustProductStock', { id: 'p', skuId: 's', stock: 20, expectedStock: 7 });
  const r = await call('adjustProductStock', { id: 'p', skuId: 's', stock: 1, expectedStock: 99 });
  assert.equal(r.ok, false);
  const rows = logs('p');
  assert.equal(rows.length, 2);
  const row = (who) => {
    const l = rows.find((x) => x.operator === who);
    return [l.kind, l.before, l.after, l.delta, l.via];
  };
  assert.deepEqual(row('staff'), ['stock', 10, 7, -3, 'adjustProductStock']);
  assert.deepEqual(row('boss'), ['stock', 7, 20, undefined, 'adjustProductStock']);
  assert.equal(store().products.p.updatedBy, 'boss');
});

test('下架删除商品记录 archivedBy 与 product_logs；不存在的商品不写', async () => {
  await C('products')
    .doc('p')
    .set({ data: { name: '卷', onSale: true, skus: [] } });
  as('staff');
  await ok('deleteProduct', { id: 'p' });
  const p = store().products.p;
  assert.equal(p.archived, true);
  assert.equal(p.onSale, false);
  assert.equal(p.archivedBy, 'staff');
  assert.ok(p.archivedAt > 0);
  assert.deepEqual(
    logs('p').map((l) => [l.kind, l.operator]),
    [['archive', 'staff']],
  );
  assert.match((await call('deleteProduct', { id: 'nope' })).msg, /不存在/);
  assert.match((await call('deleteProduct', {})).msg, /不存在/);
  assert.equal(logs().length, 1);
});
