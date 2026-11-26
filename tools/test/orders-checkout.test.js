// 结算报价凭证 quoteToken、我的订单分页、自动确认收货：内存数据库，不产生真实支付。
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
const orders = require('../../cloudfunctions/api/lib/orders');
const finance = require('../../cloudfunctions/api/lib/finance');
const api = require('../../cloudfunctions/api/index');
const real = { now: Date.now, MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY };
let clock;
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const read = async (coll, id) => (await C(coll).doc(id).get()).data;
const params = (extra = {}) => ({
  source: 'menu',
  mode: 'takeout',
  fulfillment: 'pickup',
  items: [{ productId: 'p', skuId: 's', qty: 2 }],
  ...extra,
});
async function call(action, data, openid = 'alice') {
  mock.__state.openid = openid;
  return api.main({ action, ...data }, {});
}

test.beforeEach(async () => {
  mock.__reset();
  clock = 1800000000000;
  Date.now = () => clock;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('counters', 'timer', { at: clock });
  await put('products', 'p', {
    name: '海盐卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', { fullReduceTiers: [] });
});
test.afterEach(() => {
  Date.now = real.now;
  shop.MCH_ID = real.MCH_ID;
  shop.MOCK_PAY = real.MOCK_PAY;
});

test('M5/O9 报价返回 quoteToken，带凭证下单金额一致才建单', async () => {
  const q = await orders.checkoutQuote('alice', params());
  assert.match(q.quoteToken, /^[A-Za-z0-9+/=]+\.[0-9a-f]{64}$/);
  assert.equal(Number(Buffer.from(q.quoteToken.split('.')[0], 'base64').toString()), clock);
  assert.equal(q.quoteExpireAt, clock + 10 * 60e3);
  const o = await orders.createOrder('alice', { ...params(), quoteToken: q.quoteToken, requestId: 'r1' });
  assert.equal(o.total, 2400);
  assert.equal(o.status, 'unpaid');
  // 超时重试同一请求返回原单，即便凭证已过期
  clock += 11 * 60e3;
  assert.equal(
    (await orders.createOrder('alice', { ...params(), quoteToken: q.quoteToken, requestId: 'r1' }))._id,
    o._id,
  );
});

test('M5/O9 报价后改价：返回 QUOTE_CHANGED 及新报价，不建单不扣库存不付款', async () => {
  const q = await orders.checkoutQuote('alice', params());
  const p = await read('products', 'p');
  p.skus[0].price = 1800;
  delete p._id;
  await put('products', 'p', p);
  const r = await call('createOrder', { ...params(), quoteToken: q.quoteToken, requestId: 'r2' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'QUOTE_CHANGED');
  assert.match(r.msg, /价格或商品有变化/);
  assert.equal(r.data.reason, 'changed');
  assert.equal(r.data.quote.total, 3600);
  assert.ok(r.data.quote.quoteToken);
  assert.equal(Object.keys(mock.__store().orders || {}).length, 0);
  assert.equal(Object.keys(mock.__store().payments || {}).length, 0);
  assert.equal((await read('products', 'p')).skus[0].stock, 30);
  const ok = await call('createOrder', { ...params(), quoteToken: r.data.quote.quoteToken, requestId: 'r2' });
  assert.equal(ok.ok, true);
  assert.equal(ok.data.total, 3600);
});

test('M5/O9 缺少、伪造、过期或换了商品的凭证都被拒绝', async () => {
  const missing = await call('createOrder', params());
  assert.equal(missing.code, 'QUOTE_CHANGED');
  assert.equal(missing.data.reason, 'missing');
  const q = await orders.checkoutQuote('alice', params());
  const forged = q.quoteToken.split('.')[0] + '.' + '0'.repeat(64);
  assert.equal((await call('createOrder', { ...params(), quoteToken: forged })).data.reason, 'changed');
  const otherQty = await call('createOrder', {
    ...params({ items: [{ productId: 'p', skuId: 's', qty: 3 }] }),
    quoteToken: q.quoteToken,
  });
  assert.equal(otherQty.data.reason, 'changed');
  assert.equal(otherQty.data.quote.total, 3600);
  clock += 10 * 60e3 + 1;
  const expired = await call('createOrder', { ...params(), quoteToken: q.quoteToken });
  assert.equal(expired.data.reason, 'expired');
  assert.match(expired.msg, /过期/);
  // 其它校验错误照旧优先返回
  const p = await read('products', 'p');
  p.onSale = false;
  delete p._id;
  await put('products', 'p', p);
  const off = await call('createOrder', { ...params(), quoteToken: q.quoteToken });
  assert.equal(off.code, 400);
  assert.match(off.msg, /下架/);
});

test('M5/O9 满减变化也视为报价变化', async () => {
  const q = await orders.checkoutQuote('alice', params());
  await put('settings', 'shop', { fullReduceTiers: [{ over: 2000, off: 300 }] });
  const r = await call('createOrder', { ...params(), quoteToken: q.quoteToken });
  assert.equal(r.code, 'QUOTE_CHANGED');
  assert.equal(r.data.quote.discountAmount, 300);
  assert.equal(r.data.quote.total, 2100);
});

test('报价不可用时不发凭证', async () => {
  await put('settings', 'shop', { pickupOpen: false });
  const q = await orders.checkoutQuote('alice', params());
  assert.equal(q.available, false);
  assert.equal(q.quoteToken, '');
  assert.equal(q.quoteExpireAt, 0);
});

async function placed(openid = 'alice', qty = 1) {
  const p = params({ items: [{ productId: 'p', skuId: 's', qty }] });
  return orders.createOrder(openid, { ...p, quoteToken: (await orders.checkoutQuote(openid, p)).quoteToken });
}
const patchOrder = async (id, patch) => C('orders').doc(id).update({ data: patch });

test('C22 我的订单把归档条件放进查询，翻页不会因归档单提前停止', async () => {
  shop.UNPAID_ORDER_LIMIT = 0;
  shop.MAX_QTY_PER_SKU = 0; // 批量造数据，不测下单上限（P1-1 另有用例）
  const ids = [];
  for (let i = 0; i < 25; i++) {
    clock += 1000;
    ids.push((await placed())._id);
  }
  for (const id of ids.slice(15, 25)) await patchOrder(id, { archived: true });
  const first = await orders.myOrders('alice', { page: 0 });
  assert.equal(first.length, 15, '25 单归档 10 单，第一页拿到全部 15 单');
  assert.ok(first.every((o) => !o.archived && !o.openid));
  assert.equal((await orders.myOrders('alice', { page: 1 })).length, 0);
});

test('O7 自动确认收货在事务内重读：已退款、资金锁、改单中的单不被覆盖', async () => {
  shop.UNPAID_ORDER_LIMIT = 0;
  shop.MAX_QTY_PER_SKU = 0; // 批量造数据，不测下单上限（P1-1 另有用例）
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await placed())._id);
  const shippedAt = clock - 11 * 24 * 3600e3;
  for (const id of ids) await patchOrder(id, { status: 'shipped', shippedAt, paidAmount: 1200 });
  await patchOrder(ids[1], { status: 'refunded' });
  await patchOrder(ids[2], { financialLock: true });
  await patchOrder(ids[3], { pendingChangeId: 'c1' });
  await patchOrder(ids[4], { shippedAt: clock - 24 * 3600e3 });
  const r = await orders.expireJob();
  assert.equal(r.autoCompleted, 1);
  const status = async (id) => (await read('orders', id)).status;
  assert.equal(await status(ids[0]), 'completed');
  assert.equal((await read('orders', ids[0])).autoCompleted, true);
  assert.equal(await status(ids[1]), 'refunded');
  assert.equal(await status(ids[2]), 'shipped');
  assert.equal(await status(ids[3]), 'shipped');
  assert.equal(await status(ids[4]), 'shipped');
});

