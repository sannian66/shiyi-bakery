// 资金修复回归：统一下单失败、ORDERNOTEXIST/ORDERCLOSED、临期付款、模拟环境隔离。内存SDK，不产生真实支付。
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
const pay = require('../../cloudfunctions/api/lib/pay');
const orders = require('../../cloudfunctions/api/lib/orders');
// 顾客流程：先取结算报价拿 quoteToken 再下单（O9/M5）
const place = async (openid, p) =>
  orders.createOrder(openid, { ...p, quoteToken: (await orders.checkoutQuote(openid, p)).quoteToken });
const finance = require('../../cloudfunctions/api/lib/finance');
const changes = require('../../cloudfunctions/api/lib/changes');
const rawCreateChange = changes.createOrderChange; // O14：改单必须带预览报价凭证，测试按前端流程先预览再提交
const previewToken = async (op, p) => (await changes.previewOrderChange(op, p).catch(() => ({}))).quoteToken || '';
changes.createOrderChange = async (op, p = {}) =>
  rawCreateChange(op, p.quoteToken !== undefined ? p : { ...p, quoteToken: await previewToken(op, p) });
const api = require('../../cloudfunctions/api');

const NOTEXIST = {
  returnCode: 'SUCCESS',
  result_code: 'FAIL',
  err_code: 'ORDERNOTEXIST',
  err_code_des: '此交易订单号不存在',
};
const CLOSED = { returnCode: 'SUCCESS', result_code: 'FAIL', err_code: 'ORDERCLOSED' };
const SYSTEMERROR = { returnCode: 'SUCCESS', result_code: 'FAIL', err_code: 'SYSTEMERROR' };
const TOO_SHORT = { returnCode: 'FAIL', returnMsg: 'time_expire时间过短，刷卡至少1分钟，其他5分钟' };
const store = () => mock.__store();
async function put(coll, id, data) {
  await C(coll).doc(id).set({ data });
}
const live = () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
};
const stock = () => store().products.p.skus[0].stock;
async function setup() {
  mock.__reset();
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', { rechargeOpen: true, topupTiers: [10000] });
}
const create = (qty = 1) =>
  place('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
  });
/** 拨动 Date.now 的假时钟 */
function clock() {
  const real = Date.now;
  let t = real();
  Date.now = () => t;
  return {
    add: (ms) => {
      t += ms;
    },
    restore: () => {
      Date.now = real;
    },
  };
}
test.beforeEach(setup);
test.afterEach(() => {
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
});

test('pay.query/close：ORDERNOTEXIST 按未付款，ORDERCLOSED 视为已关闭，ORDERPAID 不可取消，其他失败仍抛错', async () => {
  live();
  mock.__state.payHooks.queryOrder = () => NOTEXIST;
  assert.deepEqual([(await pay.query('X')).paid, (await pay.query('X')).state], [false, 'NOTEXIST']);
  mock.__state.payHooks.queryOrder = () => SYSTEMERROR;
  await assert.rejects(pay.query('X'), /查单尚未成功/);
  mock.__state.payHooks.queryOrder = () => ({ returnCode: 'FAIL', err_code: 'ORDERNOTEXIST' });
  await assert.rejects(pay.query('X'), /查单尚未成功/, '通信失败不能当成订单不存在');
  for (const r of [CLOSED, NOTEXIST]) {
    mock.__state.payHooks.closeOrder = () => r;
    assert.equal((await pay.close('X')).closed, true);
  }
  mock.__state.payHooks.closeOrder = () => ({ returnCode: 'SUCCESS', result_code: 'FAIL', errCode: 'ORDERPAID' });
  assert.deepEqual(await pay.close('X'), { closed: false, paid: true, state: 'ORDERPAID' });
  mock.__state.payHooks.closeOrder = () => SYSTEMERROR;
  await assert.rejects(pay.close('X'), /关闭失败/);
});

