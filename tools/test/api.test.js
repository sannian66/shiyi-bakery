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
const ordersLib = require(path.join(API_DIR, 'lib/orders.js'));
// 下单必须带 quoteToken：旧用例按顾客流程先取报价再提交（报价失败时由 createOrder 报原本的错误）。
const rawCreateOrder = ordersLib.createOrder;
ordersLib.createOrder = async (openid, p = {}) =>
  rawCreateOrder(
    openid,
    p.quoteToken !== undefined
      ? p
      : { ...p, quoteToken: (await ordersLib.checkoutQuote(openid, p).catch(() => ({}))).quoteToken || '' },
  );
const validAddress = {
  userName: '测试顾客',
  telNumber: '13800000000',
  provinceName: '浙江省',
  cityName: '杭州市',
  countyName: '西湖区',
  detailInfo: '测试路1号',
};

const as = (openid) => (mock.__state.openid = openid);
// 评审3 P3-2：资金类接口必须带请求号；这里的旧用例每次调用都相当于一次新请求，自动补一个不重复的请求号（缺号被拒的用例见 money4.test.js）。
let requestSeq = 0;
async function call(action, params = {}) {
  const extra =
    api.__routes.REQUEST_ID_REQUIRED.includes(action) && !('requestId' in params)
      ? { requestId: 'api-test-' + ++requestSeq }
      : {};
  return api.main({ action, ...params, ...extra }, {});
}
async function ok(action, params) {
  const r = await call(action, params);
  assert.equal(r.ok, true, `${action}: ${r.msg}`);
  return r.data;
}
async function fail(action, params, re) {
  const r = await call(action, params);
  assert.equal(r.ok, false, `${action} 应该失败`);
  if (re) assert.match(r.msg, re);
  return r;
}

/** 假时钟：把「现在」固定在某个北京时间（如 '2026-11-13 06:00'），测试里可以拨动 */
async function withClock(start, fn) {
  const real = Date.now;
  const at = (cn) => Date.parse(cn.replace(' ', 'T') + ':00+08:00');
  let t = at(start);
  Date.now = () => t;
  try {
    return await fn({
      set: (cn) => {
        t = at(cn);
      },
      add: (min) => {
        t += min * 60e3;
      },
    });
  } finally {
    Date.now = real;
  }
}
const timer = async () => {
  const previous = mock.__state.openid;
  as('');
  try {
    return await api.main({ Type: 'Timer' });
  } finally {
    as(previous);
  }
};

async function setupShop() {
  mock.__reset();
  mock.__store().settings = {
    integrations: {
      _id: 'integrations',
      kuaidi100: {
        enabled: true,
        key: 'test-key',
        secret: 'test-secret',
        printerId: 'test-printer',
        callbackUrl: 'https://example.test/callback',
        defaultWeightKg: 1,
        sender: { name: '测试店', phone: '13800000001', address: '测试店地址' },
        carriers: [{ code: 'shunfeng', partnerId: 'test-account', tempId: 'test-template' }],
      },
      dada: {
        enabled: true,
        appKey: 'test-key',
        appSecret: 'test-secret',
        sourceId: 'test-source',
        shopNo: 'test-shop',
        environment: 'sandbox',
        callbackUrl: 'https://example.test/callback',
        defaultWeightKg: 1,
      },
    },
  };
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  as('boss');
  await ok('login');
  await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE, nickname: '十一' });
  const cat = await ok('saveCategory', { category: { name: '欧包' } });
  const p1 = await ok('saveProduct', {
    product: {
      name: '海盐卷',
      categoryId: cat._id,
      dinein: true,
      mail: true,
      skus: [
        { name: '单个', price: 1200, stock: 5 },
        { name: '四个装', price: 4200, stock: null },
      ],
    },
  });
  const p2 = await ok('saveProduct', {
    product: { name: '肉桂卷', dinein: true, mail: false, skus: [{ name: '默认', price: 1800, stock: 2 }] },
  });
  const table = await ok('saveTable', { table: { name: '3 号桌' } });
  const { products } = await ok('products');
  const sku = (pid, i) => products.find((p) => p._id === pid).skus[i].id;
  return { p1: p1._id, p2: p2._id, table: table._id, sku };
}

async function postalGroup(s) {
  const previous = mock.__state.openid;
  as('boss');
  try {
    const p = (await ok('products')).products.find((p) => p._id === s.p1);
    return await ok('saveGroup', {
      group: {
        title: '快递团',
        startAt: Date.now() - 1000,
        endAt: Date.now() + 3600e3,
        allowedFulfillments: ['express'],
        defaultCarrier: 'shunfeng',
        items: p.skus.map((k) => ({ productId: p._id, skuId: k.id, price: k.price, stock: null })),
      },
    });
  } finally {
    as(previous);
  }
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
  const o = await ok('createOrder', {
    type: 'dinein',
    tableId: s.table,
    items: [
      { productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 },
      { productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 },
      { productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 },
    ],
  });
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
  const o2 = await ok('createOrder', {
    type: 'dinein',
    tableId: s.table,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }],
  });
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
  assert.equal(dash.todayCount, 0, '模拟订单不计正式营业订单');
  assert.equal(dash.todayIncome, 0);
  assert.equal(dash.testCount, 2);
  assert.equal(dash.pendingDinein, 1);
});

