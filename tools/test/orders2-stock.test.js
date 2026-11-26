// 第二轮订单评审（RO3/RO6/RO7/RO8/RO12/RO16/RO17/RO19/RO20/RC4/RC5）：内存数据库与虚拟时钟，不产生真实支付。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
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
const model = require('../../cloudfunctions/api/lib/order-model');
const rules = require('../../cloudfunctions/api/lib/rules');
const catalog = require('../../cloudfunctions/api/lib/catalog');
const orders = require('../../cloudfunctions/api/lib/orders');
const finance = require('../../cloudfunctions/api/lib/finance');
const changes = require('../../cloudfunctions/api/lib/changes');
const rawCreateChange = changes.createOrderChange; // O14：改单必须带预览报价凭证，测试按前端流程先预览再提交
const previewToken = async (op, p) => (await changes.previewOrderChange(op, p).catch(() => ({}))).quoteToken || '';
changes.createOrderChange = async (op, p = {}) =>
  rawCreateChange(op, p.quoteToken !== undefined ? p : { ...p, quoteToken: await previewToken(op, p) });
const api = require('../../cloudfunctions/api/index');
const LIB = path.join(__dirname, '../../cloudfunctions/api/lib');
const db = mock.database();
const real = {
  now: Date.now,
  MCH_ID: shop.MCH_ID,
  MOCK_PAY: shop.MOCK_PAY,
  runTransaction: db.runTransaction,
  quoteSign: common.quoteSign,
  quoteVerify: common.quoteVerify,
};
let clock;
const put = (coll, id, data) => common.C(coll).doc(id).set({ data });
const read = async (coll, id) => (await common.C(coll).doc(id).get()).data;
const stock = async (sku = 's') => (await read('products', 'p')).skus.find((s) => s.id === sku).stock;
const P = (qty, sku = 's') => ({
  source: 'menu',
  mode: 'takeout',
  fulfillment: 'pickup',
  items: [{ productId: 'p', skuId: sku, qty }],
});
async function buy(who, qty, requestId, sku) {
  mock.__state.openid = who;
  const q = await orders.checkoutQuote(who, P(qty, sku));
  return orders.createOrder(who, { ...P(qty, sku), quoteToken: q.quoteToken, requestId });
}
/** RO6：包装内存 SDK 的事务，在提交前抛出平台写冲突（前 n 次），模拟热点文档并发。 */
function conflictFirst(n) {
  let left = n,
    attempts = 0;
  db.runTransaction = (fn) =>
    real.runTransaction.call(db, async (tx) => {
      attempts++;
      const r = await fn(tx);
      if (left > 0) {
        left--;
        throw Object.assign(new Error('DATABASE_TRANSACTION_CONFLICT: write conflict'), { errCode: -502001 });
      }
      return r;
    });
  return () => attempts;
}

test.beforeEach(async () => {
  mock.__reset();
  clock = 1800000000000;
  Date.now = () => clock;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  for (const u of ['alice', 'bob']) await put('users', u, { role: 'customer' });
  await put('counters', 'timer', { at: clock });
  await put('settings', 'shop', {});
  await put('products', 'p', {
    name: '可颂',
    onSale: true,
    dinein: true,
    pickup: true,
    categoryId: 'c1',
    skus: [
      { id: 's', name: '单个', price: 1200, stock: 5, dailyStock: 10 },
      { id: 's2', name: '双拼', price: 2000, stock: 10, dailyStock: 10 },
    ],
  });
  await put('categories', 'c1', { name: '面包' });
});
test.afterEach(() => {
  Date.now = real.now;
  shop.MCH_ID = real.MCH_ID;
  shop.MOCK_PAY = real.MOCK_PAY;
  db.runTransaction = real.runTransaction;
  common.quoteSign = real.quoteSign;
  common.quoteVerify = real.quoteVerify;
});

