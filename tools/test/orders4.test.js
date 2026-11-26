// fix/orders4 回归：第三轮订单评审初步发现（交接第十五节）及通读 orders/changes/fulfillment/catalog 的补充问题。
// 内存数据库与虚拟时钟，不产生真实支付或物流费用。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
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
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const { C } = common;
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const changes = require(path.join(API_DIR, 'lib/changes.js'));
const createChange = async (op, p) =>
  changes.createOrderChange(op, { ...p, quoteToken: (await changes.previewOrderChange(op, p)).quoteToken });

const store = () => mock.__store();
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const realNow = Date.now;
const UNPAID_LIMIT = shop.UNPAID_ORDER_LIMIT;
let clock;
const tick = (ms) => {
  clock += ms;
};
test.beforeEach(async () => {
  mock.__reset();
  common.resetSecretCache();
  mock.__state.getHook = null;
  clock = 1800000000000;
  Date.now = () => clock;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  shop.UNPAID_ORDER_LIMIT = UNPAID_LIMIT;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('settings', 'shop', { memberLevels: [] });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
});
test.afterEach(() => {
  Date.now = realNow;
  mock.__state.getHook = null;
});

async function paidOrder(qty) {
  mock.__state.openid = 'alice';
  const p = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty }] };
  const q = await orders.checkoutQuote('alice', p);
  const o = await orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
  await finance.payOrder('alice', { id: o._id });
  return store().orders[o._id];
}
const stockNow = () => store().products.p.skus[0].stock;
const failProducts = () => {
  mock.__state.getHook = (coll) => (coll === 'products' ? new Error('network timeout') : null);
};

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
  await C('order_changes')
    .doc(c._id)
    .update({ data: { status: 'refunding', nextCheckAt: 0, commitFails: 0 } });
  // 另一笔退款仍在处理中的改单
  await put('order_changes', 'Cwait', {
    orderId: 'x',
    status: 'refunding',
    refundId: 'Fwait',
    createdAt: clock - 3600e3,
  });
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
  await put('order_changes', 'Cready', {
    orderId: o._id,
    openid: 'alice',
    status: 'ready',
    oldVersion: ver,
    oldGoodsNet: o.total,
    nextBill: { items: o.items, goodsAmount: o.goodsAmount, discountAmount: 0, shippingFee: 0, total: o.total },
    nextAddress: null,
    nextRemark: '切片',
    reservedItems: [],
    returnedItems: [],
    difference: 0,
    createdAt: clock,
  });
  await C('orders')
    .doc(o._id)
    .update({ data: { pendingChangeId: 'Cready', financialLock: true } });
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

// ---------- O4-P2 手动补货：时间预算内可中断，下一轮续跑 ----------
const catalog = require(path.join(API_DIR, 'lib/catalog.js'));
async function unpaidOrder(qty, pid = 'p') {
  mock.__state.openid = 'alice';
  const p = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: pid, skuId: 's', qty }] };
  const q = await orders.checkoutQuote('alice', p);
  return orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
}
test('O4-P2 手动补货顺延超出预算：记下游标交给维护续跑，续跑完成后占用全部顺延且重复执行不重复扣', async () => {
  shop.UNPAID_ORDER_LIMIT = 0;
  await C('products')
    .doc('p')
    .update({ data: { skus: [{ id: 's', name: '单个', price: 1200, stock: 30, dailyStock: 10 }] } });
  for (let i = 0; i < 4; i++) {
    await unpaidOrder(1);
    tick(1000);
  }
  tick(60e3);
  const deadline = clock + 1500;
  // 每读一张订单花 1 秒：第 2 单之后预算用完
  mock.__state.getHook = (coll) => {
    if (coll === 'orders') clock += 1000;
    return null;
  };
  const r = await catalog.restock(null, { deadline });
  mock.__state.getHook = null;
  assert.equal(r.products, 1);
  assert.equal(r.carryPending, true);
  assert.ok(r.carried >= 1 && r.carried < 4, '本次只顺延了一部分');
  const m = store().counters['manual-restock'];
  assert.equal(m.done, false);
  assert.ok(m.carryCursor && m.carryCursor.id);
  assert.equal(m.leaseUntil, 0, '中断时交还租约，维护可以马上接手');
  const res = await catalog.continueManualRestock({ deadline: clock + 40e3 });
  assert.equal(r.carried + res.carried, 4);
  assert.equal(stockNow(), 6, '今天 10 个，4 张未付款单各占 1 个');
  assert.equal(store().counters['manual-restock'].done, true);
  assert.equal(await catalog.continueManualRestock({ deadline: clock + 40e3 }), null, '完成后不再续跑');
  assert.equal(stockNow(), 6);
});