test('库存不足/卖完/不支持的渠道/无桌号会被拦住且不扣库存', async () => {
  const s = await setupShop();
  as('cust');
  await fail(
    'createOrder',
    { type: 'dinein', tableId: s.table, items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 3 }] },
    /只剩 2 份/,
  );
  await fail(
    'createOrder',
    { type: 'dinein', tableId: 'nope', items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] },
    /扫桌上的二维码/,
  );
  await fail(
    'createOrder',
    { type: 'mail', address: validAddress, items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] },
    /不支持邮寄/,
  );
  // 事务回滚：前一个商品已扣的库存要还回去
  await fail(
    'createOrder',
    {
      type: 'dinein',
      tableId: s.table,
      items: [
        { productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 },
        { productId: s.p2, skuId: s.sku(s.p2, 0), qty: 9 },
      ],
    },
    /只剩/,
  );
  const m = await ok('menu', { mode: 'dinein' });
  assert.equal(m.products.find((p) => p._id === s.p1).skus[0].stock, 5);
  await ok('createOrder', {
    type: 'dinein',
    tableId: s.table,
    items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 2 }],
  });
  await fail(
    'createOrder',
    { type: 'dinein', tableId: s.table, items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] },
    /卖完啦/,
  );
});

test('团购邮寄：普通邮寄被拦，邮费包邮、取消返团量、发货、确认收货', async () => {
  const s = await setupShop();
  as('boss');
  await ok('saveSettings', { settings: { shippingFee: 1500, freeShippingOver: 5000 } });
  const post = await postalGroup(s);
  as('cust');
  const addr = {
    userName: '小明',
    telNumber: '13800000000',
    provinceName: '浙江省',
    cityName: '杭州市',
    countyName: '西湖区',
    detailInfo: '文三路 1 号',
  };
  await fail(
    'createOrder',
    { type: 'mail', items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] },
    /普通点单不支持邮寄/,
  );
  const a = await ok('createOrder', {
    type: 'group',
    groupId: post._id,
    address: addr,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }],
  });
  assert.equal(a.shippingFee, 1500);
  assert.equal(a.total, 2400 + 1500);
  await ok('cancelOrder', { id: a._id });
  assert.equal((await ok('order', { id: a._id })).status, 'cancelled');
  assert.equal((await ok('menu', { mode: 'mail' })).products[0].skus[0].stock, 5);
  const b = await ok('createOrder', {
    type: 'group',
    groupId: post._id,
    address: addr,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 2 }],
  });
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
  const g = await ok('saveGroup', {
    group: {
      title: '周末欧包团',
      startAt: t - 1000,
      endAt: t + 3600e3,
      freeShipping: true,
      shipNote: '周六统一发',
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), price: 3800, stock: 3 }],
    },
  });
  const up = await ok('saveGroup', {
    group: {
      title: '下周团',
      startAt: t + 3600e3,
      endAt: t + 7200e3,
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), price: 1000 }],
    },
  });
  as('cust');
  const list = await ok('groups');
  assert.deepEqual(
    list.map((x) => x.state),
    ['active', 'upcoming'],
  );
  const addr = { ...validAddress, userName: '小红' };
  await fail(
    'createOrder',
    { type: 'group', groupId: up._id, address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] },
    /还没开团/,
  );
  await fail(
    'createOrder',
    { type: 'group', groupId: g._id, address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] },
    /团里没有/,
  );
  const o = await ok('createOrder', {
    type: 'group',
    groupId: g._id,
    address: addr,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 2 }],
  });
  assert.equal(o.total, 7600, '团购价 + 包邮');
  assert.equal(o.shipNote, '周六统一发');
  await fail(
    'createOrder',
    { type: 'group', groupId: g._id, address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 2 }] },
    /只剩 1 份/,
  );
  await ok('payOrder', { id: o._id });
  const gd = await ok('group', { id: g._id });
  assert.equal(gd.items[0].sold, 2);
  assert.equal(gd.joined, 1);
  as('boss');
  const sum = await ok('groupSummary', { id: g._id });
  assert.equal(sum.orderCount, 1);
  assert.deepEqual(sum.bake, [{ name: '海盐卷｜四个装', qty: 2 }]);
  // 编辑团时限量不能低于已售
  await ok('saveGroup', {
    group: {
      _id: g._id,
      title: '周末欧包团',
      startAt: t - 1000,
      endAt: t + 3600e3,
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), price: 3800, stock: 1 }],
    },
  });
  assert.equal((await ok('group', { id: g._id })).items[0].stock, 2);
  assert.equal((await ok('group', { id: g._id })).items[0].sold, 2, '编辑后已售数保留');
  await ok('closeGroup', { id: g._id });
  as('cust');
  await fail(
    'createOrder',
    { type: 'group', groupId: g._id, address: addr, items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }] },
    /截团/,
  );
});

test('超时未付款：定时任务取消并返还团量', async () => {
  const s = await setupShop();
  as('boss');
  const t = Date.now();
  const g = await ok('saveGroup', {
    group: {
      title: '团',
      startAt: t - 1000,
      endAt: t + 3600e3,
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), price: 900, stock: 2 }],
    },
  });
  as('cust');
  const o = await ok('createOrder', {
    type: 'group',
    groupId: g._id,
    address: validAddress,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }],
  });
  mock.__store().orders[o._id].expireAt = Date.now() - 1;
  const r = await timer();
  assert.equal(r.cancelled, 1);
  const gd = await ok('group', { id: g._id });
  assert.equal(gd.items[0].sold, 0);
  assert.equal(gd.joined, 0);
  await fail('payOrder', { id: o._id }, /已支付或已关闭/);
});

