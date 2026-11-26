// 第三轮订单评审（评审2-订单）回归测试：内存数据库与虚拟时钟，不产生真实支付或物流费用。
// X1/X2/X3 为评审复现用例，修复后断言正确行为。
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
const common = require('../../cloudfunctions/api/lib/common');
const catalog = require('../../cloudfunctions/api/lib/catalog');
const orders = require('../../cloudfunctions/api/lib/orders');
const finance = require('../../cloudfunctions/api/lib/finance');
const changes = require('../../cloudfunctions/api/lib/changes');
const rawCreateChange = changes.createOrderChange; // O14：改单必须带预览报价凭证，测试按前端流程先预览再提交
const previewToken = async (op, p) => (await changes.previewOrderChange(op, p).catch(() => ({}))).quoteToken || '';
changes.createOrderChange = async (op, p = {}) =>
  rawCreateChange(op, p.quoteToken !== undefined ? p : { ...p, quoteToken: await previewToken(op, p) });
const realNow = Date.now;
let clock;
const put = (c, id, d) => common.C(c).doc(id).set({ data: d });
const read = async (c, id) => (await common.C(c).doc(id).get()).data;
const stock = async (sku = 's') => (await read('products', 'p')).skus.find((s) => s.id === sku).stock;
const P = (qty, sku = 's') => ({
  source: 'menu',
  mode: 'takeout',
  fulfillment: 'pickup',
  items: [{ productId: 'p', skuId: sku, qty }],
});
async function buy(who, qty, requestId, sku, extra = {}) {
  mock.__state.openid = who;
  const q = await orders.checkoutQuote(who, P(qty, sku));
  return orders.createOrder(who, { ...P(qty, sku), ...extra, quoteToken: q.quoteToken, requestId });
}
test.beforeEach(async () => {
  mock.__reset();
  clock = 1800000000000;
  Date.now = () => clock;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  for (const u of ['alice', 'bob', 'mallory']) await put('users', u, { role: 'customer' });
  await put('counters', 'timer', { at: clock });
  await put('settings', 'shop', {});
  await put('products', 'p', {
    name: '可颂',
    onSale: true,
    dinein: true,
    pickup: true,
    categoryId: 'c1',
    skus: [
      { id: 's', name: '单个', price: 1200, stock: 10, dailyStock: 10 },
      { id: 's2', name: '双拼', price: 2000, stock: 10, dailyStock: 10 },
    ],
  });
  await put('categories', 'c1', { name: '面包' });
});
test.afterEach(() => {
  Date.now = realNow;
});

// ---------- P1-1 未付款单上限与规格单笔上限 ----------
test('X1/P1-1 同一顾客未付款单达到上限后被拒，库存不被一人锁光；付款或取消后名额释放', async () => {
  assert.equal(shop.UNPAID_ORDER_LIMIT, 3);
  const mine = [];
  for (let i = 0; i < 3; i++) mine.push(await buy('mallory', 1, 'm' + i));
  await assert.rejects(buy('mallory', 1, 'm3'), (e) => e.code === 'UNPAID_LIMIT' && /请先支付或取消/.test(e.message));
  assert.equal(await stock(), 7, '第 4 张没有扣库存');
  const bob = await buy('bob', 2, 'b1');
  assert.equal(bob.status, 'unpaid', '其他顾客照常下单');
  // 同一请求号重试仍返回原单，不受上限影响
  assert.equal((await buy('mallory', 1, 'm0'))._id, mine[0]._id);
  await finance.payOrder('mallory', { id: mine[0]._id });
  assert.equal((await buy('mallory', 1, 'm4')).status, 'unpaid', '付款后空出名额');
  await orders.cancelOrder('mallory', { id: mine[1]._id });
  assert.equal((await buy('mallory', 1, 'm5')).status, 'unpaid', '取消后空出名额');
  await assert.rejects(buy('mallory', 1, 'm6'), /请先支付或取消/);
});

test('P1-1 已过付款时限的未付款单不再占名额（等定时取消也不会卡住顾客）', async () => {
  for (let i = 0; i < 3; i++) await buy('mallory', 1, 'e' + i);
  clock += shop.UNPAID_TIMEOUT_MIN * 60e3 + 1;
  assert.equal((await buy('mallory', 1, 'e3')).status, 'unpaid');
});

