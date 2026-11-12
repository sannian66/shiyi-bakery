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
  const stock = async () => (await ok('menu', { mode: 'dinein' })).products.find((p) => p._id === s.p1).skus[0].stock;
  // 未付款的单还占着库存：不能删，否则库存就还不回来了；取消（库存还回去）之后才能删
  const u = await ok('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }] });
  assert.equal(await stock(), 3);
  as('boss');
  await fail('deleteOrder', { id: u._id }, /还没付款/);
  as('cust');
  await ok('cancelOrder', { id: u._id });
  assert.equal(await stock(), 5);
  as('boss');
  await ok('deleteOrder', { id: u._id });
  assert.equal(await stock(), 5, '删除已取消的单不会动库存');

  as('cust');
  const o = await ok('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] });
  await ok('payOrder', { id: o._id }); // 付完款就是「待出餐」，不能删
  as('boss');
  await fail('deleteOrder', { id: o._id }, /还没处理完/);
  const shown = await ok('adminOrder', { id: o._id });
  assert.equal(shown.mock, true, '模拟支付的单带「测试单」标记');
  assert.equal('transactionId' in shown, false, '支付流水号不外传');
  await ok('serveOrder', { id: o._id }); // 出餐后已成结束态，可以删
  await ok('deleteOrder', { id: o._id });
  await fail('adminOrder', { id: o._id }, /不存在/);
  await fail('deleteOrder', { id: o._id }, /不存在/);
});

test('邀请码防猜：连续输错 5 次锁 1 小时，锁定期间输对也不行，到期后恢复', async () => {
  await setupShop();
  const users = () => mock.__store().users;
  as('thief');
  await ok('login');
  for (let left = 4; left >= 1; left--) await fail('joinAdmin', { code: 'guess' + left }, new RegExp(`还能试 ${left} 次`));
  await fail('joinAdmin', { code: 'guess0' }, /请 60 分钟后再试/);
  await fail('joinAdmin', { code: shop.ADMIN_INVITE_CODE }, /分钟后再试/);
  assert.equal((await ok('login')).isAdmin, false, '锁定期间输对也不能成为店员');
  // 别的微信不受影响
  as('newbie');
  await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE, nickname: '花花' });
  // 锁到期后重新计数，输对就能进
  as('thief');
  users().thief.joinLockedUntil = Date.now() - 1;
  await fail('joinAdmin', { code: 'again' }, /还能试 4 次/);
  await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE });
  assert.equal((await ok('login')).isAdmin, true);
  assert.ok(!users().thief.joinFails, '输对后失败次数清零');
  // 从没打开过小程序（没有档案）的人，输错也会被记下来
  as('ghost');
  await fail('joinAdmin', { code: 'a' }, /还能试 4 次/);
  assert.equal(users().ghost.joinFails, 1);
  assert.equal(users().ghost.role, 'customer');
  // 输错次数过 1 小时自动清零：偶尔手滑不会攻成一次锁定
  await fail('joinAdmin', { code: 'b' }, /还能试 3 次/);
  users().ghost.joinFailAt = Date.now() - 61 * 60e3;
  await fail('joinAdmin', { code: 'c' }, /还能试 4 次/);
  // 已经是店员的人输错，不会丢掉店员身份和称呼
  as('boss');
  await fail('joinAdmin', { code: 'oops' }, /邀请码不对/);
  assert.equal((await ok('login')).isAdmin, true);
  assert.equal(users().boss.nickname, '十一');
  // 邀请码太短时店铺管理首页会提醒；被清空时谁也进不来（不会「空对空」放行）
  const real = shop.ADMIN_INVITE_CODE;
  try {
    assert.equal((await ok('dashboard')).weakInviteCode, false);
    shop.ADMIN_INVITE_CODE = '1111';
    assert.equal((await ok('dashboard')).weakInviteCode, true);
    shop.ADMIN_INVITE_CODE = '';
    as('nobody');
    await fail('joinAdmin', { code: '' }, /邀请码不对/);
  } finally { shop.ADMIN_INVITE_CODE = real; }
});