test('真实支付模式：统一下单参数、回调查单入账、超时前已付不被取消、退款', async () => {
  const s = await setupShop();
  shop.MOCK_PAY = false;
  shop.MCH_ID = '1900000109';
  process.env.INTERNAL_KEY = 'test-internal-key-0123456789abcdefXYZ';
  try {
    as('cust');
    const o = await ok('createOrder', {
      type: 'dinein',
      tableId: s.table,
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }],
    });
    const pr = await ok('payOrder', { id: o._id });
    assert.ok(pr.payment);
    const call0 = mock.__state.payCalls[0];
    assert.equal(call0.totalFee, 2400);
    assert.equal(call0.subMchId, '1900000109');
    assert.equal(call0.functionName, 'payNotify');
    assert.equal(call0.openid, 'cust');
    assert.match(call0.timeExpire, /^\d{14}$/);
    // 回调到达前确认：未付款
    assert.equal((await ok('confirmPay', { id: o._id })).status, 'unpaid');
    // 用户实际付款 → 回调（OPENID 为空）
    mock.__state.paidOrders.add(o.orderNo);
    as('');
    // 正式环境没带共享密钥的内部调用被拒（P2-1），带密钥才查单入账
    assert.equal((await api.main({ action: '__payNotify', orderNo: o.orderNo })).code, 403);
    await api.main({ action: '__payNotify', orderNo: o.orderNo, internalKey: 'test-internal-key-0123456789abcdefXYZ' });
    as('cust');
    const d = await ok('order', { id: o._id });
    assert.equal(d.status, 'paid');
    assert.equal(d.pickupNo, '001');
    // 伪造回调：顾客身份调用无效
    const o2 = await ok('createOrder', {
      type: 'dinein',
      tableId: s.table,
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }],
    });
    const forged = await api.main({ action: '__payNotify', orderNo: o2.orderNo });
    assert.equal(forged.ok, false);
    // 已付款但回调丢失 + 超时：定时任务查单后入账而不是取消
    await ok('payOrder', { id: o2._id });
    mock.__state.paidOrders.add(o2.orderNo);
    mock.__store().orders[o2._id].expireAt = Date.now() - 1;
    await timer();
    assert.equal((await ok('order', { id: o2._id })).status, 'paid');
    // 退款
    as('boss');
    await fail('refundOrder', { id: o._id, amount: 99999 }, /金额|商品|数量/);
    await ok('refundOrder', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }], reason: '退一份' });
    const r = await ok('adminOrder', { id: o._id });
    assert.equal(r.refundAmount, 1200);
    assert.equal(r.status, 'paid', '部分退款不改状态');
    await ok('refundOrder', { id: o._id });
    assert.equal((await ok('adminOrder', { id: o._id })).status, 'refunded', '允许第二次退剩余商品');
    await ok('refundOrder', { id: o2._id });
    assert.equal((await ok('adminOrder', { id: o2._id })).status, 'refunded');
    const refundCall = mock.__state.payCalls.find((c) => c.refund && c.refund.outTradeNo === o2.orderNo).refund;
    assert.equal(refundCall.refundFee, 1200);
    assert.equal(refundCall.totalFee, 1200);
  } finally {
    shop.MOCK_PAY = true;
    shop.MCH_ID = '';
    delete process.env.INTERNAL_KEY;
  }
});

test('收款未配置且关闭模拟支付时不能下单', async () => {
  const s = await setupShop();
  shop.MOCK_PAY = false;
  shop.MCH_ID = '';
  try {
    as('cust');
    await fail(
      'createOrder',
      { type: 'dinein', tableId: s.table, items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] },
      /未开通在线收款/,
    );
  } finally {
    shop.MOCK_PAY = true;
  }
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
  const u = await ok('createOrder', {
    type: 'dinein',
    tableId: s.table,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }],
  });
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
  const o = await ok('createOrder', {
    type: 'dinein',
    tableId: s.table,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }],
  });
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
  for (let left = 4; left >= 1; left--)
    await fail('joinAdmin', { code: 'guess' + left }, new RegExp(`还能试 ${left} 次`));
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
  } finally {
    shop.ADMIN_INVITE_CODE = real;
  }
});

test('到店自取：不用桌号和地址、没邮费、和堂食共用取餐号、备好了 → 取走', async () => {
  const s = await setupShop();
  as('cust');
  // 没单独设置过「可以自取」的老商品，跟着「堂食可点」走
  assert.equal((await ok('menu', { mode: 'pickup' })).products.length, 2);
  const o = await ok('createOrder', {
    type: 'pickup',
    pickupTime: '23:59',
    pickupPhone: '138 0000-0000abc',
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }],
  });
  assert.equal(o.total, 2400);
  assert.equal(o.shippingFee, 0);
  assert.equal(o.address, null);
  assert.equal(o.tableName, '');
  assert.equal(o.pickupTime, '23:59');
  assert.equal(o.pickupPhone, '138 0000-0000', '电话只留数字和常见分隔符');
  // 评审2-订单 P3-8：填了不是时间的内容直接拒绝（不再静默当作「尽快」）；不填才是「尽快」。
  await fail(
    'createOrder',
    { type: 'pickup', pickupTime: '晚点吧', items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] },
    /有效的取货时间/,
  );
  await ok('payOrder', { id: o._id });
  assert.equal((await ok('order', { id: o._id })).pickupNo, '001');
  const d = await ok('createOrder', {
    type: 'dinein',
    tableId: s.table,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }],
  });
  await ok('payOrder', { id: d._id });
  assert.equal((await ok('order', { id: d._id })).pickupNo, '002', '堂食和自取共用取餐号，不会重号');

  as('boss');
  assert.equal((await ok('adminOrders', { tab: 'dinein' })).length, 2, '自取和堂食一起出现在「待出餐」');
  assert.equal((await ok('adminOrders', { tab: 'ship' })).length, 0);
  assert.equal((await ok('dashboard')).pendingDinein, 2);
  await fail('shipOrder', { id: o._id, expressNo: 'SF1' }, /状态不对/);
  await ok('readyOrder', { id: d._id });
  await ok('readyOrder', { id: o._id });
  const ready = await ok('adminOrder', { id: o._id });
  assert.ok(ready.readyAt > 0);
  assert.equal(ready.status, 'paid', '备好了还没取走，订单不算完成');
  await fail('deleteOrder', { id: o._id }, /还没处理完/);
  await ok('serveOrder', { id: o._id });
  assert.equal((await ok('adminOrder', { id: o._id })).status, 'completed');
  await fail('readyOrder', { id: o._id }, /已结束|状态/);

  // 商品可以单独关掉 / 打开自取
  await ok('saveProduct', { product: { _id: s.p1, pickup: false } });
  const mailOnly = await ok('saveProduct', {
    product: { name: '杏仁瓦片', dinein: false, pickup: true, mail: true, skus: [{ name: '一罐', price: 4500 }] },
  });
  const { products } = await ok('products');
  assert.equal(products.find((p) => p._id === s.p1).pickup, false);
  assert.equal(products.find((p) => p._id === s.p2).pickup, true, '没设置过的跟着堂食');
  as('cust');
  const m = await ok('menu', { mode: 'pickup' });
  assert.deepEqual(m.products.map((p) => p.name).sort(), ['杏仁瓦片', '肉桂卷']);
  assert.equal(
    (await ok('menu', { mode: 'dinein' })).products.some((p) => p._id === mailOnly._id),
    false,
  );
  await fail(
    'createOrder',
    { type: 'pickup', items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }] },
    /不支持.*交付方式/,
  );
  // 店主可以暂停自取接单
  as('boss');
  await ok('saveSettings', { settings: { pickupOpen: false } });
  as('cust');
  await fail(
    'createOrder',
    { type: 'pickup', items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] },
    /自取暂停接单/,
  );
});

