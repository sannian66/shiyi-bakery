// 运行：node --test tools/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');

const mock = require('./mock-sdk');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  if (req === 'wx-server-sdk') return require.resolve('./mock-sdk');
  return origResolve.call(this, req, ...rest);
};
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const api = require(API_DIR);

const as = (openid) => (mock.__state.openid = openid);
async function call(action, params = {}) { return api.main({ action, ...params }, {}); }
async function ok(action, params) { const r = await call(action, params); assert.equal(r.ok, true, `${action}: ${r.msg}`); return r.data; }
async function fail(action, params, re) { const r = await call(action, params); assert.equal(r.ok, false, `${action} 应该失败`); if (re) assert.match(r.msg, re); return r; }

async function setupShop() {
  mock.__reset();
  shop.MOCK_PAY = true; shop.MCH_ID = '';
  as('boss');
  await ok('login');
  await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE, nickname: '十一' });
  const cat = await ok('saveCategory', { category: { name: '欧包' } });
  const p1 = await ok('saveProduct', { product: { name: '海盐卷', categoryId: cat._id, dinein: true, mail: true, skus: [{ name: '单个', price: 1200, stock: 5 }, { name: '四个装', price: 4200, stock: null }] } });
  const p2 = await ok('saveProduct', { product: { name: '肉桂卷', dinein: true, mail: false, skus: [{ name: '默认', price: 1800, stock: 2 }] } });
  const table = await ok('saveTable', { table: { name: '3 号桌' } });
  const { products } = await ok('products');
  const sku = (pid, i) => products.find((p) => p._id === pid).skus[i].id;
  return { p1: p1._id, p2: p2._id, table: table._id, sku };
}

test('顾客不能调管理接口、邀请码错误不能成为管理员', async () => {
  await setupShop();
  as('cust');
  await fail('saveProduct', { product: { name: 'x', skus: [{ price: 1 }] } }, /没有管理权限/);
  await fail('joinAdmin', { code: 'wrong' }, /邀请码不对/);
  const me = await ok('login');
  assert.equal(me.isAdmin, false);
});

test('堂食：扣库存、模拟支付、取餐号递增、出餐', async () => {
  const s = await setupShop();
  as('cust');
  const menu = await ok('menu', { mode: 'dinein' });
  assert.equal(menu.products.length, 2);
  const o = await ok('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }, { productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }, { productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] });
  assert.equal(o.total, 1200 * 3 + 1800);
  assert.equal(o.shippingFee, 0);
  assert.equal(o.tableName, '3 号桌');
  assert.equal(o.items.length, 2, '同 SKU 合并');
  const m2 = await ok('menu', { mode: 'dinein' });
  assert.equal(m2.products.find((p) => p._id === s.p1).skus[0].stock, 2);
  const pr = await ok('payOrder', { id: o._id });
  assert.equal(pr.mock, true);
  const d = await ok('order', { id: o._id });
  assert.equal(d.status, 'paid');
  assert.equal(d.pickupNo, '001');
  const o2 = await ok('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }] });
  await ok('payOrder', { id: o2._id });
  assert.equal((await ok('order', { id: o2._id })).pickupNo, '002');
  as('other');
  await fail('order', { id: o._id }, /不存在/);
  as('boss');
  const pending = await ok('adminOrders', { tab: 'dinein' });
  assert.equal(pending.length, 2);
  assert.equal(pending[0]._id, o._id, '先付款的排前面');
  await ok('serveOrder', { id: o._id });
  assert.equal((await ok('adminOrder', { id: o._id })).status, 'completed');
  const dash = await ok('dashboard');
  assert.equal(dash.todayCount, 2);
  assert.equal(dash.pendingDinein, 1);
});

test('库存不足/卖完/不支持的渠道/无桌号会被拦住且不扣库存', async () => {
  const s = await setupShop();
  as('cust');
  await fail('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 3 }] }, /只剩 2 份/);
  await fail('createOrder', { type: 'dinein', tableId: 'nope', items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] }, /扫桌上的二维码/);
  await fail('createOrder', { type: 'mail', address: { userName: 'a', telNumber: '1', detailInfo: 'x' }, items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] }, /不支持邮寄/);
  // 事务回滚：前一个商品已扣的库存要还回去
  await fail('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }, { productId: s.p2, skuId: s.sku(s.p2, 0), qty: 9 }] }, /只剩/);
  const m = await ok('menu', { mode: 'dinein' });
  assert.equal(m.products.find((p) => p._id === s.p1).skus[0].stock, 5);
  await ok('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 2 }] });
  await fail('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] }, /卖完啦/);
});

test('邮寄：邮费与满额包邮、取消返还库存、发货、确认收货', async () => {
  const s = await setupShop();
  as('boss');
  await ok('saveSettings', { settings: { shippingFee: 1500, freeShippingOver: 5000 } });
  as('cust');
  const addr = { userName: '小明', telNumber: '13800000000', provinceName: '浙江省', cityName: '杭州市', countyName: '西湖区', detailInfo: '文三路 1 号' };
  await fail('createOrder', { type: 'mail', items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] }, /地址/);
  const a = await ok('createOrder', { type: 'mail', address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }] });
  assert.equal(a.shippingFee, 1500);
  assert.equal(a.total, 2400 + 1500);
  await ok('cancelOrder', { id: a._id });
  assert.equal((await ok('order', { id: a._id })).status, 'cancelled');
  assert.equal((await ok('menu', { mode: 'mail' })).products[0].skus[0].stock, 5);
  const b = await ok('createOrder', { type: 'mail', address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 2 }] });
  assert.equal(b.shippingFee, 0, '满 50 包邮');
  await ok('payOrder', { id: b._id });
  await fail('cancelOrder', { id: b._id }, /联系店家/);
  as('boss');
  assert.equal((await ok('adminOrders', { tab: 'ship' })).length, 1);
  await fail('shipOrder', { id: b._id }, /快递单号/);
  await ok('shipOrder', { id: b._id, expressNo: 'SF123' });
  as('cust');
  await ok('confirmReceive', { id: b._id });
  assert.equal((await ok('order', { id: b._id })).status, 'completed');
});