test('P1-1 规格单笔上限：默认 MAX_QTY_PER_SKU，规格自带 maxPerOrder 优先；0 为不限', async () => {
  assert.equal(shop.MAX_QTY_PER_SKU, 10);
  await put('products', 'p', {
    ...(await read('products', 'p')),
    skus: [
      { id: 's', name: '单个', price: 1200, stock: 50, dailyStock: 50 },
      { id: 's2', name: '双拼', price: 2000, stock: 50, maxPerOrder: 2 },
    ],
  });
  await assert.rejects(buy('alice', 11, 'q1'), (e) => e.code === 'QTY_LIMIT' && /每单最多买 10 份/.test(e.message));
  await assert.rejects(orders.checkoutQuote('alice', P(3, 's2')), /每单最多买 2 份/);
  assert.equal((await buy('alice', 10, 'q2')).items[0].qty, 10);
  shop.MAX_QTY_PER_SKU = 0;
  assert.equal((await buy('bob', 30, 'q3')).items[0].qty, 30);
  assert.equal(await stock(), 10);
});

test('P1-1 团购商品同样受单笔上限（团购商品 maxPerOrder 优先）', async () => {
  await put('groups', 'g', {
    title: '周末团',
    startAt: clock - 1,
    endAt: clock + 3600e3,
    closed: false,
    joined: 0,
    allowedFulfillments: ['express'],
    items: [
      { productId: 'p', skuId: 's', name: '可颂', skuName: '单个', price: 1000, stock: 100, sold: 0, maxPerOrder: 3 },
    ],
  });
  mock.__state.openid = 'alice';
  const params = {
    source: 'group',
    mode: 'takeout',
    fulfillment: 'express',
    groupId: 'g',
    items: [{ productId: 'p', skuId: 's', qty: 4 }],
  };
  await assert.rejects(orders.checkoutQuote('alice', params), /每单最多买 3 份/);
});

test('P1-1 店主保存商品/团购时可设 maxPerOrder，没传时沿用原值', async () => {
  await catalog.saveProduct({
    product: {
      _id: 'p',
      skus: [
        { id: 's', name: '单个', price: 1200, maxPerOrder: 4 },
        { id: 's2', name: '双拼', price: 2000 },
      ],
    },
  });
  let p = await read('products', 'p');
  assert.equal(p.skus[0].maxPerOrder, 4);
  await catalog.saveProduct({
    product: {
      _id: 'p',
      skus: [
        { id: 's', name: '单个', price: 1300 },
        { id: 's2', name: '双拼', price: 2000 },
      ],
    },
  });
  p = await read('products', 'p');
  assert.equal(p.skus[0].maxPerOrder, 4, '编辑页没传上限时不清掉');
  await assert.rejects(buy('alice', 5, 'cap'), /每单最多买 4 份/);
});

// ---------- P2-1 / P2-2 / P2-3 / P3-4 补货批次 ----------
test('X2/P2-1 补货时间在商品事务内取：先于补货提交的订单被顺延，不被覆盖；取消后不超过日产', async () => {
  const T = clock;
  clock = T + 5;
  const o = await buy('alice', 3, 'race');
  assert.equal(await stock(), 7);
  clock = T + 10; // 补货事务晚于订单提交
  const r = await catalog.restock();
  assert.equal(r.carried, 3);
  assert.equal(await stock(), 7, '订单 3 份从今天这一炉扣');
  assert.equal((await read('products', 'p')).skus[0].restockedAt, T + 10);
  clock = T + 20;
  await orders.cancelUnpaid(o._id, 'timeout');
  assert.equal(await stock(), 10, '取消返还后等于日产');
});