test('一键补货：填了每日数量的规格恢复库存，没填的不动', async () => {
  const s = await setupShop();
  as('boss');
  assert.deepEqual(await ok('restock'), { products: 0, skus: 0 }, '谁都没填每日数量时什么也不改');
  await ok('saveProduct', {
    product: {
      _id: s.p1,
      skus: [
        { id: s.sku(s.p1, 0), name: '单个', price: 1200, stock: 5, dailyStock: 8 },
        { id: s.sku(s.p1, 1), name: '四个装', price: 4200, stock: null, dailyStock: '' },
      ],
    },
  });
  as('cust');
  const o = await ok('createOrder', {
    type: 'dinein',
    tableId: s.table,
    items: [
      { productId: s.p1, skuId: s.sku(s.p1, 0), qty: 4 },
      { productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 },
    ],
  });
  await ok('payOrder', { id: o._id });
  const menu = await ok('menu', { mode: 'dinein' });
  assert.equal(menu.products.find((p) => p._id === s.p1).skus[0].stock, 1);
  assert.equal('dailyStock' in menu.products.find((p) => p._id === s.p1).skus[0], false, '每日数量不给顾客看');
  await fail('restock', {}, /没有管理权限/);

  as('boss');
  assert.deepEqual(await ok('restock'), { products: 1, skus: 1 });
  const { products } = await ok('products');
  const p1 = products.find((p) => p._id === s.p1),
    p2 = products.find((p) => p._id === s.p2);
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
    if (params.type === 'mail') {
      const post = await postalGroup(s);
      params = { ...params, type: 'group', groupId: post._id };
    }
    as('cust');
    const o = await ok('createOrder', params);
    await ok('payOrder', { id: o._id });
    as('boss');
    return o;
  };
  const addr = {
    userName: '小明',
    telNumber: '13800000000',
    provinceName: '浙江省',
    cityName: '杭州市',
    countyName: '西湖区',
    detailInfo: '文三路 1 号',
  };

  // 没配置模板：不让小程序弹授权，也不发
  as('cust');
  assert.deepEqual((await ok('login')).tmplIds, {});
  const o0 = await order({
    type: 'dinein',
    tableId: s.table,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }],
  });
  assert.equal((await ok('serveOrder', { id: o0._id })).notified, false);
  assert.equal(msgs().length, 0);

  const orig = shop.NOTIFY;
  shop.NOTIFY = {
    ready: {
      id: 'TPL_READY',
      fields: { character_string1: 'pickupNo', thing2: 'items', thing3: 'tip', phrase4: 'type' },
    },
    shipped: {
      id: 'TPL_SHIP',
      fields: {
        thing1: 'items',
        thing2: 'expressCompany',
        character_string3: 'expressNo',
        name4: 'receiver',
        thing5: 'address',
      },
    },
  };
  try {
    as('cust');
    assert.deepEqual((await ok('login')).tmplIds, { ready: 'TPL_READY', shipped: 'TPL_SHIP' });
    as('boss');
    const long = await ok('saveProduct', {
      product: {
        name: '超级无敌海盐黄油双层起司肉桂坚果全麦大列巴加大号',
        dinein: true,
        skus: [{ name: '默认', price: 100 }],
      },
    });
    const longSku = (await ok('products')).products.find((p) => p._id === long._id).skus[0].id;

    // 堂食出餐
    const o1 = await order({
      type: 'dinein',
      tableId: s.table,
      items: [{ productId: long._id, skuId: longSku, qty: 3 }],
    });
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
    const o3 = await order({
      type: 'mail',
      address: addr,
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 1 }],
    });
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
    const o4 = await order({
      type: 'dinein',
      tableId: s.table,
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }],
    });
    assert.equal((await ok('serveOrder', { id: o4._id })).notified, false);
    assert.equal((await ok('adminOrder', { id: o4._id })).status, 'completed');
  } finally {
    shop.NOTIFY = orig;
  }
});