test('开团：未开始/进行中/截团、团限量、团购价、包邮、汇总', async () => {
  const s = await setupShop();
  as('boss');
  const t = Date.now();
  const g = await ok('saveGroup', { group: { title: '周末欧包团', startAt: t - 1000, endAt: t + 3600e3, freeShipping: true, shipNote: '周六统一发', items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), price: 3800, stock: 3 }] } });
  const up = await ok('saveGroup', { group: { title: '下周团', startAt: t + 3600e3, endAt: t + 7200e3, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), price: 1000 }] } });
  as('cust');
  const list = await ok('groups');
  assert.deepEqual(list.map((x) => x.state), ['active', 'upcoming']);
  const addr = { userName: '小红', telNumber: '139', detailInfo: '某路' };
  await fail('createOrder', { type: 'group', groupId: up._id, address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] }, /还没开团/);
  await fail('createOrder', { type: 'group', groupId: g._id, address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] }, /团里没有/);
  const o = await ok('createOrder', { type: 'group', groupId: g._id, address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 2 }] });
  assert.equal(o.total, 7600, '团购价 + 包邮');
  assert.equal(o.shipNote, '周六统一发');
  await fail('createOrder', { type: 'group', groupId: g._id, address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 2 }] }, /只剩 1 份/);
  await ok('payOrder', { id: o._id });
  const gd = await ok('group', { id: g._id });
  assert.equal(gd.items[0].sold, 2);
  assert.equal(gd.joined, 1);
  as('boss');
  const sum = await ok('groupSummary', { id: g._id });
  assert.equal(sum.orderCount, 1);
  assert.deepEqual(sum.bake, [{ name: '海盐卷｜四个装', qty: 2 }]);
  // 编辑团时限量不能低于已售
  await ok('saveGroup', { group: { _id: g._id, title: '周末欧包团', startAt: t - 1000, endAt: t + 3600e3, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), price: 3800, stock: 1 }] } });
  assert.equal((await ok('group', { id: g._id })).items[0].stock, 2);
  assert.equal((await ok('group', { id: g._id })).items[0].sold, 2, '编辑后已售数保留');
  await ok('closeGroup', { id: g._id });
  as('cust');
  await fail('createOrder', { type: 'group', groupId: g._id, address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }] }, /截团/);
});

test('超时未付款：定时任务取消并返还团量', async () => {
  const s = await setupShop();
  as('boss');
  const t = Date.now();
  const g = await ok('saveGroup', { group: { title: '团', startAt: t - 1000, endAt: t + 3600e3, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), price: 900, stock: 2 }] } });
  as('cust');
  const o = await ok('createOrder', { type: 'group', groupId: g._id, address: { userName: 'a', telNumber: '1', detailInfo: 'x' }, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }] });
  mock.__store().orders[o._id].expireAt = Date.now() - 1;
  const r = await api.main({ Type: 'Timer' });
  assert.equal(r.cancelled, 1);
  const gd = await ok('group', { id: g._id });
  assert.equal(gd.items[0].sold, 0);
  assert.equal(gd.joined, 0);
  await fail('payOrder', { id: o._id }, /已支付或已关闭/);
});

