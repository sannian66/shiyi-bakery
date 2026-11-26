// fix/orders5 回归（评审3-订单）：改团时间同步可恢复、部分退款后只改备注/地址、团购改单参团人数、改单撤销预算等。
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
const catalog = require(path.join(API_DIR, 'lib/catalog.js'));

const store = () => mock.__store();
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const db = mock.database();
const realNow = Date.now,
  realCollection = db.collection;
let clock;
const H = 3600e3;
test.beforeEach(async () => {
  mock.__reset();
  common.resetSecretCache();
  mock.__state.getHook = null;
  db.collection = realCollection;
  clock = 1800000000000;
  Date.now = () => clock;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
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
  db.collection = realCollection;
});

// 让 orders 集合的批量 where().update 失败 n 次（模拟网络/数据库抖动）
function failOrderBatchUpdate(times = 1) {
  let left = times;
  db.collection = (name) => {
    const q = realCollection(name);
    if (name !== 'orders') return q;
    const wrap = (inner) => ({
      ...inner,
      where: (w) => {
        const r = inner.where(w);
        return {
          ...r,
          update: async (arg) => {
            if (left > 0) {
              left--;
              throw new Error('网络抖动');
            }
            return r.update(arg);
          },
        };
      },
    });
    return wrap(q);
  };
}

// ---------- P2-3 改团同步订单时间：失败后可恢复 ----------
async function groupWithOrders() {
  const start = clock + H,
    end = clock + 3 * H;
  const g = await catalog.saveGroup({
    group: {
      title: '周末团',
      startAt: clock - H,
      endAt: clock + 2 * H,
      allowedFulfillments: ['pickup'],
      pickupStartAt: start,
      pickupEndAt: end,
      items: [{ productId: 'p', skuId: 's', price: 1000, stock: 20 }],
    },
    requestId: 'g1',
  });
  const line = { lineId: 'p:s', productId: 'p', skuId: 's', name: '卷', price: 1000, qty: 1, refundedQty: 0 };
  await put('orders', 'o1', {
    openid: 'alice',
    source: 'group',
    groupId: g._id,
    fulfillment: 'pickup',
    mode: 'takeout',
    items: [line],
    pickupStartAt: start,
    pickupEndAt: end,
    status: 'paid',
    mock: true,
    transactionId: 'MOCK',
  });
  return { id: g._id, end, form: { ...store().groups[g._id], _id: g._id } };
}

test('O5-P2-3 改团同步订单时间失败：团已保存并记下待同步，店员再点保存（时间没再变）也会补做同步', async () => {
  const { id, form } = await groupWithOrders();
  failOrderBatchUpdate(1);
  const r1 = await catalog.saveGroup({ group: { ...form, pickupEndAt: clock + 5 * H } });
  assert.equal(r1.syncPending, true, '同步失败要告诉店员稍后会自动补做');
  assert.equal(store().groups[id].pickupEndAt, clock + 5 * H);
  assert.ok(store().groups[id].timesSyncPendingAt > 0);
  assert.deepEqual(store().groups[id].timesSyncFields, ['pickupEndAt']);
  assert.equal(store().orders.o1.pickupEndAt, clock + 3 * H, '这次没同步上');
  clock += 60e3;
  const r2 = await catalog.saveGroup({ group: { ...form, pickupEndAt: clock - 60e3 + 5 * H } });
  assert.deepEqual(r2.timesChanged, ['pickupEndAt']);
  assert.equal(r2.syncedOrders, 1);
  assert.ok(!r2.syncPending);
  assert.equal(store().orders.o1.pickupEndAt, clock - 60e3 + 5 * H);
  assert.ok(store().orders.o1.groupTimesChangedAt > 0);
  assert.equal(store().groups[id].timesSyncPendingAt, 0);
});