test('X3/P2-2 补货后改单加量：行内按批次记账，整行退款只返还改单新增的那份', async () => {
  const o = await buy('alice', 2, 'o');
  await finance.payOrder('alice', { id: o._id });
  assert.equal(await stock(), 8);
  clock += 3600e3;
  await catalog.restock();
  assert.equal(await stock(), 10);
  clock += 60e3;
  const c = await changes.createOrderChange('boss', {
    id: o._id,
    requestId: 'c1',
    items: [{ productId: 'p', skuId: 's', qty: 3 }],
  });
  mock.__state.openid = 'alice';
  await changes.payChange('alice', { id: c._id });
  assert.equal(await stock(), 9, '只新增 1 份从今天扣');
  const line = (await read('orders', o._id)).items[0];
  assert.deepEqual(
    line.reservations.map((b) => b.qty),
    [2, 1],
  );
  await finance.refundOrder('boss', {
    id: o._id,
    requestId: 'f1',
    items: [{ lineId: line.lineId, qty: 3 }],
    reason: 'x',
  });
  assert.equal(await stock(), 10, '旧批次 2 份不返还到今天');
});

test('P2-2 部分退款按先早后晚消耗批次：先退 1 份不返今天，再退 2 份返还新增那份', async () => {
  const o = await buy('alice', 2, 'o');
  await finance.payOrder('alice', { id: o._id });
  clock += 3600e3;
  await catalog.restock();
  clock += 60e3;
  const c = await changes.createOrderChange('boss', {
    id: o._id,
    requestId: 'c1',
    items: [{ productId: 'p', skuId: 's', qty: 3 }],
  });
  mock.__state.openid = 'alice';
  await changes.payChange('alice', { id: c._id });
  const line = (await read('orders', o._id)).items[0];
  await finance.refundOrder('boss', {
    id: o._id,
    requestId: 'f1',
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: 'x',
  });
  assert.equal(await stock(), 9);
  await finance.refundOrder('boss', {
    id: o._id,
    requestId: 'f2',
    items: [{ lineId: line.lineId, qty: 2 }],
    reason: 'x',
  });
  assert.equal(await stock(), 10);
});