test('RO3 复现脚本：补货前未付款单补货后付款，不再超卖（日产10份只卖10份）', async () => {
  const a = await buy('alice', 5, 'a'); // 剩 5 全部被未付款单占用
  clock += 60e3;
  const r = await catalog.restock();
  assert.equal(r.carried, 5);
  assert.equal(await stock(), 5, '补货 10 份，其中 5 份顺延给未付款单');
  clock += 60e3;
  await finance.payOrder('alice', { id: a._id });
  assert.equal((await read('orders', a._id)).status, 'paid');
  await assert.rejects(buy('bob', 10, 'b'), /只剩 5 份/);
  const b = await buy('bob', 5, 'b2');
  await finance.payOrder('bob', { id: b._id });
  assert.equal(await stock(), 0, '今天共承诺 10 份');
  assert.equal((await read('orders', a._id)).items[0].reservedAt, (await read('products', 'p')).skus[0].restockedAt);
});

test('RO3 顺延的未付款单超时取消照常返还；补货前已付款单退款不叠加；重复补货不重复扣', async () => {
  const paid = await buy('alice', 2, 'paid');
  await finance.payOrder('alice', { id: paid._id });
  const unpaid = await buy('bob', 3, 'unpaid');
  clock += 60e3;
  await catalog.restock();
  assert.equal(await stock(), 7);
  clock += 60e3;
  await catalog.restock();
  assert.equal(await stock(), 7, '第二次补货重新顺延同一占用，不叠加扣减');
  await orders.cancelUnpaid(unpaid._id, 'timeout');
  assert.equal(await stock(), 10);
  const line = (await read('orders', paid._id)).items[0];
  await finance.refundOrder('boss', {
    id: paid._id,
    items: [{ lineId: line.lineId, qty: 2 }],
    reason: '不要了',
    requestId: 'f1',
  });
  assert.equal(await stock(), 10, '补货前已付款的属于旧批次');
});

test('RO3 待补款改单的暂占也顺延；撤销改单时返还到今天', async () => {
  const o = await buy('alice', 1, 'o');
  await finance.payOrder('alice', { id: o._id });
  clock += 60e3;
  const c = await changes.createOrderChange('boss', {
    id: o._id,
    requestId: 'c1',
    items: [
      { productId: 'p', skuId: 's', qty: 1 },
      { productId: 'p', skuId: 's2', qty: 2 },
    ],
  });
  assert.equal(c.status, 'awaiting_payment');
  assert.equal(await stock('s2'), 8);
  clock += 60e3;
  const r = await catalog.restock();
  assert.equal(r.carried, 2);
  assert.equal(await stock('s2'), 8, '暂占 2 份从今天扣');
  await changes.cancelOrderChange('boss', { id: c._id });
  assert.equal(await stock('s2'), 10, '撤销后返还到今天');
});

test('RO7 复现脚本：补货后改单新增的商品退款时返还今天库存', async () => {
  const o = await buy('alice', 1, 'r');
  await finance.payOrder('alice', { id: o._id });
  clock += 3600e3;
  await catalog.restock();
  clock += 60e3;
  const c = await changes.createOrderChange('boss', {
    id: o._id,
    requestId: 'c1',
    items: [
      { productId: 'p', skuId: 's', qty: 1 },
      { productId: 'p', skuId: 's2', qty: 1 },
    ],
  });
  mock.__state.openid = 'alice';
  await changes.payChange('alice', { id: c._id });
  assert.equal(await stock('s2'), 9);
  const cur = await read('orders', o._id),
    line = cur.items.find((l) => l.skuId === 's2');
  assert.ok(line.reservedAt > (await read('products', 'p')).skus[1].restockedAt, '改单新增行记录自己的占用时间');
  await finance.refundOrder('boss', {
    id: o._id,
    requestId: 'f1',
    items: [{ lineId: line.lineId, qty: 1 }],
    reason: 'test',
  });
  assert.equal(await stock('s2'), 10);
  const old = cur.items.find((l) => l.skuId === 's');
  await finance.refundOrder('boss', {
    id: o._id,
    requestId: 'f2',
    items: [{ lineId: old.lineId, qty: 1 }],
    reason: 'test',
  });
  assert.equal(await stock('s'), 10, '原行在补货前占用，退款不叠加');
});