test('店主和店员：只有店主能移除别人、看和换邀请码、交出店主', async () => {
  await setupShop(); // boss 是第一个店员，所以是店主
  const join = async (who, nickname) => {
    as(who);
    await ok('login');
    await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE, nickname });
  };
  await join('amy', '花花');
  await join('bob', '小宝');

  as('boss');
  const list = await ok('staff');
  assert.deepEqual(
    list.map((u) => [u.nickname, u.owner, u.me]),
    [
      ['十一', true, true],
      ['花花', false, false],
      ['小宝', false, false],
    ],
  );

  // 普通店员：不能动别人，不能看和换邀请码，不能抢店主
  as('amy');
  await fail('removeStaff', { id: 'boss' }, /店主不能被移除/);
  await fail('removeStaff', { id: 'bob' }, /只有店主可以移除别的店员/);
  await fail('inviteInfo', {}, /只有店主/);
  await fail('setInviteCode', { code: 'HACKED123' }, /只有店主/);
  await fail('transferOwner', { id: 'amy' }, /只有店主/);
  as('cust');
  await fail('inviteInfo', {}, /没有管理权限/);

  // 店主：看邀请码、换邀请码（旧的立刻失效）
  as('boss');
  assert.equal((await ok('inviteInfo')).code, shop.ADMIN_INVITE_CODE);
  await fail('setInviteCode', { code: '12345' }, /8 到 32 位/);
  await fail('setInviteCode', { code: 'has space 1' }, /不能有空格/);
  // P2-2：弱码一律拒绝（纯数字、纯字母、连续、重复字符）
  for (const weak of ['12345678', 'abcdefgh', 'abcd1234x', 'aaa9bcxq7', 'ab12ab12ab'])
    await fail('setInviteCode', { code: weak }, /字母和数字|连续|相同|不同的字符/);
  const rnd = (await ok('setInviteCode', { random: true })).code;
  assert.match(rnd, /^[A-HJKMNP-Z2-9]{10}$/, '随机码 10 位，不含容易看混的字符');
  const info = await ok('inviteInfo');
  assert.equal(info.code, rnd);
  assert.equal(info.active, true);
  assert.ok(info.expiresAt > Date.now() + 23 * 3600e3);
  assert.equal((await ok('setInviteCode', { code: ' BREAD2026 ' })).code, 'BREAD2026');
  assert.equal((await ok('inviteInfo')).code, 'BREAD2026');
  assert.equal((await ok('dashboard')).weakInviteCode, false);
  assert.equal('inviteCode' in (await ok('settings')), false, '邀请码不会出现在顾客能读到的店铺设置里');
  as('carl');
  await fail('joinAdmin', { code: shop.ADMIN_INVITE_CODE }, /邀请码不对/);
  await ok('joinAdmin', { code: 'BREAD2026', nickname: '卡尔' });
  // 一次性：用过就作废，第二个人拿同一个码进不来；店主能看到谁用掉了
  as('dan');
  await fail('joinAdmin', { code: 'BREAD2026' }, /邀请码不对或已失效/);
  as('boss');
  const used = await ok('inviteInfo');
  assert.equal(used.active, false);
  assert.equal(used.usedBy, '卡尔');

  // 店主移除别人；被移除的人不再是店员
  as('boss');
  await fail('removeStaff', { id: 'nobody' }, /已经不是店员/);
  await ok('removeStaff', { id: 'bob' });
  as('bob');
  assert.equal((await ok('login')).isAdmin, false);
  // 普通店员可以自己退出
  as('carl');
  await ok('removeStaff', { id: 'carl' });
  assert.equal((await ok('login')).isAdmin, false);

  // 店主不能直接移除自己，要先把店主交出去
  as('boss');
  await fail('removeStaff', { id: 'boss' }, /先把店主交给别的店员/);
  await fail('transferOwner', { id: 'boss' }, /其他店员/);
  await fail('transferOwner', { id: 'bob' }, /其他店员/);
  await ok('transferOwner', { id: 'amy' });
  assert.deepEqual(
    (await ok('staff')).map((u) => [u.nickname, u.owner]),
    [
      ['花花', true],
      ['十一', false],
    ],
  );
  await fail('inviteInfo', {}, /只有店主/);
  as('amy');
  assert.equal((await ok('inviteInfo')).code, 'BREAD2026');
  await ok('setInviteCode', { code: 'Rye7Loaf9' });
  await ok('removeStaff', { id: 'boss' });
  await fail('removeStaff', { id: 'amy' }, /至少要保留一个管理员/);

  // 已经是店员的人再输一次邀请码：不会变成店主，也不会丢掉店主身份
  await ok('joinAdmin', { code: 'Rye7Loaf9', nickname: '花花老板' });
  assert.equal(mock.__store().settings.secret.inviteUsedAt, 0, '已是店员再输一次不消耗一次性邀请码');
  assert.deepEqual(
    (await ok('staff')).map((u) => [u.nickname, u.owner]),
    [['花花老板', true]],
  );
});

test('老数据没有店主标记时：最早加入的店员算店主', async () => {
  await setupShop();
  as('amy');
  await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE, nickname: '花花' });
  const users = mock.__store().users;
  // 模拟这次更新之前的数据：谁都没有店主标记
  delete users.boss.owner;
  delete users.amy.owner;
  users.boss.createdAt = 1000;
  users.amy.createdAt = 2000;
  as('amy');
  await fail('removeStaff', { id: 'boss' }, /店主不能被移除/);
  assert.equal(users.boss.owner, true, '顺手补上标记');
  assert.deepEqual(
    (await ok('staff')).map((u) => [u.nickname, u.owner]),
    [
      ['十一', true],
      ['花花', false],
    ],
  );
});