test('P2-2 改单减量去掉最早的批次，撤销加量的改单按暂占批次返还', async () => {
  const o = await buy('alice', 2, 'o');
  await finance.payOrder('alice', { id: o._id });
  clock += 3600e3;
  await catalog.restock();
  clock += 60e3;
  const c = await changes.createOrderChange('boss', {
    id: o._id,
    requestId: 'c1',
    items: [{ productId: 'p', skuId: 's', qty: 4 }],
  });
  assert.equal(c.status, 'awaiting_payment');
  assert.equal(await stock(), 8);
  await changes.cancelOrderChange('boss', { id: c._id });
  assert.equal(await stock(), 10, '撤销后返还暂占的 2 份');
  const d = await changes.createOrderChange('boss', {
    id: o._id,
    requestId: 'c2',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  assert.equal(d.status, 'applied');
  assert.equal(await stock(), 10, '减掉的是补货前的旧批次，不返今天');
});

test('P2-3 自动补货受预算约束：超时停下记 pending，下一轮续补，补完和顺延完才标记 done', async () => {
  for (let i = 0; i < 25; i++)
    await put('products', 'm' + String(i).padStart(2, '0'), {
      name: '面包' + i,
      onSale: true,
      pickup: true,
      skus: [{ id: 'x', name: '原味', price: 900, stock: 0, dailyStock: 5 }],
    });
  await put('settings', 'shop', { autoRestockTime: '00:00' });
  const o = await buy('alice', 2, 'u'); // 补货前的未付款单
  clock += 60e3;
  const tick = Date.now,
    deadline = clock + 3e3;
  Date.now = () => (clock += 250); // 每读一次时钟过 0.25 秒：补到一半时预算用完
  const first = await catalog.autoRestock({ deadline });
  Date.now = tick;
  assert.equal(first.partial, true);
  let state = await read('counters', 'auto-restock');
  assert.equal(state.done, false);
  assert.ok(state.pending.length > 0 && state.pending.length < 26);
  clock += 120e3;
  const second = await catalog.autoRestock({ deadline: clock + 50e3 });
  assert.ok(!second.partial);
  state = await read('counters', 'auto-restock');
  assert.equal(state.done, true);
  assert.deepEqual(state.pending, []);
  for (let i = 0; i < 25; i++)
    assert.equal((await read('products', 'm' + String(i).padStart(2, '0'))).skus[0].stock, 5);
  assert.equal(await stock(), 8, '未付款单 2 份顺延到今天');
  assert.equal((await read('orders', o._id)).items[0].reservedAt, (await read('products', 'p')).skus[0].restockedAt);
  clock += 120e3;
  assert.equal(await catalog.autoRestock({ deadline: clock + 50e3 }), null, '补完后当天不再补');
  assert.equal(await stock(), 8, '不会重补把卖掉的加回去');
});

test('P2-3 补货进行中（租约未到期）另一轮不重复补；被杀后租约过期由下一轮续跑', async () => {
  await put('settings', 'shop', { autoRestockTime: '00:00' });
  await put('counters', 'auto-restock', {
    date: common.cnDate(),
    pending: ['p'],
    failed: [],
    retries: 0,
    times: {},
    done: false,
    leaseUntil: clock + 60e3,
  });
  await put('products', 'p', {
    ...(await read('products', 'p')),
    skus: [{ id: 's', name: '单个', price: 1200, stock: 3, dailyStock: 10 }],
  });
  assert.equal(await catalog.autoRestock({ deadline: clock + 50e3 }), null);
  assert.equal(await stock(), 3);
  clock += 70e3;
  assert.equal((await catalog.autoRestock({ deadline: clock + 50e3 })).products, 1);
  assert.equal(await stock(), 10);
});

test('P3-4 顺延分页读全：超过一页（100 单）的未付款单全部顺延', async () => {
  shop.UNPAID_ORDER_LIMIT = 0;
  await put('products', 'p', {
    ...(await read('products', 'p')),
    skus: [{ id: 's', name: '单个', price: 1200, stock: 500, dailyStock: 500 }],
  });
  for (let i = 0; i < 130; i++)
    await put('orders', 'U' + String(i).padStart(3, '0'), {
      openid: 'x',
      status: 'unpaid',
      source: 'menu',
      fulfillment: 'pickup',
      createdAt: clock - 1000 + i,
      items: [
        { productId: 'p', skuId: 's', qty: 1, lineId: 'p:s', inventorySource: 'product', reservedAt: clock - 1000 + i },
      ],
    });
  clock += 60e3;
  const r = await catalog.restock();
  assert.equal(r.carried, 130);
  assert.equal(await stock(), 370);
});

// ---------- P2-4 第三方错误码白名单 ----------
test('P2-4 快递100/京东秒送：只有官方码表里明确拒绝的码算确定失败，500/699/-1/未知码一律不确定转人工', async () => {
  const http = require('../../cloudfunctions/api/lib/integrations/http');
  const k100 = require('../../cloudfunctions/api/lib/integrations/kuaidi100');
  const dada = require('../../cloudfunctions/api/lib/integrations/dada');
  const real = { form: http.postForm, json: http.postJSON };
  const config = {
    key: 'k',
    secret: 's',
    printerId: 'p',
    sender: { name: '店', phone: '13800000000', address: '店址' },
    carriers: [{ code: 'zhongtong' }],
    appKey: 'a',
    appSecret: 'b',
    sourceId: '1',
    environment: 'sandbox',
    shopNo: 'x',
  };
  const shipment = {
    carrier: 'zhongtong',
    businessId: 'B1',
    receiver: { name: '顾客', phone: '13900000000', province: '省', city: '市', district: '区', detail: '路' },
    items: [{ name: '可颂', qty: 1 }],
    weightKg: 1,
    orderIds: ['O1'],
    quoteId: 'Q1',
  };
  try {
    const k100Cases = [
      [500, true],
      [699, true],
      [697, true],
      [501, true],
      [-1, true],
      [12345, true],
      [400, false],
      [503, false],
      [602, false],
      [610, false],
    ];
    for (const [code, uncertain] of k100Cases) {
      http.postForm = async () => ({ success: false, code, message: 'x' });
      await assert.rejects(
        k100.create(config, shipment),
        (e) => e.uncertain === uncertain && e.providerCode === code,
        '快递100 ' + code,
      );
    }
    for (const [code, uncertain] of [
      [500, true],
      [-1, true],
      [2012, true],
      [8888, true],
      [2003, false],
      [2004, false],
      [2044, false],
    ]) {
      http.postJSON = async () => ({ status: 'fail', code, msg: 'x' });
      await assert.rejects(dada.create(config, shipment), (e) => e.uncertain === uncertain, '京东秒送 ' + code);
    }
  } finally {
    http.postForm = real.form;
    http.postJSON = real.json;
  }
});

// ---------- P2-5 / P3-9 团购热点写与参团人数 ----------
async function groupSetup() {
  await put('groups', 'g', {
    title: '周末团',
    startAt: clock - 1,
    endAt: clock + 3600e3,
    closed: false,
    joined: 0,
    allowedFulfillments: ['pickup'],
    pickupStartAt: clock,
    pickupEndAt: clock + 86400e3,
    items: [{ productId: 'p', skuId: 's', name: '可颂', skuName: '单个', price: 1000, stock: 100, sold: 0 }],
  });
}
async function joinGroup(who, qty, requestId) {
  mock.__state.openid = who;
  const params = {
    source: 'group',
    mode: 'takeout',
    fulfillment: 'pickup',
    groupId: 'g',
    items: [{ productId: 'p', skuId: 's', qty }],
  };
  const q = await orders.checkoutQuote(who, params);
  return orders.createOrder(who, { ...params, quoteToken: q.quoteToken, requestId });
}
test('P2-5 团购下单对团文档只写一次（库存与参团人数合并）；冲突重试 5 次', async () => {
  await groupSetup();
  const db = mock.database(),
    realTx = db.runTransaction;
  let groupWrites = 0;
  db.runTransaction = (fn) =>
    realTx.call(db, (tx) =>
      fn({
        collection: (n) => {
          const c = tx.collection(n);
          return n !== 'groups'
            ? c
            : {
                ...c,
                doc: (id) => {
                  const d = c.doc(id);
                  return {
                    ...d,
                    update: (arg) => {
                      groupWrites++;
                      return d.update(arg);
                    },
                  };
                },
              };
        },
      }),
    );
  try {
    await joinGroup('alice', 2, 'g1');
  } finally {
    db.runTransaction = realTx;
  }
  assert.equal(groupWrites, 1);
  const g = await read('groups', 'g');
  assert.equal(g.joined, 1);
  assert.equal(g.items[0].sold, 2);
  let n = 0;
  const model = require('../../cloudfunctions/api/lib/order-model');
  await assert.rejects(
    model.withTxRetry(
      async () => {
        n++;
        throw { errCode: -502001 };
      },
      { waitMs: 0 },
    ),
    (e) => e.code === 'BUSY',
  );
  assert.equal(n, 5);
});

test('P3-9 团购整单退款减参团人数；部分退款不减；超时取消照常减', async () => {
  await groupSetup();
  const a = await joinGroup('alice', 2, 'a');
  const b = await joinGroup('bob', 1, 'b');
  const c = await joinGroup('mallory', 1, 'c');
  assert.equal((await read('groups', 'g')).joined, 3);
  await finance.payOrder('alice', { id: a._id });
  await finance.payOrder('bob', { id: b._id });
  const line = (await read('orders', a._id)).items[0];
  await finance.refundOrder('boss', {
    id: a._id,
    requestId: 'fa1',
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: 'x',
  });
  assert.equal((await read('groups', 'g')).joined, 3, '部分退款不减人数');
  await finance.refundOrder('boss', {
    id: a._id,
    requestId: 'fa2',
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: 'x',
  });
  assert.equal((await read('groups', 'g')).joined, 2, '退完减 1');
  const bl = (await read('orders', b._id)).items[0];
  await finance.refundOrder('boss', {
    id: b._id,
    requestId: 'fb',
    items: [{ lineId: bl.lineId, qty: 1 }],
    reason: 'x',
  });
  assert.equal((await read('groups', 'g')).joined, 1);
  await orders.cancelUnpaid(c._id, 'timeout');
  const g = await read('groups', 'g');
  assert.equal(g.joined, 0);
  assert.equal(g.items[0].sold, 0);
});

// ---------- P3-2 / P3-3 队头卡死与失败写库 ----------
test('P3-2 自动确认收货：100 张带资金锁的单推迟重查，不再堵住后面的单', async () => {
  const old = clock - 11 * 86400e3;
  for (let i = 0; i < 100; i++)
    await put('orders', 'L' + String(i).padStart(3, '0'), {
      openid: 'x',
      status: 'shipped',
      shippedAt: old,
      pendingRefundId: 'r' + i,
      items: [],
    });
  await put('orders', 'Z999', { openid: 'x', status: 'shipped', shippedAt: old + 1, items: [] });
  assert.equal(await orders.expireJob({}).then((r) => r.autoCompleted), 0);
  assert.ok((await read('orders', 'L000')).autoCompleteCheckAt > clock);
  assert.equal((await orders.expireJob({})).autoCompleted, 1, '第二轮轮到后面的单');
  assert.equal((await read('orders', 'Z999')).status, 'completed');
});

test('P3-2/P3-3 已补款改单生效失败：写入 errors 并推迟重查，不一直占队头', async () => {
  for (let i = 0; i < 20; i++)
    await put('order_changes', 'C' + String(i).padStart(2, '0'), {
      status: 'paid',
      orderId: 'missing' + i,
      createdAt: clock - 1000 + i,
      oldVersion: 0,
    });
  await put('orders', 'okorder', { openid: 'x', status: 'paid', items: [], pendingChangeId: 'C99', version: 0 });
  await put('order_changes', 'C99', {
    status: 'paid',
    orderId: 'okorder',
    createdAt: clock,
    oldVersion: 0,
    returnedItems: [],
    openid: 'x',
    nextBill: {
      items: [{ productId: 'p', skuId: 's', qty: 1, price: 1200 }],
      goodsAmount: 1200,
      discountAmount: 0,
      total: 1200,
    },
    oldGoodsNet: 1200,
  });
  await changes.maintenance({});
  const failed = await read('order_changes', 'C00');
  assert.ok(failed.nextCheckAt > clock);
  assert.match(failed.commitError, /版本不一致/);
  assert.ok(Object.values(mock.__store().errors || {}).some((e) => e.scope === 'change-commit' && e.refId === 'C00'));
  await changes.maintenance({});
  assert.equal((await read('order_changes', 'C99')).status, 'applied');
});

test('P3-3 补货单个商品失败写入 errors，店主可查', async () => {
  const netErr = Object.assign(new Error('request timeout'), { errCode: -501001 });
  await put('products', 'q', {
    name: '贝果',
    onSale: true,
    pickup: true,
    skus: [{ id: 'x', name: '原味', price: 900, stock: 1, dailyStock: 6 }],
  });
  mock.__state.getHook = (coll, id) => (coll === 'products' && id === 'q' ? netErr : null);
  try {
    await catalog.restock();
  } finally {
    mock.__state.getHook = null;
  }
  assert.ok(Object.values(mock.__store().errors || {}).some((e) => e.scope === 'restock-product' && e.refId === 'q'));
});

// ---------- P3-7 / P3-8 ----------
test('P3-7 编辑团购没传 closed 时沿用原值（已截团不会被重新打开）；closeGroup 检查团存在', async () => {
  await put('groups', 'g', {
    title: '周末团',
    startAt: clock - 1,
    endAt: clock + 3600e3,
    closed: true,
    joined: 0,
    allowedFulfillments: ['express'],
    items: [{ productId: 'p', skuId: 's', name: '可颂', skuName: '单个', price: 1000, stock: 100, sold: 0 }],
  });
  await catalog.saveGroup({
    group: {
      _id: 'g',
      title: '改名团',
      startAt: clock - 1,
      endAt: clock + 3600e3,
      items: [{ productId: 'p', skuId: 's', price: 900 }],
    },
  });
  const g = await read('groups', 'g');
  assert.equal(g.closed, true);
  assert.equal(g.title, '改名团');
  await catalog.saveGroup({
    group: {
      _id: 'g',
      title: '改名团',
      startAt: clock - 1,
      endAt: clock + 3600e3,
      closed: false,
      items: [{ productId: 'p', skuId: 's', price: 900 }],
    },
  });
  assert.equal((await read('groups', 'g')).closed, false, '明确传 false 才重新打开');
  await assert.rejects(catalog.closeGroup({ id: 'nope' }), /团不存在/);
  assert.equal(mock.__store().groups.nope, undefined);
});

test('P3-8 自取时间填了非法值被拒；不填按“尽快”照常下单', async () => {
  await assert.rejects(buy('alice', 1, 't1', 's', { pickupTime: '25:99' }), /有效的取货时间/);
  await assert.rejects(buy('alice', 1, 't2', 's', { pickupTime: 'abc' }), /有效的取货时间/);
  const o = await buy('alice', 1, 't3');
  assert.equal(o.pickupTime, '');
});

test('O14 改单必须带预览报价凭证：缺失或过期的凭证都不改单、不占库存', async () => {
  const o = await buy('alice', 2, 'o');
  await finance.payOrder('alice', { id: o._id });
  await assert.rejects(
    rawCreateChange('boss', { id: o._id, requestId: 'n1', items: [{ productId: 'p', skuId: 's', qty: 3 }] }),
    /请先预览/,
  );
  await assert.rejects(
    rawCreateChange('boss', {
      id: o._id,
      requestId: 'n2',
      quoteToken: 'x'.repeat(64),
      items: [{ productId: 'p', skuId: 's', qty: 3 }],
    }),
    /报价已变化/,
  );
  const after = await common.getDoc('orders', o._id);
  assert.ok(!after.pendingChangeId);
  const { quoteToken } = await changes.previewOrderChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 3 }],
  });
  clock += 20e3; // 预览后过一会儿再确认：加量行的占用时间变了，但金额商品没变，凭证仍有效
  const c = await rawCreateChange('boss', {
    id: o._id,
    requestId: 'n3',
    quoteToken,
    items: [{ productId: 'p', skuId: 's', qty: 3 }],
  });
  assert.equal(c.difference > 0, true);
});