test('RO16 自动补货单个商品失败不影响其他商品，失败项当天重试并在商品页提示', async () => {
  await put('products', 'q', {
    name: '贝果',
    onSale: true,
    pickup: true,
    skus: [{ id: 'x', name: '原味', price: 900, stock: 1, dailyStock: 6 }],
  });
  await put('settings', 'shop', { autoRestockTime: '00:00' });
  const netErr = Object.assign(new Error('request timeout'), { errCode: -501001 });
  mock.__state.getHook = (coll, id) => (coll === 'products' && id === 'q' ? netErr : null);
  const r = await catalog.autoRestock();
  assert.deepEqual(r.failed, ['q']);
  assert.equal(await stock(), 10);
  assert.match((await catalog.adminProducts()).restockWarning, /1个商品自动补货未成功/);
  mock.__state.getHook = null;
  clock += 120e3;
  const again = await catalog.autoRestock();
  assert.equal(again.products, 1);
  assert.equal((await read('products', 'q')).skus[0].stock, 6);
  assert.equal(await stock(), 10, '已补成功的商品不再重复补');
  assert.equal((await catalog.adminProducts()).restockWarning, '');
  assert.equal(await catalog.autoRestock(), null, '没有失败项后当天不再补');
});

test('RO19 同一请求号重试先返回已建订单，即使此时已打烊', async () => {
  const o = await buy('alice', 1, 'same');
  await put('settings', 'shop', { temporarilyClosed: true, pauseReason: '今天休息' });
  const again = await orders.createOrder('alice', { ...P(1), requestId: 'same' });
  assert.equal(again._id, o._id);
  assert.equal(await stock(), 4, '不重复占库存');
  await assert.rejects(orders.createOrder('alice', { ...P(2), requestId: 'same' }), /内容不一致/);
  await assert.rejects(orders.createOrder('bob', { ...P(1), requestId: 'new' }), /今天休息/);
});

test('RO20 自取时间只约当天且在营业时段内', () => {
  const at = (hm) => Date.parse(`2027-01-04T${hm}:00+08:00`); // 周一
  assert.equal(rules.pickupTimeProblem({}, '00:10', at('23:55')), '自取只能预约今天的时间，过了零点请明天再下单');
  assert.equal(rules.pickupTimeProblem({}, '09:00', at('12:00')), '这个时间已经过了，换个晚一点的时间吧');
  assert.equal(rules.pickupTimeProblem({}, '11:55', at('12:00')), '', '10分钟内宽限');
  const s = { scheduleEnabled: true, openingHours: [{ day: 1, slots: [{ start: '10:00', end: '19:00' }] }] };
  assert.equal(rules.pickupTimeProblem(s, '18:30', at('12:00')), '');
  assert.match(rules.pickupTimeProblem(s, '20:00', at('12:00')), /营业时间/);
  assert.match(rules.pickupTimeProblem(s, 'xx', at('12:00')), /有效/);
});

test('RO17 报价只读不开事务；分类名由商品快照读出', async () => {
  const attempts = conflictFirst(0);
  const q = await orders.checkoutQuote('alice', P(1));
  assert.equal(attempts(), 0);
  assert.ok(q.quoteToken);
  const o = await orders.createOrder('alice', { ...P(1), quoteToken: q.quoteToken, requestId: 'cat' });
  assert.equal(o.items[0].categoryName, '面包');
});

test('RO6 事务写冲突：下单自动重试且只扣一次库存；持续冲突返回 BUSY 可重试提示，原请求号重提即幂等', async () => {
  mock.__state.openid = 'alice';
  const q = await orders.checkoutQuote('alice', P(2));
  const attempts = conflictFirst(1);
  const o = await orders.createOrder('alice', { ...P(2), quoteToken: q.quoteToken, requestId: 'hot' });
  assert.equal(attempts(), 2, '冲突一次后重试成功');
  assert.equal(await stock(), 3);
  conflictFirst(5);
  const r = await api.main(
    {
      action: 'createOrder',
      ...P(1),
      quoteToken: (await orders.checkoutQuote('alice', P(1))).quoteToken,
      requestId: 'hot2',
    },
    {},
  );
  assert.equal(r.ok, false);
  assert.equal(r.code, 'BUSY');
  assert.match(r.msg, /再点一次/);
  assert.equal(await stock(), 3, '冲突失败不扣库存');
  db.runTransaction = real.runTransaction;
  const again = await orders.createOrder('alice', {
    ...P(1),
    quoteToken: (await orders.checkoutQuote('alice', P(1))).quoteToken,
    requestId: 'hot2',
  });
  assert.equal(again.status, 'unpaid');
  assert.equal(await stock(), 2);
  assert.equal((await orders.createOrder('alice', { ...P(2), requestId: 'hot' }))._id, o._id);
});