test('到店自取：不用桌号和地址、没邮费、和堂食共用取餐号、备好了 → 取走', async () => {
  const s = await setupShop();
  as('cust');
  // 没单独设置过「可以自取」的老商品，跟着「堂食可点」走
  assert.equal((await ok('menu', { mode: 'pickup' })).products.length, 2);
  const o = await ok('createOrder', { type: 'pickup', pickupTime: '15:30', pickupPhone: '138 0000-0000abc', items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }] });
  assert.equal(o.total, 2400);
  assert.equal(o.shippingFee, 0);
  assert.equal(o.address, null);
  assert.equal(o.tableName, '');
  assert.equal(o.pickupTime, '15:30');
  assert.equal(o.pickupPhone, '138 0000-0000', '电话只留数字和常见分隔符');
  const loose = await ok('createOrder', { type: 'pickup', pickupTime: '晚点吧', items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] });
  assert.equal(loose.pickupTime, '', '不是时间的内容当作「尽快」');
  await ok('payOrder', { id: o._id });
  assert.equal((await ok('order', { id: o._id })).pickupNo, '001');
  const d = await ok('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }] });
  await ok('payOrder', { id: d._id });
  assert.equal((await ok('order', { id: d._id })).pickupNo, '002', '堂食和自取共用取餐号，不会重号');

  as('boss');
  assert.equal((await ok('adminOrders', { tab: 'dinein' })).length, 2, '自取和堂食一起出现在「待出餐」');
  assert.equal((await ok('adminOrders', { tab: 'ship' })).length, 0);
  assert.equal((await ok('dashboard')).pendingDinein, 2);
  await fail('shipOrder', { id: o._id, expressNo: 'SF1' }, /状态不对/);
  await fail('readyOrder', { id: d._id }, /状态不对/);
  await ok('readyOrder', { id: o._id });
  const ready = await ok('adminOrder', { id: o._id });
  assert.ok(ready.readyAt > 0);
  assert.equal(ready.status, 'paid', '备好了还没取走，订单不算完成');
  await fail('deleteOrder', { id: o._id }, /还没处理完/);
  await ok('serveOrder', { id: o._id });
  assert.equal((await ok('adminOrder', { id: o._id })).status, 'completed');
  await fail('readyOrder', { id: o._id }, /状态不对/);

  // 商品可以单独关掉 / 打开自取
  await ok('saveProduct', { product: { _id: s.p1, pickup: false } });
  const mailOnly = await ok('saveProduct', { product: { name: '杏仁瓦片', dinein: false, pickup: true, mail: true, skus: [{ name: '一罐', price: 4500 }] } });
  const { products } = await ok('products');
  assert.equal(products.find((p) => p._id === s.p1).pickup, false);
  assert.equal(products.find((p) => p._id === s.p2).pickup, true, '没设置过的跟着堂食');
  as('cust');
  const m = await ok('menu', { mode: 'pickup' });
  assert.deepEqual(m.products.map((p) => p.name).sort(), ['杏仁瓦片', '肉桂卷']);
  assert.equal((await ok('menu', { mode: 'dinein' })).products.some((p) => p._id === mailOnly._id), false);
  await fail('createOrder', { type: 'pickup', items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] }, /不支持自取/);
  // 店主可以暂停自取接单
  as('boss');
  await ok('saveSettings', { settings: { pickupOpen: false } });
  as('cust');
  await fail('createOrder', { type: 'pickup', items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] }, /自取暂停接单/);
});

test('一键补货：填了每日数量的规格恢复库存，没填的不动', async () => {
  const s = await setupShop();
  as('boss');
  assert.deepEqual(await ok('restock'), { products: 0, skus: 0 }, '谁都没填每日数量时什么也不改');
  await ok('saveProduct', { product: { _id: s.p1, skus: [
    { id: s.sku(s.p1, 0), name: '单个', price: 1200, stock: 5, dailyStock: 8 },
    { id: s.sku(s.p1, 1), name: '四个装', price: 4200, stock: null, dailyStock: '' },
  ] } });
  as('cust');
  const o = await ok('createOrder', { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 4 }, { productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] });
  await ok('payOrder', { id: o._id });
  const menu = await ok('menu', { mode: 'dinein' });
  assert.equal(menu.products.find((p) => p._id === s.p1).skus[0].stock, 1);
  assert.equal('dailyStock' in menu.products.find((p) => p._id === s.p1).skus[0], false, '每日数量不给顾客看');
  await fail('restock', {}, /没有管理权限/);

  as('boss');
  assert.deepEqual(await ok('restock'), { products: 1, skus: 1 });
  const { products } = await ok('products');
  const p1 = products.find((p) => p._id === s.p1), p2 = products.find((p) => p._id === s.p2);
  assert.equal(p1.skus[0].stock, 8, '恢复成每日数量');
  assert.equal(p1.skus[0].price, 1200);
  assert.equal(p1.skus[1].stock, null, '没填每日数量的规格不动');
  assert.equal(p2.skus[0].stock, 1, '没填每日数量的商品不动');
  // 快速改库存（只传库存）不会把每日数量弄丢
  await ok('saveProduct', { product: { _id: s.p1, skus: [{ ...p1.skus[0], stock: 0 }, p1.skus[1]] } });
  assert.deepEqual(await ok('restock'), { products: 1, skus: 1 });
  assert.equal((await ok('products')).products.find((p) => p._id === s.p1).skus[0].stock, 8);
});