test('退款返库存：退对应数量，制作后验收返库，团购只返原团库存', async () => {
  const s = await setupShop();
  const stock = async () => (await ok('products')).products.find((p) => p._id === s.p1).skus.map((k) => k.stock);
  const buy = async (params) => {
    as('cust');
    const o = await ok('createOrder', params);
    await ok('payOrder', { id: o._id });
    as('boss');
    return o;
  };
  const dine = (qty, i = 0) => ({
    type: 'dinein',
    tableId: s.table,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, i), qty }],
  });
  const a = await buy(dine(2));
  assert.deepEqual(await stock(), [3, null]);
  const ra = await ok('refundOrder', { id: a._id });
  assert.equal(ra.status, 'success');
  assert.equal(ra.stockReturned, true);
  assert.deepEqual(await stock(), [5, null]);
  assert.equal((await ok('adminOrder', { id: a._id })).items[0].refundedQty, 2);
  const b = await buy(dine(1));
  await ok('startPreparation', { id: b._id });
  const rb = await ok('refundOrder', { id: b._id });
  assert.equal(!!rb.stockReturned, false);
  assert.deepEqual(await stock(), [4, null]);
  await ok('returnRefundStock', { id: rb._id });
  assert.deepEqual(await stock(), [5, null]);
  await ok('returnRefundStock', { id: rb._id });
  assert.deepEqual(await stock(), [5, null], '重复验收不重复返库');
  const c = await buy(dine(2));
  await ok('refundOrder', { id: c._id, items: [{ lineId: c.items[0].lineId, qty: 1 }] });
  assert.deepEqual(await stock(), [4, null]);
  await ok('refundOrder', { id: c._id, items: [{ lineId: c.items[0].lineId, qty: 1 }] });
  assert.deepEqual(await stock(), [5, null]);
  const d = await buy(dine(1, 1));
  await ok('refundOrder', { id: d._id });
  assert.deepEqual(await stock(), [5, null]);
  const e = await buy(dine(1));
  mock.__store().orders[e._id].paidAfterCancel = true;
  mock.__store().products[s.p1].skus[0].stock++;
  const re = await ok('refundOrder', { id: e._id });
  assert.equal(!!re.stockReturned, false);
  assert.deepEqual(await stock(), [5, null], '超时已返库不重复返');
  const g = await postalGroup(s);
  const go = await buy({
    type: 'group',
    groupId: g._id,
    address: validAddress,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }],
  });
  assert.equal((await ok('group', { id: g._id })).items[0].sold, 2);
  await ok('refundOrder', { id: go._id });
  assert.equal((await ok('group', { id: g._id })).items[0].sold, 0);
  assert.deepEqual(await stock(), [5, null], '团购退款不动普通库存');
});

test('每天自动补货：到点补一次，一天只补一次；新设的时间今天已过就从明天开始', async () => {
  await withClock('2026-11-13 06:00', async (clock) => {
    const s = await setupShop();
    const stock = async () => (await ok('products')).products.find((p) => p._id === s.p1).skus[0].stock;
    const sell = async (qty) => {
      as('cust');
      const o = await ok('createOrder', {
        type: 'dinein',
        tableId: s.table,
        items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty }],
      });
      await ok('payOrder', { id: o._id });
      as('boss');
    };
    as('boss');
    await ok('saveProduct', {
      product: {
        _id: s.p1,
        skus: [
          { id: s.sku(s.p1, 0), name: '单个', price: 1200, stock: 5, dailyStock: 8 },
          { id: s.sku(s.p1, 1), name: '四个装', price: 4200, stock: null },
        ],
      },
    });

    // 没设时间：不自动补
    assert.equal((await timer()).restocked, null);
    // 乱填的时间当作没设
    assert.equal((await ok('saveSettings', { settings: { autoRestockTime: '早上' } })).autoRestockTime, '');

    assert.equal((await ok('saveSettings', { settings: { autoRestockTime: '07:00' } })).autoRestockTime, '07:00');
    assert.equal((await ok('products')).autoRestockTime, '07:00');
    await sell(2);
    clock.set('2026-11-13 06:58');
    assert.equal((await timer()).restocked, null, '还没到点');
    assert.equal(await stock(), 3);
    clock.set('2026-11-13 07:00');
    assert.deepEqual((await timer()).restocked, { products: 1, skus: 1 });
    assert.equal(await stock(), 8);
    await sell(3);
    clock.set('2026-11-13 07:02');
    assert.equal((await timer()).restocked, null, '今天补过了，不会把刚卖掉的又加回来');
    clock.set('2026-11-13 23:58');
    assert.equal((await timer()).restocked, null);
    assert.equal(await stock(), 5);
    clock.set('2026-11-14 06:59');
    assert.equal((await timer()).restocked, null);
    clock.set('2026-11-14 07:01');
    assert.deepEqual((await timer()).restocked, { products: 1, skus: 1 }, '第二天到点再补');
    assert.equal(await stock(), 8);

    // 上午 9 点把时间改成 08:00：今天已经过了，不会一保存就补，明天 8 点才开始
    clock.set('2026-11-15 07:00');
    await timer(); // 当天 07:00 已经补过一次
    await sell(4);
    clock.set('2026-11-15 09:00');
    await ok('saveSettings', { settings: { autoRestockTime: '08:00' } });
    clock.add(2);
    assert.equal((await timer()).restocked, null);
    assert.equal(await stock(), 4);
    clock.set('2026-11-16 08:00');
    assert.deepEqual((await timer()).restocked, { products: 1, skus: 1 });
    // 只改别的设置，不影响今天已经补过这件事
    await ok('saveSettings', { settings: { notice: '今天有肉桂卷' } });
    clock.add(2);
    assert.equal((await timer()).restocked, null);

    // 关掉
    await ok('saveSettings', { settings: { autoRestockTime: '' } });
    clock.set('2026-11-17 12:00');
    assert.equal((await timer()).restocked, null);

    // 定时任务在跑 → 首页不提醒；半小时没动静 → 提醒
    assert.equal((await ok('dashboard')).timerOk, true);
    clock.add(31);
    assert.equal((await ok('dashboard')).timerOk, false);
  });
});