test('RO6 两单抢最后 1 份：并发提交只成功一单，另一单提示卖完', async () => {
  await put('products', 'p', {
    name: '可颂',
    onSale: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 1 }],
  });
  const qa = await orders.checkoutQuote('alice', P(1)),
    qb = await orders.checkoutQuote('bob', P(1));
  conflictFirst(1);
  const rs = await Promise.allSettled([
    orders.createOrder('alice', { ...P(1), quoteToken: qa.quoteToken, requestId: 'x' }),
    orders.createOrder('bob', { ...P(1), quoteToken: qb.quoteToken, requestId: 'y' }),
  ]);
  assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(rs.find((r) => r.status === 'rejected').reason.message, /卖完|只剩/);
  assert.equal(await stock(), 0);
});

test('RO8 common.quoteSign 存在时用 HMAC 签名：按公开金额自算的 sha256 凭证被拒，凭证绑定顾客', async () => {
  const crypto = require('crypto');
  common.quoteSign = (s) => crypto.createHmac('sha256', 'server-secret').update(s).digest('hex');
  common.quoteVerify = (s, sig) => common.quoteSign(s) === sig;
  mock.__state.openid = 'alice';
  const canonical = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    groupId: '',
    items: [['p', 's', 2, 1200, 0, 2400]],
    goodsAmount: 2400,
    discountAmount: 0,
    shippingFee: 0,
    total: 2400,
    issuedAt: clock,
  };
  const forged =
    Buffer.from(String(clock)).toString('base64') +
    '.' +
    crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  await assert.rejects(
    orders.createOrder('alice', { ...P(2), quoteToken: forged, requestId: 'f' }),
    (e) => e.code === 'QUOTE_CHANGED',
  );
  const q = await orders.checkoutQuote('alice', P(2));
  await assert.rejects(
    orders.createOrder('bob', { ...P(2), quoteToken: q.quoteToken, requestId: 'b' }),
    (e) => e.code === 'QUOTE_CHANGED',
    '别人的报价凭证不能用',
  );
  assert.equal((await orders.createOrder('alice', { ...P(2), quoteToken: q.quoteToken, requestId: 'ok' })).total, 2400);
  clock += 11 * 60e3;
  await assert.rejects(
    orders.createOrder('alice', { ...P(1), quoteToken: q.quoteToken, requestId: 'late' }),
    (e) => e.code === 'QUOTE_CHANGED' && e.data.reason === 'expired',
  );
});