test('O4-P2 手动补货商品多、预算内没补完：剩余商品由维护补；已补过的商品续跑时不再重置（补货后卖掉的不会被加回）', async () => {
  const skus = [{ id: 's', name: '单个', price: 1200, stock: 0, dailyStock: 10 }];
  for (let i = 0; i < 15; i++)
    await put('products', 'q' + String(i).padStart(2, '0'), { name: '面包' + i, onSale: true, pickup: true, skus });
  await C('products').doc('p').update({ data: { skus } });
  const deadline = clock + 500;
  let reads = 0;
  mock.__state.getHook = (coll) => {
    if (coll === 'products' && ++reads === 10) clock += 1000;
    return null;
  };
  const r = await catalog.restock(null, { deadline });
  mock.__state.getHook = null;
  assert.equal(r.products, 10, '第一批 10 个补完后预算用完');
  assert.equal(r.restockPending, 6);
  assert.equal(r.carryPending, true);
  // 补过的商品被买走 2 个
  await unpaidOrder(2, 'p');
  assert.equal(stockNow(), 8);
  const m = store().counters['manual-restock'];
  assert.equal(m.pending.length, 6);
  const res = await catalog.continueManualRestock({ deadline: clock + 40e3 });
  assert.equal(res.products, 6);
  assert.equal(stockNow(), 8, '续跑不会把已补过、又卖掉的库存加回去');
  for (let i = 0; i < 15; i++) assert.equal(store().products['q' + String(i).padStart(2, '0')].skus[0].stock, 10);
});

test('O4-P2 上一次手动补货还持有租约时再点：提示稍后；租约过期后可重新补货，并接上未顺延完的补货时间', async () => {
  await C('products')
    .doc('p')
    .update({ data: { skus: [{ id: 's', name: '单个', price: 1200, stock: 30, dailyStock: 10 }] } });
  await put('counters', 'manual-restock', {
    done: false,
    leaseUntil: clock + 30e3,
    pending: [],
    times: { p: clock - 1000 },
    carryCursor: { stage: 'unpaid', at: 1, id: 'x' },
  });
  await assert.rejects(catalog.restock(), (e) => e.code === 'RESTOCK_BUSY' && /还在处理中/.test(e.message));
  assert.equal(await catalog.continueManualRestock({ deadline: clock + 40e3 }), null, '维护也不抢正在跑的那一轮');
  tick(31e3);
  const r = await catalog.restock();
  assert.equal(r.products, 1);
  assert.ok(!r.carryPending);
  assert.equal(store().counters['manual-restock'].done, true);
});

test('O4-P2 定时维护在自动补货之后续跑未完成的手动补货', async () => {
  const api = require(path.join(API_DIR, 'index.js'));
  await C('products')
    .doc('p')
    .update({ data: { skus: [{ id: 's', name: '单个', price: 1200, stock: 3, dailyStock: 10 }] } });
  await put('counters', 'manual-restock', {
    done: false,
    leaseUntil: 0,
    runId: 'mx',
    pending: ['p'],
    failed: [],
    times: {},
    carryCursor: null,
  });
  await put('counters', 'timer', { at: clock });
  mock.__state.openid = '';
  const out = await api.main({ Type: 'Timer' });
  assert.deepEqual(out.restocked, { manual: { products: 1, skus: 1 } });
  assert.equal(stockNow(), 10);
  assert.equal(store().counters['manual-restock'].done, true);
});

// ---------- O4-P2 改团领取/发货时间同步到已下单订单 ----------
test('O4-P2 改团领取时间：同步到该团未付款/已付款订单并标记供顾客提示，已完成的不动；单独延长过的取较晚截止', async () => {
  const fulfillment = require(path.join(API_DIR, 'lib/fulfillment.js'));
  const H = 3600e3,
    start = clock + H,
    end = clock + 3 * H;
  const g = await catalog.saveGroup({
    group: {
      title: '周末团',
      startAt: clock - H,
      endAt: clock + 2 * H,
      allowedFulfillments: ['pickup', 'express'],
      pickupStartAt: start,
      pickupEndAt: end,
      items: [{ productId: 'p', skuId: 's', price: 1000, stock: 20 }],
    },
    requestId: 'g1',
  });
  const line = { lineId: 'p:s', productId: 'p', skuId: 's', name: '卷', price: 1000, qty: 1, refundedQty: 0 };
  const base = {
    openid: 'alice',
    source: 'group',
    groupId: g._id,
    fulfillment: 'pickup',
    mode: 'takeout',
    items: [line],
    pickupStartAt: start,
    pickupEndAt: end,
    mock: true,
    transactionId: 'MOCK',
  };
  await put('orders', 'o1', { ...base, status: 'paid' });
  await put('orders', 'o2', { ...base, status: 'unpaid' });
  await put('orders', 'o3', { ...base, status: 'completed' });
  await put('orders', 'o4', { ...base, status: 'paid', pickupExtendedUntil: clock + 10 * H });
  await put('orders', 'o5', { ...base, groupId: 'other', status: 'paid' });
  const saved = { ...store().groups[g._id], _id: g._id };
  // 只改说明：时间没变，不同步
  let r = await catalog.saveGroup({ group: { ...saved, description: '改说明' } });
  assert.deepEqual(r.timesChanged, []);
  assert.ok(!store().orders.o1.groupTimesChangedAt);
  // 领取截止从 3 小时后改到 5 小时后、发货时间新增
  r = await catalog.saveGroup({ group: { ...saved, pickupEndAt: clock + 5 * H, shipAt: clock + 6 * H } });
  assert.deepEqual(r.timesChanged.sort(), ['pickupEndAt', 'shipAt']);
  assert.equal(r.syncedOrders, 3, 'o1、o2、o4');
  assert.equal(store().orders.o1.pickupEndAt, clock + 5 * H);
  assert.equal(store().orders.o2.shipAt, clock + 6 * H);
  assert.equal(store().orders.o3.pickupEndAt, end, '已完成的订单不改');
  assert.equal(store().orders.o5.pickupEndAt, end, '别的团不改');
  const shown = orders.customerOrder({ _id: 'o1', ...store().orders.o1 });
  assert.equal(shown.groupTimesChangedAt, clock);
  assert.equal(shown.pickupEndAt, clock + 5 * H);
  // o4 单独延长到 10 小时后：有效截止仍是 10 小时后，不能"延长"到更早
  await assert.rejects(fulfillment.extendPickup('boss', { id: 'o4', until: clock + 8 * H }), /晚于原领取截止/);
  // o1 有效截止是新的 5 小时后：延长到 4 小时后被拒，6 小时后可以
  await assert.rejects(fulfillment.extendPickup('boss', { id: 'o1', until: clock + 4 * H }), /晚于原领取截止/);
  await fulfillment.extendPickup('boss', { id: 'o1', until: clock + 6 * H });
  // 再把团截止改到 8 小时后：o1 单独延长到 6 小时，同步后有效截止取较晚的 8 小时
  await catalog.saveGroup({ group: { ...saved, pickupEndAt: clock + 8 * H, shipAt: clock + 6 * H } });
  await assert.rejects(fulfillment.extendPickup('boss', { id: 'o1', until: clock + 7 * H }), /晚于原领取截止/);
});