test('O19 团内商品或规格被归档后仍能改团（改截团时间、说明），已售量不丢；新加入的归档品仍被拒', async () => {
  await put('products', 'old', {
    name: '老面包',
    onSale: false,
    archived: true,
    categoryId: 'c1',
    skus: [{ id: 'x', name: '原味', price: 800, archived: true }],
  });
  await put('groups', 'g', {
    title: '周末团',
    startAt: clock - 1,
    endAt: clock + 3600e3,
    joined: 3,
    allowedFulfillments: ['express'],
    items: [
      {
        productId: 'old',
        skuId: 'x',
        name: '老面包',
        skuName: '原味',
        image: 'img',
        categoryId: 'c1',
        categoryName: '面包',
        price: 700,
        originPrice: 800,
        stock: 20,
        sold: 3,
      },
      { productId: 'p', skuId: 's', name: '可颂', skuName: '单个', price: 1000, stock: 10, sold: 0 },
    ],
  });
  // 店员在“已有商品被归档”的团里只改截团时间
  await catalog.saveGroup({
    group: {
      _id: 'g',
      title: '周末团',
      startAt: clock - 1,
      endAt: clock + 7200e3,
      description: '延长一小时',
      items: [
        { productId: 'old', skuId: 'x', price: 700, stock: 20 },
        { productId: 'p', skuId: 's', price: 1000, stock: 10 },
      ],
    },
  });
  const g = await read('groups', 'g');
  assert.equal(g.endAt, clock + 7200e3);
  const kept = g.items.find((i) => i.productId === 'old');
  assert.equal(kept.sold, 3);
  assert.equal(kept.name, '老面包');
  assert.equal(kept.image, 'img');
  assert.equal(kept.originPrice, 800);
  assert.equal(kept.categoryName, '面包');
  // 新团或新加入的归档品照样拒绝
  await put('products', 'gone', { name: '下架品', archived: true, skus: [{ id: 'y', name: '原味', price: 500 }] });
  await assert.rejects(
    catalog.saveGroup({
      group: {
        _id: 'g',
        title: '周末团',
        startAt: clock - 1,
        endAt: clock + 7200e3,
        items: [
          { productId: 'old', skuId: 'x', price: 700 },
          { productId: 'p', skuId: 's', price: 1000 },
          { productId: 'gone', skuId: 'y', price: 400 },
        ],
      },
    }),
    /已被归档/,
  );
  await assert.rejects(
    catalog.saveGroup({
      group: {
        title: '新团',
        startAt: clock,
        endAt: clock + 3600e3,
        items: [{ productId: 'old', skuId: 'x', price: 700 }],
      },
    }),
    /已被归档/,
  );
  // 原商品还在、只有规格被归档：同样沿用快照
  await put('products', 'p', {
    ...(await read('products', 'p')),
    skus: [{ id: 's', name: '单个', price: 1200, archived: true }],
  });
  await catalog.saveGroup({
    group: {
      _id: 'g',
      title: '周末团2',
      startAt: clock - 1,
      endAt: clock + 7200e3,
      items: [
        { productId: 'old', skuId: 'x', price: 700 },
        { productId: 'p', skuId: 's', price: 900 },
      ],
    },
  });
  assert.equal((await read('groups', 'g')).items.find((i) => i.productId === 'p').price, 900);
});