test('真实支付模式：统一下单参数、回调查单入账、超时前已付不被取消、退款', async () => {
  const s = await setupShop();
  shop.MOCK_PAY = false; shop.MCH_ID = '1900000109';
  try {
    as('cust');
    const o = await ok('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] });
    const pr = await ok('payOrder', { id: o._id });
    assert.ok(pr.payment);
    const call0 = mock.__state.payCalls[0];
    assert.equal(call0.totalFee, 1200);
    assert.equal(call0.subMchId, '1900000109');
    assert.equal(call0.functionName, 'payNotify');
    assert.equal(call0.openid, 'cust');
    assert.match(call0.timeExpire, /^\d{14}$/);
    // 回调到达前确认：未付款
    assert.equal((await ok('confirmPay', { id: o._id })).status, 'unpaid');
    // 用户实际付款 → 回调（OPENID 为空）
    mock.__state.paidOrders.add(o.orderNo);
    as('');
    await api.main({ action: '__payNotify', orderNo: o.orderNo });
    as('cust');
    const d = await ok('order', { id: o._id });
    assert.equal(d.status, 'paid');
    assert.equal(d.pickupNo, '001');
    // 伪造回调：顾客身份调用无效
    const o2 = await ok('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] });
    const forged = await api.main({ action: '__payNotify', orderNo: o2.orderNo });
    assert.equal(forged.ok, false);
    // 已付款但回调丢失 + 超时：定时任务查单后入账而不是取消
    mock.__state.paidOrders.add(o2.orderNo);
    mock.__store().orders[o2._id].expireAt = Date.now() - 1;
    await api.main({ Type: 'Timer' });
    assert.equal((await ok('order', { id: o2._id })).status, 'paid');
    // 退款
    as('boss');
    await fail('refundOrder', { id: o._id, amount: 99999 }, /金额不对/);
    await ok('refundOrder', { id: o._id, amount: 500, reason: '少给了一个' });
    const r = await ok('adminOrder', { id: o._id });
    assert.equal(r.refundAmount, 500);
    assert.equal(r.status, 'paid', '部分退款不改状态');
    await fail('refundOrder', { id: o._id }, /退过款/);
    await ok('refundOrder', { id: o2._id });
    assert.equal((await ok('adminOrder', { id: o2._id })).status, 'refunded');
    const refundCall = mock.__state.payCalls.find((c) => c.refund && c.refund.outTradeNo === o2.orderNo).refund;
    assert.equal(refundCall.refundFee, 1200);
    assert.equal(refundCall.totalFee, 1200);
  } finally {
    shop.MOCK_PAY = true; shop.MCH_ID = '';
  }
});

test('收款未配置且关闭模拟支付时不能下单', async () => {
  const s = await setupShop();
  shop.MOCK_PAY = false; shop.MCH_ID = '';
  try {
    as('cust');
    await fail('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] }, /未开通在线收款/);
  } finally { shop.MOCK_PAY = true; }
});

test('管理：至少保留一个管理员、商品校验', async () => {
  await setupShop();
  as('boss');
  const staff = await ok('staff');
  await fail('removeStaff', { id: staff[0]._id }, /至少要保留/);
  await fail('saveProduct', { product: { name: '', skus: [{ price: 100 }] } }, /名称/);
  await fail('saveProduct', { product: { name: 'x', skus: [{ price: 0 }] } }, /价格/);
  await fail('saveProduct', { product: { name: 'x', skus: [] } }, /规格/);
});

test('删除订单：进行中的单拦住，已结束的单能删', async () => {
  const s = await setupShop();
  as('cust');
  const o = await ok('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] });
  await ok('payOrder', { id: o._id }); // 付完款就是「待出餐」，不能删
  as('boss');
  await fail('deleteOrder', { id: o._id }, /还没处理完/);
  await ok('serveOrder', { id: o._id }); // 出餐后已成结束态，可以删
  await ok('deleteOrder', { id: o._id });
  await fail('adminOrder', { id: o._id }, /不存在/);
  await fail('deleteOrder', { id: o._id }, /不存在/);
});
