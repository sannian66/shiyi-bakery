// fix/orders4 回归：第三轮订单评审初步发现（交接第十五节）及通读 orders/changes/fulfillment/catalog 的补充问题。
// 内存数据库与虚拟时钟，不产生真实支付或物流费用。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest); };
const load = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './fulfillment' && parent && /lib\/orders\.js$/.test(parent.filename)) return { providerReady: async () => ({ ready: true }) };
  return load.call(this, req, parent, ...rest);
};
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const { C } = common;
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const changes = require(path.join(API_DIR, 'lib/changes.js'));
const createChange = async (op, p) => changes.createOrderChange(op, { ...p, quoteToken: (await changes.previewOrderChange(op, p)).quoteToken });

const store = () => mock.__store();
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const realNow = Date.now;
let clock;
const tick = (ms) => { clock += ms; };
test.beforeEach(async () => {
  mock.__reset(); common.resetSecretCache(); mock.__state.getHook = null;
  clock = 1800000000000; Date.now = () => clock;
  shop.MCH_ID = ''; shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('settings', 'shop', { memberLevels: [] });
  await put('products', 'p', { name: '卷', onSale: true, dinein: true, pickup: true, skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }] });
});
test.afterEach(() => { Date.now = realNow; mock.__state.getHook = null; });

async function paidOrder(qty) {
  mock.__state.openid = 'alice';
  const p = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty }] };
  const q = await orders.checkoutQuote('alice', p);
  const o = await orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
  await finance.payOrder('alice', { id: o._id });
  return store().orders[o._id];
}
const stockNow = () => store().products.p.skus[0].stock;
const failProducts = () => { mock.__state.getHook = (coll) => (coll === 'products' ? new Error('network timeout') : null); };

// ---------- O4-P1 改单退差价：退款成功后生效失败不再永久锁单 ----------
test('O4-P1 退差价成功但改单生效失败：标记 refunded、记录错误，维护退避重试后生效并解锁，库存只返一次', async () => {
  const o = await paidOrder(3);
  assert.equal(stockNow(), 27);
  failProducts(); // 生效事务返库存时读商品失败（网络/超时）
  const c = await createChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 1 }], requestId: 'r1' });
  mock.__state.getHook = null;
  const doc = store().order_changes[c._id];
  assert.equal(store().refunds[c.refundId].status, 'success', '钱已退');
  assert.equal(doc.status, 'refunded', '退款到账与改单状态在同一事务标记');
  assert.match(doc.commitError, /network timeout/);
  assert.equal(doc.commitFails, 1);
  assert.ok(store().orders[o._id].pendingChangeId, '此时订单仍锁定');
  assert.equal(c.status, 'refunded', '接口返回改单当前状态，不把已完成的退款报成失败');

  // 退避期内维护不重试
  let r = await changes.maintenance({ deadline: Date.now() + 30e3 });
  assert.equal(r.changesCommitted, 0);
  tick(5 * 60e3 + 1);
  r = await changes.maintenance({ deadline: Date.now() + 30e3 });
  assert.equal(r.changesCommitted, 1);
  const after = store().orders[o._id];
  assert.equal(after.pendingChangeId, '');
  assert.equal(after.financialLock, false);
  assert.equal(after.items[0].qty, 1);
  assert.equal(store().order_changes[c._id].status, 'applied');
  assert.equal(stockNow(), 29, '退回 2 份');
  // 幂等：再跑维护、再调生效都不重复返库
  tick(3 * 3600e3);
  await changes.maintenance({ deadline: Date.now() + 30e3 });
  assert.equal(await changes.commitChange(c._id), false);
  assert.equal(stockNow(), 29);
});