test('微信通知：配了模板才发，出餐 / 备好 / 发货各发一次，顾客没授权不影响操作', async () => {
  const s = await setupShop();
  const msgs = () => mock.__state.msgCalls;
  const order = async (params) => {
    as('cust');
    const o = await ok('createOrder', params);
    await ok('payOrder', { id: o._id });
    as('boss');
    return o;
  };
  const addr = { userName: '小明', telNumber: '13800000000', provinceName: '浙江省', cityName: '杭州市', countyName: '西湖区', detailInfo: '文三路 1 号' };

  // 没配置模板：不让小程序弹授权，也不发
  as('cust');
  assert.deepEqual((await ok('login')).tmplIds, {});
  const o0 = await order({ type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }] });
  assert.equal((await ok('serveOrder', { id: o0._id })).notified, false);
  assert.equal(msgs().length, 0);

  const orig = shop.NOTIFY;
  shop.NOTIFY = {
    ready: { id: 'TPL_READY', fields: { character_string1: 'pickupNo', thing2: 'items', thing3: 'tip', phrase4: 'type' } },
    shipped: { id: 'TPL_SHIP', fields: { thing1: 'items', thing2: 'expressCompany', character_string3: 'expressNo', name4: 'receiver', thing5: 'address' } },
  };
  try {
    as('cust');
    assert.deepEqual((await ok('login')).tmplIds, { ready: 'TPL_READY', shipped: 'TPL_SHIP' });
    as('boss');
    const long = await ok('saveProduct', { product: { name: '超级无敌海盐黄油双层起司肉桂坚果全麦大列巴加大号', dinein: true, skus: [{ name: '默认', price: 100 }] } });
    const longSku = (await ok('products')).products.find((p) => p._id === long._id).skus[0].id;

    // 堂食出餐
    const o1 = await order({ type: 'dinein', tableId: s.table, items: [{ productId: long._id, skuId: longSku, qty: 3 }] });
    assert.equal((await ok('serveOrder', { id: o1._id })).notified, true);
    assert.equal(msgs().length, 1);
    const m1 = msgs()[0];
    assert.equal(m1.touser, 'cust');
    assert.equal(m1.templateId, 'TPL_READY');
    assert.equal(m1.page, 'pages/order/order?id=' + o1.orderNo);
    assert.equal(m1.data.character_string1.value, '002');
    assert.equal(m1.data.phrase4.value, '堂食');
    assert.match(m1.data.thing2.value, /等3件$/);
    for (const k of ['thing2', 'thing3']) assert.ok(m1.data[k].value.length <= 20, k + ' 不超过 20 个字');

    // 自取：「备好了」时发一次，重复点和「已取走」都不再发
    const o2 = await order({ type: 'pickup', items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] });
    assert.equal((await ok('readyOrder', { id: o2._id })).notified, true);
    assert.equal((await ok('readyOrder', { id: o2._id })).notified, false);
    assert.equal((await ok('serveOrder', { id: o2._id })).notified, false);
    assert.equal(msgs().length, 2);
    assert.equal(msgs()[1].data.phrase4.value, '自取');
    assert.equal(msgs()[1].data.thing2.value, '肉桂卷');

    // 邮寄：第一次发货时发，改单号不再发
    const o3 = await order({ type: 'mail', address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] });
    assert.equal((await ok('shipOrder', { id: o3._id, expressNo: 'SF123' })).notified, true);
    assert.equal((await ok('shipOrder', { id: o3._id, expressNo: 'SF456' })).notified, false);
    assert.equal(msgs().length, 3);
    const m3 = msgs()[2];
    assert.equal(m3.templateId, 'TPL_SHIP');
    assert.equal(m3.data.character_string3.value, 'SF123');
    assert.equal(m3.data.thing2.value, '顺丰速运');
    assert.equal(m3.data.name4.value, '小明');
    assert.equal(m3.data.thing5.value, '浙江省杭州市西湖区文三路 1 号');

    // 顾客没点「允许」：出餐照常完成，只是没通知到
    mock.__state.msgFail = true;
    const o4 = await order({ type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }] });
    assert.equal((await ok('serveOrder', { id: o4._id })).notified, false);
    assert.equal((await ok('adminOrder', { id: o4._id })).status, 'completed');
  } finally { shop.NOTIFY = orig; }
});