test('M1：统一下单失败不写 initiatedAt，ORDERNOTEXIST 时顾客可取消并返还库存', async () => {
  live();
  const o = await create(10);
  assert.equal(stock(), 20);
  mock.__state.payHooks.unifiedOrder = () => TOO_SHORT;
  await assert.rejects(finance.payOrder('alice', { id: o._id }), /发起支付失败/);
  const p = store().payments[o._id];
  assert.equal(p.initiatedAt, undefined, '下单失败不留下已发起记录');
  assert.ok(p.initiatingAt);
  assert.ok(p.initiateFailedAt);
  mock.__state.payHooks.queryOrder = () => NOTEXIST;
  mock.__state.payHooks.closeOrder = () => NOTEXIST;
  await orders.cancelOrder('alice', { id: o._id });
  assert.equal(store().orders[o._id].status, 'cancelled');
  assert.equal(stock(), 30);
  assert.equal(store().payments[o._id].status, 'cancelled');
});

test('M1：已关过单的订单第二轮关单返回 ORDERCLOSED 也能完成取消', async () => {
  live();
  const o = await create(2);
  await finance.payOrder('alice', { id: o._id });
  store().orders[o._id].expireAt = Date.now() - 1;
  mock.__state.payHooks.closeOrder = () => CLOSED;
  const r = await orders.expireJob();
  assert.equal(r.cancelled, 1);
  assert.equal(store().orders[o._id].status, 'cancelled');
  assert.equal(stock(), 30);
});

test('M1/O2：超时任务按到期排序，失败的单推迟重查，100笔卡死单堵不住后来的超时单', async () => {
  shop.UNPAID_ORDER_LIMIT = 0;
  shop.MAX_QTY_PER_SKU = 0; // 批量造数据，不测下单上限（P1-1 另有用例）
  live();
  store().products.p.skus[0].stock = 1000;
  const zombies = [];
  for (let i = 0; i < 100; i++) {
    const o = await create();
    await finance.payOrder('alice', { id: o._id });
    store().orders[o._id].expireAt = Date.now() - 100000 + i;
    zombies.push(o._id);
  }
  const normal = await create();
  await finance.payOrder('alice', { id: normal._id });
  store().orders[normal._id].expireAt = Date.now() - 1;
  // 卡死单微信侧一直报系统错误：既不能确认未付款，也不能取消
  mock.__state.payHooks.queryOrder = (p) => (zombies.includes(p.outTradeNo) ? SYSTEMERROR : null);
  let rounds = 0;
  while (store().orders[normal._id].status === 'unpaid' && rounds < 6) {
    await orders.expireJob();
    rounds++;
  }
  assert.equal(store().orders[normal._id].status, 'cancelled', '后来的正常超时单被取消');
  assert.ok(rounds <= 4, '最多几轮即可越过卡死单：' + rounds);
  const z = store().orders[zombies[0]];
  assert.equal(z.status, 'unpaid', '查单失败的单不能直接取消');
  assert.ok(z.expireCheckAt > Date.now());
  assert.equal(z.expireCheckFails, 1);
  // 微信恢复后（订单不存在），推迟期过了就能取消
  mock.__state.payHooks.queryOrder = () => NOTEXIST;
  const c = clock();
  try {
    c.add(6 * 60e3);
    for (let i = 0; i < 4; i++) await orders.expireJob();
  } finally {
    c.restore();
  }
  assert.ok(zombies.every((id) => store().orders[id].status === 'cancelled'));
  assert.equal(stock(), 1000);
});