test('O4-P1 连续失败按指数退避（5→10→20 分钟…最长 2 小时），超过 30 分钟进首页资金告警', async () => {
  const o = await paidOrder(2);
  failProducts();
  const c = await createChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 1 }], requestId: 'r2' });
  const gaps = [];
  for (let i = 0; i < 3; i++) {
    const before = store().order_changes[c._id].nextCheckAt;
    gaps.push(before - clock);
    clock = before + 1;
    await changes.maintenance({ deadline: Date.now() + 30e3 });
  }
  assert.deepEqual(gaps, [5 * 60e3, 10 * 60e3, 20 * 60e3]);
  assert.equal(store().order_changes[c._id].commitFails, 4);
  mock.__state.getHook = null;
  const a = await finance.fundsAlerts();
  assert.equal(a.stuckChanges, 1, '差价已退但未生效超过 30 分钟');
  assert.match(a.text, /改单补款已付但改单未生效（含差价已退的改单/);
});

test('O4-P1 旧数据：退款已成功却停在 refunding 的改单，维护 10 分钟后补标 refunded 并生效；退款仍处理中的不计失败', async () => {
  const o = await paidOrder(3);
  failProducts();
  const c = await createChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 2 }], requestId: 'r3' });
  mock.__state.getHook = null;
  // 模拟修复前的数据：状态仍是 refunding、没有退避字段
  await C('order_changes').doc(c._id).update({ data: { status: 'refunding', nextCheckAt: 0, commitFails: 0 } });
  // 另一笔退款仍在处理中的改单
  await put('order_changes', 'Cwait', { orderId: 'x', status: 'refunding', refundId: 'Fwait', createdAt: clock - 3600e3 });
  await put('refunds', 'Fwait', { status: 'processing', allocations: [] });
  let r = await changes.maintenance({ deadline: Date.now() + 30e3 });
  assert.equal(r.changesCommitted, 0, '发起不到 10 分钟不去核对');
  tick(10 * 60e3 + 1);
  r = await changes.maintenance({ deadline: Date.now() + 30e3 });
  assert.equal(r.changesCommitted, 1);
  assert.equal(store().order_changes[c._id].status, 'applied');
  assert.equal(store().orders[o._id].pendingChangeId, '');
  assert.equal(store().order_changes.Cwait.status, 'refunding');
  assert.ok(!store().order_changes.Cwait.commitFails, '退款处理中不算生效失败');
  assert.ok(store().order_changes.Cwait.nextCheckAt > clock, '推迟后再看');
});

test('O4-P1 无差价改单（ready）生效失败：保持 ready 并记录，维护退避重试后生效', async () => {
  const o = await paidOrder(1);
  const ver = store().orders[o._id].version || 0;
  // 卡在 ready 的改单（修复前生效失败后只有 paid 会被重试）
  await put('order_changes', 'Cready', { orderId: o._id, openid: 'alice', status: 'ready', oldVersion: ver, oldGoodsNet: o.total,
    nextBill: { items: o.items, goodsAmount: o.goodsAmount, discountAmount: 0, shippingFee: 0, total: o.total }, nextAddress: null, nextRemark: '切片',
    reservedItems: [], returnedItems: [], difference: 0, createdAt: clock });
  await C('orders').doc(o._id).update({ data: { pendingChangeId: 'Cready', financialLock: true } });
  mock.__state.getHook = (coll, id) => (coll === 'orders' && id === o._id ? new Error('db busy') : null);
  await changes.maintenance({ deadline: Date.now() + 30e3 });
  mock.__state.getHook = null;
  assert.equal(store().order_changes.Cready.status, 'ready');
  assert.match(store().order_changes.Cready.commitError, /db busy/);
  tick(31 * 60e3);
  assert.equal((await finance.fundsAlerts()).stuckChanges, 1, '无差价改单卡住也告警');
  await changes.maintenance({ deadline: Date.now() + 30e3 });
  assert.equal(store().order_changes.Cready.status, 'applied');
  assert.equal(store().orders[o._id].remark, '切片');
  assert.equal(store().orders[o._id].financialLock, false);
});