test('O16 自取时间存完整时间戳；跨午夜营业时段内可约次日凌晨，其余仍只约今天且在营业时段内', () => {
  const rules = require('../../cloudfunctions/api/lib/rules');
  const at = (d, hm) => Date.parse(`2027-01-0${d}T${hm}:00+08:00`); // 4 日周一，5 日周二
  // 普通营业：今天 12:00 约 18:30 → 当天 18:30 的时间戳
  assert.deepEqual(rules.pickupPlan({}, '18:30', at(4, '12:00')), { problem: '', at: at(4, '18:30') });
  assert.match(rules.pickupPlan({}, '00:10', at(4, '23:55')).problem, /只能预约今天/);
  // 周一 18:00–02:00 跨午夜营业：23:30 约 01:00 → 周二 01:00；约 03:00 超出营业仍拒
  const night = {
    scheduleEnabled: true,
    openingHours: [
      { day: 1, slots: [{ start: '18:00', end: '02:00' }] },
      { day: 2, slots: [{ start: '18:00', end: '02:00' }] },
    ],
  };
  assert.deepEqual(rules.pickupPlan(night, '01:00', at(4, '23:30')), { problem: '', at: at(5, '01:00') });
  assert.notEqual(rules.pickupPlan(night, '03:00', at(4, '23:30')).problem, '');
  // 已过零点、仍在前一天的跨午夜时段：00:30 约 01:30 是今天（周二）凌晨，按周一时段放行
  assert.deepEqual(rules.pickupPlan(night, '01:30', at(5, '00:30')), { problem: '', at: at(5, '01:30') });
  // 没有跨午夜时段时，不接受次日预约
  const day = { scheduleEnabled: true, openingHours: [{ day: 1, slots: [{ start: '10:00', end: '23:59' }] }] };
  assert.match(rules.pickupPlan(day, '00:10', at(4, '23:55')).problem, /只能预约今天/);
});