test('O5-P2-3 改团同步失败后由定时维护补做（店员没有再保存）', async () => {
  const api = require(path.join(API_DIR, 'index.js'));
  const { id, form } = await groupWithOrders();
  failOrderBatchUpdate(1);
  await catalog.saveGroup({ group: { ...form, pickupStartAt: clock + 2 * H, pickupEndAt: clock + 6 * H } });
  assert.equal(store().orders.o1.pickupEndAt, clock + 3 * H);
  await put('counters', 'timer', { at: clock });
  mock.__state.openid = '';
  const out = await api.main({ Type: 'Timer' });
  assert.equal(out.restocked.groupTimes.groups, 1);
  assert.equal(store().orders.o1.pickupStartAt, clock + 2 * H);
  assert.equal(store().orders.o1.pickupEndAt, clock + 6 * H);
  assert.deepEqual(store().orders.o1.groupTimesChanged.sort(), ['pickupEndAt', 'pickupStartAt']);
  assert.equal(store().groups[id].timesSyncPendingAt, 0);
});

test('O5-P2-3 同步进行中又改了一次且新同步失败：先跑完的旧同步不会清掉新的待同步标记，维护再补做', async () => {
  const { id, form } = await groupWithOrders();
  let injected = false;
  db.collection = (name) => {
    const q = realCollection(name);
    if (name !== 'orders' || injected) return q;
    return {
      ...q,
      where: (w) => {
        const r = q.where(w);
        return {
          ...r,
          update: async (arg) => {
            injected = true;
            // 第一次保存的同步执行到一半：另一位店员又改了发货时间，且他那次同步失败
            failOrderBatchUpdate(1);
            const b = await catalog.saveGroup({
              group: { ...form, pickupEndAt: clock + 5 * H, shipAt: clock + 9 * H },
            });
            assert.equal(b.syncPending, true);
            db.collection = realCollection;
            return r.update(arg);
          },
        };
      },
    };
  };
  await catalog.saveGroup({ group: { ...form, pickupEndAt: clock + 5 * H } });
  assert.ok(store().groups[id].timesSyncPendingAt > 0, '新的待同步还在');
  assert.deepEqual(store().groups[id].timesSyncFields.sort(), ['pickupEndAt', 'shipAt']);
  const r = await catalog.syncPendingGroupTimes({ deadline: clock + 30e3 });
  assert.equal(r.groups, 1);
  assert.equal(store().orders.o1.shipAt, clock + 9 * H);
  assert.equal(store().groups[id].timesSyncPendingAt, 0);
});

// ---------- P2-2（备注/地址部分）部分退款后只改备注或地址，不因满减/免配送门槛向顾客要补款 ----------
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const changes = require(path.join(API_DIR, 'lib/changes.js'));
const previewAndCreate = async (op, p) =>
  changes.createOrderChange(op, { ...p, quoteToken: (await changes.previewOrderChange(op, p)).quoteToken });
const courierAddress = (detail = '1号') => ({
  name: '顾客',
  phone: '13900000000',
  province: '省',
  city: '市',
  district: '区',
  detail,
  lat: 30.001,
  lng: 120.001,
});
async function paidOrder(p) {
  mock.__state.openid = 'alice';
  const q = await orders.checkoutQuote('alice', p);
  const o = await orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
  await finance.payOrder('alice', { id: o._id });
  return store().orders[o._id];
}
async function refundOne(o) {
  const r = await finance.refundOrder('boss', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }] });
  assert.equal(r.status, 'success');
  return store().orders[o._id];
}

test('O5-P2-2 满 24 减 3、两件各 12 元实付 21，退 1 件后只改备注：差价 0，直接生效，不生成补款单', async () => {
  store().settings.shop.fullReduceTiers = [{ over: 2400, off: 300 }];
  let o = await paidOrder({
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
  });
  assert.equal(o.total, 2100);
  o = await refundOne(o);
  assert.equal(o.refundAmount, 1050);
  const preview = await changes.previewOrderChange('boss', { id: o._id, remark: '少放糖' });
  assert.equal(preview.difference, 0);
  assert.equal(preview.discountAmount, 150, '剩余一件保留已分摊的 1.5 元优惠');
  const c = await previewAndCreate('boss', { id: o._id, remark: '少放糖', requestId: 'r1' });
  assert.equal(c.status, 'applied');
  assert.ok(!c.paymentId);
  const after = store().orders[o._id];
  assert.equal(after.remark, '少放糖');
  assert.equal(after.total, 1050);
  assert.equal(after.paidAmount - after.refundAmount, after.total, '净实收与新总额一致');
  assert.equal(after.financialLock, false);
});