test('O4-P2 改团不传截团开关时以事务内当前值为准，不回滚并发的截团', async () => {
  const g = await catalog.saveGroup({
    group: {
      title: '团',
      startAt: clock - 1000,
      endAt: clock + 3600e3,
      items: [{ productId: 'p', skuId: 's', price: 1000 }],
    },
    requestId: 'g2',
  });
  const form = { ...store().groups[g._id], _id: g._id };
  delete form.closed;
  // 编辑页保存时：表单是截团前打开的；保存事务读到团之后、提交之前，店员在列表上用写接口截了团（真实并发写）。
  // 评审4-code P2-2：不再直接改 store、也不依赖“第几次读”；按真实云数据库语义，保存事务提交冲突、重跑后读到已截团。
  Object.assign(mock.__state, { txMode: 'optimistic', txYield: true, txRetries: 2 }); // 依赖真实并发语义（SHIYI_TX=serial 对照时也按乐观跑）
  let closedOnce = false,
    closing = null;
  mock.__state.getHook = (coll, id, { inTx }) => {
    if (coll === 'groups' && id === g._id && inTx && !closedOnce) {
      closedOnce = true;
      closing = catalog.closeGroup({ id: g._id, closed: true });
    }
    return null;
  };
  const before = mock.__txStats().conflicts;
  await catalog.saveGroup({ group: form });
  mock.__state.getHook = null;
  await closing;
  assert.ok(closedOnce, '并发截团发生在保存事务读团之后');
  assert.ok(mock.__txStats().conflicts > before, '保存事务因并发截团冲突重跑');
  assert.equal(store().groups[g._id].closed, true);
});

// ---------- O4-P3 补货顺延覆盖所有未生效改单 ----------
test('O4-P3 退差价已到账但尚未生效（refunded）的改单暂占，补货时同样顺延到今天这一批', async () => {
  await C('products')
    .doc('p')
    .update({ data: { skus: [{ id: 's', name: '单个', price: 1200, stock: 30, dailyStock: 10 }] } });
  const reserved = [
    { productId: 'p', skuId: 's', name: '卷', qty: 2, price: 1200, batches: [{ qty: 2, at: clock - 5000 }] },
  ];
  for (const [id, status] of [
    ['Cr', 'refunded'],
    ['Cz', 'ready'],
    ['Cx', 'applied'],
  ]) {
    await put('order_changes', id, {
      orderId: 'o-' + id,
      status,
      createdAt: clock - 5000,
      reservedItems: reserved,
      nextBill: { items: [{ productId: 'p', skuId: 's', qty: 2 }] },
    });
  }
  tick(60e3);
  const r = await catalog.restock();
  assert.equal(r.carried, 4, 'refunded 与 ready 各顺延 2 份，已生效的不再处理');
  assert.equal(stockNow(), 6);
  const at = store().products.p.skus[0].restockedAt;
  assert.equal(store().order_changes.Cr.reservedItems[0].batches.at(-1).at, at);
  assert.equal(store().order_changes.Cx.reservedItems[0].batches[0].at, clock - 60e3 - 5000);
  tick(60e3);
  await catalog.restock(); // 再补一次：重新顺延同一占用，不叠加
  assert.equal(stockNow(), 6);
});