test('M1：付款期限至少6分钟（满足微信≥5分钟），同步延长订单期限，最多比原期限多6分钟，重复点付款复用同一预支付', async () => {
  live();
  const c = clock();
  try {
    const o = await create();
    const created = Date.now();
    c.add(12 * 60e3);
    await finance.payOrder('alice', { id: o._id });
    const call = mock.__state.payCalls[0];
    const expireTs = Date.parse(
      call.timeExpire.replace(/(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/, '$1-$2-$3T$4:$5:$6+08:00'),
    );
    assert.ok(expireTs - Date.now() >= 5 * 60e3 - 1000, 'time_expire 距当前不少于5分钟');
    assert.equal(store().payments[o._id].expireAt, Date.now() + pay.MIN_PAY_WINDOW_MS);
    assert.equal(
      store().orders[o._id].expireAt,
      Date.now() + pay.MIN_PAY_WINDOW_MS,
      '订单期限同步延长，超时任务不会提前关单',
    );
    assert.ok(store().payments[o._id].initiatedAt);
    await finance.payOrder('alice', { id: o._id });
    assert.equal(mock.__state.payCalls.length, 1, '已有预支付时复用，不用不同 time_expire 重复下单');
    // 超过「原期限+6分钟」的上限就不能再续
    const o2 = await create();
    c.add(store().orders[o2._id].expireAt - Date.now() - 1000);
    mock.__state.payHooks.unifiedOrder = () => TOO_SHORT;
    await assert.rejects(finance.payOrder('alice', { id: o2._id }), /发起支付失败/);
    delete mock.__state.payHooks.unifiedOrder;
    c.add(5 * 60e3);
    await assert.rejects(finance.payOrder('alice', { id: o2._id }), /付款时间不足/);
    assert.ok(created);
  } finally {
    c.restore();
  }
});

test('M1：改单补款统一下单失败后，超时撤销改单并释放履约锁与暂占库存', async () => {
  live();
  const o = await create(2);
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  const c = await changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 3 }] });
  assert.equal(stock(), 27);
  mock.__state.payHooks.unifiedOrder = () => TOO_SHORT;
  await assert.rejects(changes.payChange('alice', { id: c._id }), /发起支付失败/);
  assert.equal(store().payments[c.paymentId].initiatedAt, undefined);
  delete mock.__state.payHooks.unifiedOrder;
  mock.__state.payHooks.queryOrder = (p) => (p.outTradeNo === c.paymentId ? NOTEXIST : null);
  mock.__state.payHooks.closeOrder = () => NOTEXIST;
  store().order_changes[c._id].expireAt = Date.now() - 1;
  const r = await changes.maintenance();
  assert.equal(r.changesCancelled, 1);
  assert.equal(store().order_changes[c._id].status, 'cancelled');
  assert.equal(store().orders[o._id].financialLock, false);
  assert.equal(store().orders[o._id].pendingChangeId, '');
  assert.equal(stock(), 28);
  // 撤销后订单可以正常退款
  const refund = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: store().orders[o._id].items[0].lineId, qty: 1 }],
  });
  assert.equal(refund.status, 'success');
});

test('改单补款撤销失败推迟重查，不堵住后面的超时补款单', async () => {
  live();
  store().products.p.skus[0].stock = 1000;
  const ids = [];
  for (let i = 0; i < 21; i++) {
    const o = await create();
    await finance.payOrder('alice', { id: o._id });
    mock.__state.paidOrders.add(o._id);
    await finance.verifyPayment(o._id);
    const c = await changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 2 }] });
    await changes.payChange('alice', { id: c._id });
    store().order_changes[c._id].expireAt = Date.now() - 1000 + i;
    ids.push(c);
  }
  const bad = new Set(ids.slice(0, 20).map((c) => c.paymentId));
  mock.__state.payHooks.queryOrder = (p) => (bad.has(p.outTradeNo) ? SYSTEMERROR : null);
  await changes.maintenance();
  await changes.maintenance();
  assert.equal(store().order_changes[ids[20]._id].status, 'cancelled');
  assert.equal(store().order_changes[ids[0]._id].status, 'awaiting_payment');
  assert.ok(store().order_changes[ids[0]._id].nextCheckAt > Date.now());
});

test('M3/O3：到期后再点付款先查单——已付则入账不取消，未付则先关单再取消返库', async () => {
  live();
  const a = await create(5);
  await finance.payOrder('alice', { id: a._id });
  mock.__state.paidOrders.add(a._id);
  store().orders[a._id].expireAt = Date.now() - 1;
  assert.deepEqual(await finance.payOrder('alice', { id: a._id }), { paid: true });
  assert.equal(store().orders[a._id].status, 'paid');
  assert.equal(stock(), 25, '已付款订单库存不退回');
  const b = await create(5);
  await finance.payOrder('alice', { id: b._id });
  store().orders[b._id].expireAt = Date.now() - 1;
  await assert.rejects(finance.payOrder('alice', { id: b._id }), /已超时/);
  assert.ok(mock.__state.closeCalls.includes(b._id), '取消前已关闭微信付款单');
  assert.equal(store().orders[b._id].status, 'cancelled');
  assert.equal(stock(), 25);
  // 关单时微信回 ORDERPAID：不能取消
  const d = await create(1);
  await finance.payOrder('alice', { id: d._id });
  store().orders[d._id].expireAt = Date.now() - 1;
  mock.__state.payHooks.closeOrder = (p) => {
    mock.__state.paidOrders.add(p.outTradeNo);
    return { returnCode: 'SUCCESS', result_code: 'FAIL', err_code: 'ORDERPAID' };
  };
  assert.deepEqual(await finance.payOrder('alice', { id: d._id }), { paid: true });
  assert.equal(store().orders[d._id].status, 'paid');
});