test('没有定时触发器时，店员打开管理页也会取消超时订单、自动补货', async () => {
  await withClock('2026-11-13 06:00', async (clock) => {
    const s = await setupShop();
    as('boss');
    await ok('saveProduct', {
      product: {
        _id: s.p1,
        skus: [
          { id: s.sku(s.p1, 0), name: '单个', price: 1200, stock: 5, dailyStock: 8 },
          { id: s.sku(s.p1, 1), name: '四个装', price: 4200, stock: null },
        ],
      },
    });
    await ok('saveSettings', { settings: { autoRestockTime: '07:00' } });

    // 顾客下单不付款，占着 2 份库存
    as('cust');
    const o = await ok('createOrder', {
      type: 'dinein',
      tableId: s.table,
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 2 }],
    });
    const menuStock = async () =>
      (await ok('menu', { mode: 'dinein' })).products.find((p) => p._id === s.p1).skus[0].stock;
    const adminStock = async () => (await ok('products')).products.find((p) => p._id === s.p1).skus[0].stock;

    // 过了 15 分钟：顾客自己刷菜单不会顺带取消（只有店员的管理操作会）
    clock.set('2026-11-13 08:20');
    assert.equal(await menuStock(), 3);
    assert.equal((await ok('order', { id: o._id })).status, 'unpaid');

    // 老板打开店铺管理：超时的单被取消（库存归还），再按每日数量补货
    as('boss');
    await ok('dashboard');
    assert.equal((await ok('adminOrder', { id: o._id })).status, 'cancelled');
    assert.equal(await adminStock(), 8);

    // 2 分钟内再打开一次：不会重复做
    clock.add(60);
    await ok('dashboard');
    assert.equal(await adminStock(), 8);

    // 定时触发器在跑（10 分钟内有心跳）时，管理操作就不再顺带做
    clock.add(5 * 60e3);
    await timer();
    // 编辑商品不再覆盖库存（O1），改库存走单独的 adjustProductStock
    await ok('adjustProductStock', { id: s.p1, skuId: s.sku(s.p1, 0), stock: 2, expectedStock: await adminStock() });
    clock.add(60);
    await ok('dashboard');
    assert.equal(await adminStock(), 2, '有触发器时交给触发器，管理页不重复补货');
  });
});

test('营业数据：最近 N 天每天的收入和单数、卖得最好的面包', async () => {
  try {
    await withClock('2026-11-11 23:50', async (clock) => {
      const s = await setupShop();
      shop.MOCK_PAY = false;
      shop.MCH_ID = '1900000109';
      const buy = async (items) => {
        as('cust');
        const o = await ok('createOrder', { type: 'dinein', tableId: s.table, items });
        await ok('payOrder', { id: o._id });
        mock.__state.paidOrders.add(o.orderNo);
        await ok('confirmPay', { id: o._id });
        as('boss');
        return o;
      };
      const roll = (qty) => ({ productId: s.p1, skuId: s.sku(s.p1, 1), qty }); // 海盐卷 四个装 42 元，不限量
      const cinnamon = (qty) => ({ productId: s.p2, skuId: s.sku(s.p2, 0), qty }); // 肉桂卷 18 元

      await buy([roll(1)]); // 11-11 23:50  42
      clock.set('2026-11-12 00:05');
      await buy([roll(2), cinnamon(1)]); // 11-12        102
      const part = await buy([roll(2)]); // 11-12        84，退一份42
      await ok('refundOrder', { id: part._id, items: [{ lineId: part.items[0].lineId, qty: 1 }] });
      clock.set('2026-11-13 10:00');
      const gone = await buy([cinnamon(1)]); // 11-13        18，整单退
      await ok('refundOrder', { id: gone._id });
      await buy([roll(1)]); // 11-13        42
      as('cust');
      await ok('createOrder', { type: 'dinein', tableId: s.table, items: [roll(5)] }); // 没付款，不算

      as('boss');
      const r = await ok('stats', { days: 7 });
      assert.equal(r.days.length, 7);
      assert.deepEqual(
        r.days.map((d) => d.date),
        ['11-07', '11-08', '11-09', '11-10', '11-11', '11-12', '11-13'],
      );
      assert.deepEqual(r.days.slice(4), [
        { date: '11-11', income: 4200, count: 1 },
        { date: '11-12', income: 10200 + 8400 - 4200, count: 2 },
        { date: '11-13', income: 4200, count: 2 },
      ]);
      assert.equal(r.income, 4200 + 14400 + 4200);
      assert.equal(r.count, 5);
      assert.deepEqual(
        r.top,
        [
          { name: '海盐卷', qty: 5, amount: 21000 },
          { name: '肉桂卷', qty: 1, amount: 1800 },
        ],
        '整单退掉的不算卖出去',
      );
      assert.deepEqual(
        r.specifications.map(({ name, qty, amount }) => ({ name, qty, amount })),
        [
          { name: '海盐卷 · 四个装', qty: 5, amount: 21000 },
          { name: '肉桂卷 · 默认', qty: 1, amount: 1800 },
        ],
        '规格净数量扣除成功部分退款',
      );
      // 今天的数和首页「今天」对得上
      const dash = await ok('dashboard');
      assert.deepEqual([dash.todayIncome, dash.todayCount], [r.days[6].income, r.days[6].count]);

      assert.equal((await ok('stats', { days: 30 })).days.length, 30);
      assert.equal((await ok('stats', { days: 999 })).days.length, 31);
      assert.equal((await ok('stats', {})).days.length, 7);
      as('cust');
      await fail('stats', { days: 7 }, /没有管理权限/);
    });
  } finally {
    shop.MOCK_PAY = true;
    shop.MCH_ID = '';
  }
});