test('O16 下单时存 pickupAt 时间戳', async () => {
  const o = await buy('alice', 1, 'pt', 's', { pickupTime: '23:30' });
  assert.equal(o.pickupTime, '23:30');
  assert.equal(o.pickupAt, common.cnDayStart(clock) + (23 * 60 + 30) * 60e3);
  assert.equal((await buy('bob', 1, 'pt2')).pickupAt, 0, '不选时间即“尽快”');
});

test('不带请求号下单时随机单号撞上已有单：换号重下，不把已有的（别人的）单当成本次结果', async () => {
  const crypto = require('crypto');
  const real = crypto.randomInt;
  let n = 0;
  crypto.randomInt = (a, b) => (n++ < 2 ? 123456 : real(a, b)); // 前两次生成同一个号
  try {
    mock.__state.openid = 'alice';
    const q = await orders.checkoutQuote('alice', P(1));
    const first = await orders.createOrder('alice', { ...P(1), quoteToken: q.quoteToken });
    mock.__state.openid = 'bob';
    const q2 = await orders.checkoutQuote('bob', P(1));
    const second = await orders.createOrder('bob', { ...P(1), quoteToken: q2.quoteToken });
    assert.notEqual(second._id, first._id);
    assert.equal((await read('orders', second._id)).openid, 'bob');
    assert.equal(await stock(), 8, '两单各扣一份');
  } finally {
    crypto.randomInt = real;
  }
});