test('M3：未到期订单临近到期时不会被付款入口直接取消', async () => {
  live();
  const o = await create();
  store().orders[o._id].expireAt = Date.now() + 5000;
  store().payments[o._id].expireAt = Date.now() + 5000;
  await finance.payOrder('alice', { id: o._id });
  assert.equal(store().orders[o._id].status, 'unpaid');
  assert.equal(mock.__state.payCalls.length, 1);
});

test('M3：已取消订单的晚到付款不复活订单，自动原路退回', async () => {
  live();
  const o = await create(5);
  await finance.payOrder('alice', { id: o._id });
  mock.__state.payHooks.closeOrder = () => CLOSED; // 关单请求未生效的极端时序
  store().orders[o._id].expireAt = Date.now() - 1;
  await orders.expireJob();
  assert.equal(store().orders[o._id].status, 'cancelled');
  assert.equal(stock(), 30);
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  assert.equal(store().orders[o._id].status, 'cancelled');
  assert.ok(!store().orders[o._id].paidAfterCancel);
  assert.equal(store().payments[o._id].refundedAmount, 6000, '晚到付款自动原路退回');
  assert.equal(stock(), 30);
});

test('M2：模拟支付只在 MOCK_ENVS 白名单环境生效，其他环境按未开通收款拒单', async () => {
  assert.equal(pay.isMock(), true);
  mock.__state.env = 'shiyi-prod';
  assert.equal(pay.isMock(), false);
  assert.equal(pay.unavailable(), true);
  await assert.rejects(create(), /未开通在线收款/);
  shop.MCH_ID = 'merchant';
  assert.equal(pay.unavailable(), false);
  assert.equal(pay.isMock(), false);
});

test('M2：正式收款中切回模拟模式，真实付款仍查单入账，超时任务不盲目取消', async () => {
  live();
  const o = await create(2);
  await finance.payOrder('alice', { id: o._id });
  const o2 = await create(3);
  await finance.payOrder('alice', { id: o2._id });
  shop.MCH_ID = '';
  shop.MOCK_PAY = true; // 店主误把配置改回模拟并重新部署
  assert.equal(pay.isMock(), true);
  mock.__state.paidOrders.add(o._id);
  assert.deepEqual(await finance.verifyPayment(o._id), { ok: true }, '回调仍按付款记录的正式环境查单');
  assert.equal(store().orders[o._id].status, 'paid');
  mock.__state.paidOrders.add(o2._id);
  store().orders[o2._id].expireAt = Date.now() - 1;
  await orders.expireJob();
  assert.equal(store().orders[o2._id].status, 'paid', '模拟模式下也先查单，真实付款入账而不是取消');
  assert.ok(mock.__state.queryCalls.includes(o2._id));
  // 模拟付款记录不会向微信查单
  const m = await create();
  const before = mock.__state.queryCalls.length;
  assert.deepEqual(await finance.verifyPayment(m._id), { ok: false });
  assert.equal(mock.__state.queryCalls.length, before);
});

test('M8：payNotify 拒绝小程序端调用；api 内部回调异常不抛出', async () => {
  const payNotify = require('../../cloudfunctions/payNotify');
  mock.__state.openid = 'alice';
  assert.equal((await payNotify.main({ outTradeNo: 'X' })).errcode, 403);
  assert.equal(mock.__state.functionCalls.length, 0);
  mock.__state.openid = '';
  mock.__state.functionHandler = async () => ({ result: { ok: true } });
  assert.equal((await payNotify.main({ outTradeNo: 'X' })).errcode, 0);
  live();
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  mock.__state.payHooks.queryOrder = () => SYSTEMERROR;
  const r = await api.main({ action: '__payNotify', orderNo: o._id });
  assert.equal(r.ok, false, '查单失败返回失败，让微信重试');
});