test('自取时间：不能选已经过去的时间（刚过几分钟的不算）', async () => {
  await withClock('2026-11-13 15:00', async () => {
    const s = await setupShop();
    shop.UNPAID_ORDER_LIMIT = 0;
    shop.MAX_QTY_PER_SKU = 0; // 批量造数据，不测下单上限（P1-1 另有用例）
    as('cust');
    const at = (pickupTime) => ({
      type: 'pickup',
      pickupTime,
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }],
    });
    await fail('createOrder', at('10:00'), /已经过了/);
    await fail('createOrder', at('14:49'), /已经过了/);
    assert.equal((await ok('createOrder', at('14:55'))).pickupTime, '14:55', '选好时间到付款之间过了几分钟，不拦');
    assert.equal((await ok('createOrder', at('15:00'))).pickupTime, '15:00');
    assert.equal((await ok('createOrder', at('18:30'))).pickupTime, '18:30');
    assert.equal((await ok('createOrder', at(''))).pickupTime, '', '不选时间 = 尽快');
    // 被拦住的单不会扣库存
    as('boss');
    await ok('saveProduct', {
      product: { _id: s.p2, skus: [{ id: s.sku(s.p2, 0), name: '默认', price: 1800, stock: 2 }] },
    });
    as('cust');
    await fail(
      'createOrder',
      { type: 'pickup', pickupTime: '09:00', items: [{ productId: s.p2, skuId: s.sku(s.p2, 0), qty: 1 }] },
      /已经过了/,
    );
    assert.equal((await ok('menu', { mode: 'pickup' })).products.find((p) => p._id === s.p2).skus[0].stock, 2);
  });
});

test('满减：每单独立、只取最高一档、不含运费、接龙也参加', async () => {
  const s = await setupShop();
  shop.UNPAID_ORDER_LIMIT = 0;
  shop.MAX_QTY_PER_SKU = 0; // 批量造数据，不测下单上限（P1-1 另有用例）
  as('boss');
  await ok('saveSettings', {
    settings: {
      shippingFee: 1500,
      freeShippingOver: 0,
      fullReduceTiers: [
        { over: 5000, off: 500 },
        { over: 10000, off: 1200 },
      ],
    },
  });
  const post = await postalGroup(s);
  as('cust');
  const addr = { ...validAddress, userName: '小明' };

  const a = await ok('createOrder', {
    type: 'group',
    groupId: post._id,
    address: addr,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 5 }],
  });
  assert.equal(a.goodsAmount, 6000);
  assert.equal(a.discountAmount, 500, '满 50 减 5');
  assert.equal(a.discountLabel, '满 50 减 5');
  assert.equal(a.shippingFee, 1500, '运费不参与满减');
  assert.equal(a.total, 6000 - 500 + 1500);
  assert.equal(a.items[0].lineId, `${s.p1}:${s.sku(s.p1, 0)}`);
  assert.equal(a.items[0].categoryName, '欧包');
  assert.equal(
    a.items.reduce((n, i) => n + i.discountAmount, 0),
    a.discountAmount,
    '行分摊合计等于整单优惠',
  );
  assert.equal(a.items[0].netAmount, a.items[0].goodsAmount - a.items[0].discountAmount);

  const b = await ok('createOrder', {
    type: 'group',
    groupId: post._id,
    address: addr,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 3 }],
  });
  assert.equal(b.goodsAmount, 12600);
  assert.equal(b.discountAmount, 1200, '只取最高一档，不叠加');
  assert.equal(b.total, 12600 - 1200 + 1500);

  // 两张单各 42 元：不凑单、不累计
  const c = await ok('createOrder', {
    type: 'group',
    groupId: post._id,
    address: addr,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }],
  });
  const d = await ok('createOrder', {
    type: 'group',
    groupId: post._id,
    address: addr,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }],
  });
  assert.equal(c.discountAmount, 0);
  assert.equal(d.discountAmount, 0);

  // 接龙也参加，按团购价合计判断
  as('boss');
  const t = Date.now();
  const g = await ok('saveGroup', {
    group: {
      title: '满减团',
      startAt: t - 1000,
      endAt: t + 3600e3,
      freeShipping: true,
      items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), price: 3800 }],
    },
  });
  as('cust');
  const go = await ok('createOrder', {
    type: 'group',
    groupId: g._id,
    address: addr,
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 2 }],
  });
  assert.equal(go.goodsAmount, 7600);
  assert.equal(go.discountAmount, 500);
  assert.equal(go.total, 7100);
});

test('外卖：按距离收配送费，超出范围不可邮寄，满减与运费分开', async () => {
  const s = await setupShop();
  as('boss');
  await ok('saveSettings', {
    settings: {
      latitude: 31.2304,
      longitude: 121.4737,
      deliveryTiers: [
        { maxM: 3000, fee: 500 },
        { maxM: 5000, fee: 800 },
      ],
      deliveryMaxM: 5000,
      deliveryFreeOver: 0,
      shippingFee: 1200,
      fullReduceTiers: [{ over: 5000, off: 500 }],
    },
  });
  as('cust');
  const at = (d) => ({ name: '顾客', phone: '13800000000', detail: '测试路 1 号', lat: 31.2304 + d, lng: 121.4737 });

  const near = await ok('createOrder', {
    type: 'delivery',
    address: at(0.018),
    items: [{ productId: s.p1, skuId: s.sku(s.p1, 0), qty: 5 }],
  });
  assert.ok(near.delivery.distanceM >= 1900 && near.delivery.distanceM <= 2100, '约 2 公里');
  assert.equal(near.shippingFee, 500);
  assert.equal(near.discountAmount, 500);
  assert.equal(near.total, 6000 - 500 + 500);

  const q = await ok('deliveryQuote', { goods: 6000, lat: 31.2304 + 0.018, lng: 121.4737 });
  assert.equal(q.mode, 'local');
  assert.equal(q.fee, 500);
  const qf = await ok('deliveryQuote', { goods: 6000, lat: 31.2304 + 0.08, lng: 121.4737 });
  assert.equal(qf.mode, 'unavailable', '普通点单超出范围不可邮寄');
  assert.equal(qf.available, false);
  assert.equal(qf.fee, 0);

  await fail(
    'createOrder',
    { type: 'delivery', address: at(0.08), items: [{ productId: s.p1, skuId: s.sku(s.p1, 1), qty: 1 }] },
    /超出.*范围/,
  );
});