test('O5-P2-2 免配送门槛 24 元的跑腿单，退 1 件后只改地址（同档距离）：不补配送费', async () => {
  Object.assign(store().settings.shop, {
    latitude: 30,
    longitude: 120,
    deliveryTiers: [{ maxM: 5000, fee: 500 }],
    deliveryMaxM: 5000,
    deliveryFreeOver: 2400,
  });
  store().products.p.delivery = true;
  let o = await paidOrder({
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'courier',
    address: courierAddress(),
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
  });
  assert.equal(o.shippingFee, 0);
  o = await refundOne(o);
  const preview = await changes.previewOrderChange('boss', { id: o._id, address: courierAddress('2号') });
  assert.equal(preview.difference, 0);
  assert.equal(preview.shippingFee, 0);
  const c = await previewAndCreate('boss', { id: o._id, address: courierAddress('2号'), requestId: 'r2' });
  assert.equal(c.status, 'applied');
  assert.equal(store().orders[o._id].address.detail, '2号');
});

test('O5-P2-2 没退过款时只改地址到更远一档：照常按新地址算配送费差价', async () => {
  const tiers = [
    { maxM: 1000, fee: 300 },
    { maxM: 5000, fee: 800 },
  ];
  Object.assign(store().settings.shop, { latitude: 30, longitude: 120, deliveryTiers: tiers, deliveryMaxM: 5000 });
  store().products.p.delivery = true;
  const o = await paidOrder({
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'courier',
    address: courierAddress(),
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  assert.equal(o.shippingFee, 300);
  const far = { ...courierAddress('远处'), lat: 30.02, lng: 120.02 };
  const preview = await changes.previewOrderChange('boss', { id: o._id, address: far });
  assert.equal(preview.shippingFee, 800);
  assert.equal(preview.difference, 500);
});

// ---------- P3-1 团购改单整单换品不应减参团人数 ----------
async function groupOrder() {
  await put('products', 'q', {
    name: '可颂',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('groups', 'g', {
    title: '周末团',
    startAt: clock - 1,
    endAt: clock + H,
    closed: false,
    joined: 0,
    allowedFulfillments: ['pickup'],
    pickupStartAt: clock,
    pickupEndAt: clock + 24 * H,
    items: [
      { productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock: 100, sold: 0 },
      { productId: 'q', skuId: 's', name: '可颂', skuName: '单个', price: 1000, stock: 100, sold: 0 },
    ],
  });
  return paidOrder({
    source: 'group',
    mode: 'takeout',
    fulfillment: 'pickup',
    groupId: 'g',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
}
test('O5-P3-1 团购改单 A→B（整单换品）生效后参团人数不变，库存/已售按品种调整', async () => {
  const o = await groupOrder();
  assert.equal(store().groups.g.joined, 1);
  const c = await previewAndCreate('boss', {
    id: o._id,
    items: [{ productId: 'q', skuId: 's', qty: 1 }],
    requestId: 'swap',
  });
  assert.equal(c.status, 'applied');
  const g = store().groups.g;
  assert.equal(g.joined, 1, '订单仍有效，参团人数不能减');
  assert.deepEqual(
    g.items.map((i) => i.sold),
    [0, 1],
  );
});
test('O5-P3-1 团购改单改成空（整单退）生效后参团人数照常减 1', async () => {
  const o = await groupOrder();
  const c = await previewAndCreate('boss', { id: o._id, items: [], requestId: 'empty' });
  assert.equal(store().order_changes[c._id].nextBill.items.length, 0);
  await changes.maintenance();
  assert.equal(store().orders[o._id].status, 'refunded');
  assert.equal(store().groups.g.joined, 0);
});

// ---------- P3-4 超时改单撤销给微信查单/关单预留时间 ----------
test('O5-P3-4 超时补款单撤销：剩余时间不够查单+关单（2×8 秒）就留给下一轮，时间够再撤销', async () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  try {
    mock.__state.openid = 'alice';
    const p = {
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'pickup',
      items: [{ productId: 'p', skuId: 's', qty: 1 }],
    };
    const o = await orders.createOrder('alice', {
      ...p,
      quoteToken: (await orders.checkoutQuote('alice', p)).quoteToken,
    });
    await finance.payOrder('alice', { id: o._id });
    mock.__state.paidOrders.add(o._id);
    await finance.verifyPayment(o._id);
    const c = await previewAndCreate('boss', {
      id: o._id,
      items: [{ productId: 'p', skuId: 's', qty: 2 }],
      requestId: 'add',
    });
    assert.equal(c.status, 'awaiting_payment');
    await changes.payChange('alice', { id: c._id }); // 顾客发起了微信补款但没付
    clock += 16 * 60e3;
    const queries = mock.__state.queryCalls.length;
    let r = await changes.maintenance({ deadline: clock + 10e3 });
    assert.equal(r.changesCancelled, 0);
    assert.equal(store().order_changes[c._id].status, 'awaiting_payment');
    assert.equal(mock.__state.queryCalls.length, queries, '时间不够时不发起微信查单');
    r = await changes.maintenance({ deadline: clock + 20e3 });
    assert.equal(r.changesCancelled, 1);
    assert.equal(store().order_changes[c._id].status, 'cancelled');
  } finally {
    shop.MCH_ID = '';
    shop.MOCK_PAY = true;
  }
});

// ---------- P2-2 满减口径 A：部分退款后改商品，保留原行已分摊优惠，不因退款后不够门槛向顾客追补 ----------
test('O5-P2-2A 退 1 件后加一件便宜的（不够满减门槛）：剩余商品保留原分摊优惠，只按新增商品原价补差，并提示店员', async () => {
  store().settings.shop.fullReduceTiers = [{ over: 2400, off: 300 }];
  await put('products', 'q', {
    name: '小面包',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 500, stock: 30 }],
  });
  let o = await paidOrder({
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
  });
  o = await refundOne(o);
  const items = [
    { productId: 'p', skuId: 's', qty: 1 },
    { productId: 'q', skuId: 's', qty: 1 },
  ];
  const preview = await changes.previewOrderChange('boss', { id: o._id, items });
  assert.equal(preview.difference, 500, '按规则重算会是 +6.5 元（丢掉剩余那件的 1.5 元优惠）');
  assert.equal(preview.discountAmount, 150);
  assert.equal(preview.total, 1550);
  assert.match(preview.promotionNote, /保留/);
  const c = await previewAndCreate('boss', { id: o._id, items, requestId: 'a1' });
  assert.equal(c.difference, 500);
});

test('O5-P2-2A 退 1 件后再去掉一件小商品：不会因为跌破门槛反而要顾客补钱，按该商品分摊后的净额退差价', async () => {
  store().settings.shop.fullReduceTiers = [{ over: 3600, off: 600 }];
  await put('products', 'r', {
    name: '小饼干',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 100, stock: 30 }],
  });
  let o = await paidOrder({
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [
      { productId: 'p', skuId: 's', qty: 3 },
      { productId: 'r', skuId: 's', qty: 1 },
    ],
  });
  assert.equal(o.total, 3100);
  o = await refundOne(o);
  const r = o.items.find((l) => l.productId === 'r');
  const rNet = r.netAmount - (r.refundedAmount || 0);
  const preview = await changes.previewOrderChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
  });
  assert.ok(preview.difference <= 0, '按规则重算会要顾客补款：' + preview.difference);
  assert.equal(preview.difference, -rNet);
  assert.match(preview.promotionNote, /保留/);
});

test('O5-P2-2A 退 1 件后加到更高的满减档：新增部分按规则享受更大优惠', async () => {
  store().settings.shop.fullReduceTiers = [
    { over: 2400, off: 300 },
    { over: 3600, off: 600 },
  ];
  let o = await paidOrder({
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
  });
  o = await refundOne(o); // 剩 1 件，净 10.5
  const preview = await changes.previewOrderChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 3 }],
  });
  assert.equal(preview.discountAmount, 600);
  assert.equal(preview.total, 3000);
  assert.equal(preview.difference, 3000 - 1050);
});

test('O5-P2-2A 没退过款的订单减量改单：仍按原活动规则重算（不受口径 A 影响）', async () => {
  store().settings.shop.fullReduceTiers = [{ over: 2000, off: 500 }];
  const o = await paidOrder({
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
  });
  const preview = await changes.previewOrderChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  assert.equal(preview.difference, -700);
  assert.ok(!preview.promotionNote);
});
