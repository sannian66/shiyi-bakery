// 评审3 P2-10：模拟 SDK 的事务语义——事务内只允许按 doc 读写（where/add 等直接抛错）；可选的乐观并发模式按快照隔离、
// 先提交者胜，并能注入写冲突、让并发事务交错执行。用它补邀请码 / 开店码并发核销、库存扣减并发、退款并发预留等测试。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const common = require('../../cloudfunctions/api/lib/common');
const orders = require('../../cloudfunctions/api/lib/orders');
const finance = require('../../cloudfunctions/api/lib/finance');
const { C, txn, txGet } = common;

const store = () => mock.__store();
const as = (openid) => {
  mock.__state.openid = openid;
};
/** 并发调用入口：getWXContext 在 main 开头同步读取，所以逐个切换 openid 再发起即可。 */
function callAs(openid, action, p = {}) {
  as(openid);
  return api.main({ action, ...p }, {});
}
// 评审4-code P2-2：乐观并发已是默认；本文件的 mock 自检需要“冲突直接抛出、不自动重跑”来观察先提交者胜，显式关掉重跑。
const concurrent = () => {
  mock.__state.txMode = 'optimistic';
  mock.__state.txYield = true;
  mock.__state.txRetries = 0;
};
const originalError = console.error;
test.beforeEach(() => {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  console.error = () => {};
});
test.afterEach(() => {
  console.error = originalError;
});

// ---------- 模拟 SDK 自身的事务约束 ----------
test('事务内只能按 doc(id) 读写：where / orderBy / limit / get / count / add / 集合级 update、remove、空 id 都直接抛错', async () => {
  await C('counters')
    .doc('a')
    .set({ data: { n: 1 } });
  for (const mode of ['serial', 'optimistic']) {
    mock.__state.txMode = mode;
    const forbidden = [
      (tx) => tx.collection('orders').where({ status: 'paid' }).get(),
      (tx) => tx.collection('orders').orderBy('createdAt', 'asc'),
      (tx) => tx.collection('orders').limit(1),
      (tx) => tx.collection('orders').get(),
      (tx) => tx.collection('orders').count(),
      (tx) => tx.collection('orders').add({ data: { x: 1 } }),
      (tx) => tx.collection('orders').update({ data: { x: 1 } }),
      (tx) => tx.collection('orders').remove(),
      (tx) => tx.collection('orders').doc(''),
    ];
    for (const f of forbidden) {
      await assert.rejects(
        txn(async (tx) => {
          await tx
            .collection('counters')
            .doc('a')
            .update({ data: { n: 99 } });
          return f(tx);
        }),
        /事务内/,
        mode + ' ' + f,
      );
      assert.equal(store().counters.a.n, 1, mode + ' 抛错后整笔回滚');
    }
    // doc 接口正常
    await txn(async (tx) => {
      const a = await txGet(tx, 'counters', 'a');
      await tx
        .collection('counters')
        .doc('a')
        .update({ data: { n: a.n + 1 } });
    });
    assert.equal(store().counters.a.n, 2);
    await C('counters')
      .doc('a')
      .set({ data: { n: 1 } });
  }
});

test('乐观模式按快照隔离：两笔事务同时改同一文档，后提交的写冲突、不丢更新；改不同文档都成功（写偏斜不拦）', async () => {
  await C('counters')
    .doc('c')
    .set({ data: { n: 0 } });
  await C('counters')
    .doc('x')
    .set({ data: { v: 0 } });
  await C('counters')
    .doc('y')
    .set({ data: { v: 0 } });
  concurrent();
  const inc = () =>
    txn(async (tx) => {
      const c = await txGet(tx, 'counters', 'c');
      await tx
        .collection('counters')
        .doc('c')
        .update({ data: { n: c.n + 1 } });
    });
  const r = await Promise.allSettled([inc(), inc()]);
  assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  const err = r.find((x) => x.status === 'rejected').reason;
  assert.equal(err.errCode, -502001);
  assert.equal(require('../../cloudfunctions/api/lib/order-model').isTxConflict(err), true);
  assert.equal(store().counters.c.n, 1, '冲突的一笔没有覆盖另一笔');
  // 快照隔离：只读的文档不参与冲突判断
  const skew = (read, write) =>
    txn(async (tx) => {
      const a = await txGet(tx, 'counters', read);
      await tx
        .collection('counters')
        .doc(write)
        .update({ data: { v: a.v + 1 } });
    });
  await Promise.all([skew('x', 'y'), skew('y', 'x')]);
  assert.deepEqual([store().counters.x.v, store().counters.y.v], [1, 1]);
  // 事务内读到的是开始时的快照：事务外的并发写不改变事务内已读的值
  let seen;
  await txn(async (tx) => {
    await C('counters')
      .doc('c')
      .update({ data: { n: 50 } });
    seen = (await txGet(tx, 'counters', 'c')).n;
  });
  assert.equal(seen, 1);
  assert.ok(mock.__txStats().conflicts >= 1);
});