test('O12 资金锁期间顾客不能确认收货', async () => {
  const o = await placed();
  await patchOrder(o._id, { status: 'shipped', shippedAt: clock, financialLock: true });
  await assert.rejects(orders.confirmReceive('alice', { id: o._id }), /不支持确认收货/);
  await patchOrder(o._id, { financialLock: false });
  assert.deepEqual(await orders.confirmReceive('alice', { id: o._id }), { ok: true });
});

test('超时取消按到期先后处理，查单失败的单退避 5 分钟，不堵住后来的超时单', async () => {
  const cp = mock.cloudPay;
  const realQuery = cp.queryOrder;
  try {
    await put('products', 'p', {
      name: '海盐卷',
      onSale: true,
      dinein: true,
      pickup: true,
      skus: [{ id: 's', name: '单个', price: 1200, stock: 100 }],
    });
    shop.MCH_ID = '1900000000';
    shop.MOCK_PAY = false;
    const zombies = [];
    for (let i = 0; i < 30; i++) {
      clock += 10;
      const o = await placed('z' + i);
      await finance.payOrder('z' + i, { id: o._id });
      zombies.push(o._id);
    }
    clock += 10;
    const normal = (await placed('v'))._id;
    cp.queryOrder = async (p) =>
      zombies.includes(p.outTradeNo)
        ? { returnCode: 'SUCCESS', result_code: 'FAIL', err_code: 'SYSTEMERROR' }
        : realQuery.call(cp, p);
    clock += 60 * 60e3;
    // 评审4 P3-8：同一轮预算内取下一页。先处理最早到期的 30 笔（都查单失败、退避），同一轮接着取到后来的正常单并取消。
    const first = await orders.expireJob();
    assert.equal(first.cancelled, 1, '30 笔查单失败退避后，同一轮继续处理后面的正常单');
    assert.ok((await read('orders', zombies[0])).expireCheckAt > clock);
    assert.equal((await read('orders', normal)).status, 'cancelled');
    const second = await orders.expireJob();
    assert.equal(second.cancelled, 0, '退避中的单本轮不再查');
    clock += 5 * 60e3 + 1;
    cp.queryOrder = realQuery;
    assert.equal((await orders.expireJob()).cancelled, 30);
  } finally {
    cp.queryOrder = realQuery;
  }
});

test('C11 订单返回 shipmentStatus：按后端 logisticsStatus 换算给前端状态文字使用', async () => {
  const o = await placed();
  const shown = async (patch) => {
    await patchOrder(o._id, patch);
    return (await orders.orderDetail('alice', { id: o._id })).shipmentStatus;
  };
  assert.equal(await shown({}), '');
  assert.equal(await shown({ status: 'paid', shipmentId: 'S1', logisticsStatus: 'queued' }), '');
  assert.equal(await shown({ logisticsStatus: 'waybill_created' }), 'created');
  assert.equal(await shown({ logisticsStatus: 'awaiting_pickup' }), 'waiting_pickup');
  assert.equal(await shown({ logisticsStatus: 'courier_waiting' }), 'waiting_pickup');
  assert.equal(await shown({ logisticsStatus: 'in_transit' }), 'delivering');
  assert.equal(await shown({ shipmentId: '', logisticsStatus: 'cancelled' }), '');
});