test('RC5 资金锁与来源/履约方式只有 order-model 一份实现，各锁字段都生效', () => {
  for (const f of ['orders.js', 'fulfillment.js', 'catalog.js', 'label-printing.js']) {
    const code = fs.readFileSync(path.join(LIB, f), 'utf8');
    assert.ok(!/(financialLock|pendingChangeId)\s*\|\|\s*o\.pending/.test(code), f + ' 不再自写资金锁判断');
    assert.ok(!/const (fulfillmentOf|sourceOf|hasFinancialLock)\s*=/.test(code), f + ' 不再自写来源/履约/锁判断');
  }
  for (const k of [...model.LOCK_FIELDS, ...model.LEGACY_LOCK_FIELDS])
    assert.equal(model.hasFinancialLock({ [k]: 'x' }), true, k);
  assert.equal(model.hasFinancialLock({ financialLock: false, pendingChangeId: '' }), false);
  const cases = [
    [{ type: 'mail' }, 'group', 'express'],
    [{ type: 'delivery' }, 'menu', 'courier'],
    [{ type: 'group' }, 'group', 'express'],
    [{ groupId: 'g', fulfillment: 'pickup' }, 'group', 'pickup'],
    [{ source: 'menu', fulfillment: 'local' }, 'menu', 'courier'],
    [{ mode: 'takeout' }, 'menu', 'pickup'],
    [{}, 'menu', 'dinein'],
  ];
  for (const [o, source, f] of cases) {
    const shape = orders.orderShape(o);
    assert.equal(shape.fulfillment, f, JSON.stringify(o));
    assert.equal(shape.mode, f === 'dinein' ? 'dinein' : 'takeout');
    if (!o.type || o.type !== 'mail') assert.equal(shape.source, source, JSON.stringify(o));
  }
  assert.deepEqual(model.statusAfterUnlock({ status: 'paid', shippedAt: 1, logisticsStatus: 'in_transit' }), {
    status: 'shipped',
  });
  assert.deepEqual(model.statusAfterUnlock({ status: 'paid', shippedAt: 1, financialLock: true }), {});
});

test('RC4 api 云函数模块之间没有循环依赖（含函数内 require）；fulfillment 不依赖 orders、事务读统一 txGet', () => {
  // fix/eng4：finance 拆成 lib/finance/ 子模块、库存与改单生效下沉到 stock / change-commit 后，循环归零。
  // 原先数 orders.js 里 require('./finance') 的次数；现在直接检查整张依赖图（不需要 madge，Node 16 兼容层也能跑）。
  const API = path.join(LIB, '..');
  const graph = new Map();
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) return e.name !== 'node_modules' && walk(f);
      if (!e.name.endsWith('.js')) return;
      const deps = [...fs.readFileSync(f, 'utf8').matchAll(/require\(\s*'(\.{1,2}\/[^']+)'\s*\)/g)].map((m) => {
        const t = path.resolve(path.dirname(f), m[1]);
        return fs.existsSync(t + '.js') ? t + '.js' : fs.existsSync(t) && fs.statSync(t).isFile() ? t : t + '/index.js';
      });
      graph.set(f, deps);
    });
  walk(API);
  const state = new Map();
  const cycles = [];
  const visit = (f, stack) => {
    if (state.get(f) === 'done') return;
    if (state.get(f) === 'open') return cycles.push(stack.slice(stack.indexOf(f)).map((x) => path.relative(API, x)));
    state.set(f, 'open');
    for (const d of graph.get(f) || []) visit(d, [...stack, d]);
    state.set(f, 'done');
  };
  for (const f of graph.keys()) visit(f, [f]);
  assert.deepEqual(cycles, [], '出现循环依赖');
  assert.ok(graph.get(path.join(LIB, 'finance.js')).every((d) => !/[\\/](orders|changes)\.js$/.test(d)));
  const code = fs.readFileSync(path.join(LIB, 'orders.js'), 'utf8');
  assert.ok(!/finance\(\)\.read\(/.test(code));
  assert.ok(
    !/require\('\.\/orders'\)/.test(fs.readFileSync(path.join(LIB, 'fulfillment.js'), 'utf8')),
    'fulfillment 不再依赖 orders',
  );
});

test('order-model 冲突识别与重试', async () => {
  assert.equal(model.isTxConflict({ errCode: -502001 }), true);
  assert.equal(model.isTxConflict(new Error('Transaction conflict, retry')), true);
  assert.equal(model.isTxConflict(new common.BizError('卖完啦')), false);
  assert.equal(model.isTxConflict(new Error('request timeout')), false);
  let n = 0;
  assert.equal(
    await model.withTxRetry(
      async () => {
        if (++n < 2) throw { errCode: -502001 };
        return 'ok';
      },
      { waitMs: 0 },
    ),
    'ok',
  );
  await assert.rejects(
    model.withTxRetry(
      async () => {
        throw new Error('timeout');
      },
      { waitMs: 0 },
    ),
    /timeout/,
  );
});