test('注入写冲突：下单按 withTxRetry 重试后成功；冲突一直不消退返回 BUSY，库存与订单都不变', async () => {
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  await C('products')
    .doc('p')
    .set({
      data: {
        name: '卷',
        onSale: true,
        dinein: true,
        pickup: true,
        skus: [{ id: 's', name: '单个', price: 1200, stock: 5 }],
      },
    });
  const sel = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  for (const mode of ['serial', 'optimistic']) {
    mock.__state.txMode = mode;
    const { quoteToken } = await orders.checkoutQuote('u-' + mode, sel);
    mock.__state.txConflicts = 2;
    const o = await orders.createOrder('u-' + mode, { ...sel, quoteToken });
    assert.ok(o._id, mode);
    assert.equal(mock.__state.txConflicts, 0, mode + ' 两次冲突都被重试消化');
  }
  assert.equal(store().products.p.skus[0].stock, 3);
  const before = Object.keys(store().orders).length;
  const { quoteToken } = await orders.checkoutQuote('u-busy', sel);
  mock.__state.txConflicts = 100;
  await assert.rejects(orders.createOrder('u-busy', { ...sel, quoteToken }), (e) => e.code === 'BUSY');
  mock.__state.txConflicts = 0;
  assert.equal(Object.keys(store().orders).length, before);
  assert.equal(store().products.p.skus[0].stock, 3);
});

// ---------- 业务并发 ----------
test('邀请码并发核销：5 个微信号同时输入同一个一次性邀请码，只有 1 人成为店员，邀请码记到这个人名下', async () => {
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  const { code } = (await callAs('boss', 'setInviteCode', { random: true })).data;
  const people = ['c1', 'c2', 'c3', 'c4', 'c5'];
  for (const p of people) await callAs(p, 'login');
  concurrent();
  const results = await Promise.all(people.map((p) => callAs(p, 'joinAdmin', { code, nickname: p })));
  const admins = people.filter((p) => store().users[p] && store().users[p].role === 'admin');
  assert.equal(admins.length, 1, JSON.stringify(results));
  assert.equal(results.filter((r) => r.ok).length, 1);
  const secret = store().settings.secret;
  assert.equal(secret.inviteUsedBy, admins[0]);
  assert.ok(secret.inviteUsedAt > 0);
  assert.equal(store().users[admins[0]].owner, false, '邀请码加入的是店员不是店主');
  // 输掉的人再输一次：邀请码已用，记一次失败而不是成为店员
  mock.__state.txMode = 'serial';
  mock.__state.txYield = false;
  const loser = people.find((p) => p !== admins[0]);
  const again = await callAs(loser, 'joinAdmin', { code });
  assert.equal(again.ok, false);
  assert.notEqual(store().users[loser].role, 'admin');
});

test('开店码并发核销：店里还没有店员时 3 人同时输入开店码，只有 1 人成为店主，开店码作废', async () => {
  const people = ['a1', 'a2', 'a3'];
  for (const p of people) await callAs(p, 'login');
  concurrent();
  const results = await Promise.all(
    people.map((p) => callAs(p, 'joinAdmin', { code: process.env.ADMIN_BOOTSTRAP_CODE })),
  );
  const owners = people.filter((p) => store().users[p] && store().users[p].role === 'admin');
  assert.equal(owners.length, 1, JSON.stringify(results));
  assert.equal(store().users[owners[0]].owner, true);
  assert.equal(store().settings.secret.bootstrapUsedBy, owners[0]);
  assert.ok(store().settings.secret.bootstrapUsedAt > 0);
});

test('库存扣减并发：库存 3 件，6 位顾客同时各买 1 件，成交不超过 3 单、库存不为负、订单数与扣减一致', async () => {
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  await C('products')
    .doc('p')
    .set({
      data: {
        name: '可颂',
        onSale: true,
        dinein: true,
        pickup: true,
        skus: [{ id: 's', name: '单个', price: 1200, stock: 3 }],
      },
    });
  const sel = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const buyers = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];
  const tokens = {};
  for (const b of buyers) tokens[b] = (await orders.checkoutQuote(b, sel)).quoteToken;
  concurrent();
  const results = await Promise.allSettled(buyers.map((b) => orders.createOrder(b, { ...sel, quoteToken: tokens[b] })));
  const won = results.filter((r) => r.status === 'fulfilled');
  const stock = store().products.p.skus[0].stock;
  assert.ok(won.length >= 1 && won.length <= 3, '成交 ' + won.length);
  assert.ok(stock >= 0, '库存不为负：' + stock);
  assert.equal(3 - stock, won.length, '扣减量等于成交单数');
  assert.equal(Object.values(store().orders || {}).filter((o) => o.status === 'unpaid').length, won.length);
  for (const r of results.filter((x) => x.status === 'rejected'))
    assert.match(r.reason.message, /卖完|库存|不够|稍等/, r.reason.message);
  assert.ok(mock.__txStats().conflicts >= 1, '确实发生了并发冲突并被处理');
});

test('退款并发预留：同一订单两笔整单退款（不同请求号）同时提交，只有一笔预留成功，累计退款不超过实收', async () => {
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  await C('products')
    .doc('p')
    .set({
      data: {
        name: '卷',
        onSale: true,
        dinein: true,
        pickup: true,
        skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
      },
    });
  const sel = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
  };
  const { quoteToken } = await orders.checkoutQuote('cust', sel);
  const o = await orders.createOrder('cust', { ...sel, quoteToken });
  await finance.payOrder('cust', { id: o._id });
  concurrent();
  const results = await Promise.allSettled(
    ['r1', 'r2'].map((rid) => finance.refundOrder('boss', { id: o._id, requestId: rid })),
  );
  mock.__state.txMode = 'serial';
  mock.__state.txYield = false;
  const ok = results.filter((r) => r.status === 'fulfilled');
  assert.equal(ok.length, 1, JSON.stringify(results.map((r) => r.status + ':' + (r.reason && r.reason.message))));
  const refunds = Object.values(store().refunds || {});
  assert.equal(refunds.length, 1, '只预留了一笔');
  const order = store().orders[o._id];
  assert.ok((order.refundAmount || 0) <= order.paidAmount, '累计退款不超过实收');
});
