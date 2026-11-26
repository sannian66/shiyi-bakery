// fix/money4 评审3 P3-4：真实云数据库式并发。mock 的乐观事务模式（mock.__state.txMode='optimistic'）：
// 快照读、提交时校验写集版本、冲突自动重跑最多 3 次；读写之间让出事件循环，两个请求真正交错执行。
// 用例只断言资金不变量（不多退、不重复记账、额度与限额不被并发绕过），不依赖哪一方先到。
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

const wxPay = mock.cloudPay;
const original = { ...wxPay };
const store = () => mock.__store();
const saved = { STAFF_REFUND_LIMIT: shop.STAFF_REFUND_LIMIT, STAFF_DAILY_REFUND_LIMIT: shop.STAFF_DAILY_REFUND_LIMIT };
async function put(coll, id, data) {
  await C(coll).doc(id).set({ data });
}
test.beforeEach(async () => {
  mock.__reset();
  common.resetSecretCache();
  Object.assign(wxPay, original);
  Object.assign(shop, saved);
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('users', 'staff2', { role: 'admin', createdAt: 3 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', { latitude: 30, longitude: 120 });
});
test.afterEach(() => {
  Object.assign(shop, saved);
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
});

async function create(qty = 1) {
  mock.__state.openid = 'alice';
  const p = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty }] };
  const q = await orders.checkoutQuote('alice', p);
  return orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
}
async function livePaid(qty = 1) {
  const o = await create(qty);
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  return store().orders[o._id];
}
// 合并 fix/sec4 后 mock 只有一套乐观事务（快照隔离、写集冲突）：这里打开交错让出，并按 SDK 回调式事务冲突自动重跑最多 3 次（2 次重跑）。
const optimistic = () => {
  Object.assign(mock.__state, {
    txMode: 'optimistic',
    txYield: true,
    txRetries: 2,
    txStats: { commits: 0, conflicts: 0, retries: 0 },
  });
  return mock.__state.txStats;
};
const ledgers = () => Object.values(store().ledger || {});
function assertOrderMoney(orderId) {
  const p = store().payments[orderId];
  const o = store().orders[orderId];
  const ok = Object.values(store().refunds || {}).filter((r) => r.orderId === orderId && r.status === 'success');
  assert.equal(p.reservedRefundAmount || 0, 0, '预留额度归零');
  assert.ok(p.refundedAmount <= p.amount, '不超过实付');
  assert.equal(
    p.refundedAmount,
    ok.reduce((s, r) => s + r.amount, 0),
    '付款已退额 = 成功退款合计',
  );
  assert.equal(o.refundAmount || 0, p.refundedAmount, '订单累计退款 = 付款已退额');
  assert.equal(
    ledgers()
      .filter((l) => l.type === 'refund' && l.orderId === orderId)
      .reduce((s, l) => s - (l.cashDelta || 0), 0),
    p.refundedAmount,
    '退款流水与已退额一致',
  );
}

test('P3-4 mock 自检：乐观模式下两个事务并发读改写同一文档会冲突并自动重跑，结果不丢更新', async () => {
  const stats = optimistic();
  await put('counters', 'x', { n: 0 });
  const inc = () =>
    common.txn(async (tx) => {
      const d = await common.txGet(tx, 'counters', 'x');
      await tx
        .collection('counters')
        .doc('x')
        .update({ data: { n: d.n + 1 } });
    });
  await Promise.all([inc(), inc(), inc()]);
  assert.equal(store().counters.x.n, 3);
  assert.ok(stats.conflicts >= 1 && stats.retries >= 1, JSON.stringify(stats));
  // 事务里抛错：缓存的写入不落库
  await assert.rejects(
    common.txn(async (tx) => {
      await tx
        .collection('counters')
        .doc('x')
        .update({ data: { n: 99 } });
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(store().counters.x.n, 3);
});

test('P3-4 同一订单两笔全额退款并发提交：只退一次，额度、流水与订单累计一致', async () => {
  const o = await livePaid(2);
  const stats = optimistic();
  const line = o.items[0].lineId;
  const rs = await Promise.allSettled([
    finance.refundOrder('boss', { id: o._id, items: [{ lineId: line, qty: 2 }], requestId: 'c1' }),
    finance.refundOrder('staff', { id: o._id, items: [{ lineId: line, qty: 2 }], requestId: 'c2' }),
  ]);
  assert.equal(
    rs.filter((r) => r.status === 'fulfilled').length,
    1,
    JSON.stringify(rs.map((r) => r.reason && r.reason.message)),
  );
  assert.equal(store().payments[o._id].refundedAmount, 2400);
  assertOrderMoney(o._id);
  assert.ok(stats.commits > 0);
});

test('P3-4 两名店员同时退款：同一店员当日累计限额不被并发绕过；不同店员各自计算', async () => {
  shop.STAFF_REFUND_LIMIT = 2000;
  shop.STAFF_DAILY_REFUND_LIMIT = 2000;
  const a = await livePaid();
  const b = await livePaid();
  const c = await livePaid();
  optimistic();
  const one = (o, who, id) =>
    finance.refundOrder(who, { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }], requestId: id });
  const rs = await Promise.allSettled([one(a, 'staff', 's1'), one(b, 'staff', 's2'), one(c, 'staff2', 's3')]);
  const sameStaff = rs.slice(0, 2);
  assert.equal(
    sameStaff.filter((r) => r.status === 'fulfilled').length,
    1,
    '同一店员当日 1200+1200 > 2000，只能成一笔',
  );
  assert.equal(sameStaff.find((r) => r.status === 'rejected').reason.code, 'NEED_OWNER');
  assert.equal(rs[2].status, 'fulfilled', '另一名店员不受影响');
  for (const o of [a, b, c]) assertOrderMoney(o._id);
});

test('P3-4 顾客取消与付款核实并发：不会出现「订单已取消、钱已入账却没有退回」', async () => {
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id); // 顾客已在微信付款，回调还没到
  optimistic();
  await Promise.allSettled([orders.cancelOrder('alice', { id: o._id }), finance.verifyPayment(o._id)]);
  const order = store().orders[o._id];
  const p = store().payments[o._id];
  if (order.status === 'cancelled') {
    if (p.status === 'paid') {
      const late = Object.values(store().refunds || {}).filter((r) => r.orderId === o._id && r.purpose === 'late');
      assert.ok(p.automaticRefundRequired !== undefined || late.length, '已取消订单的入账必须进入原路退回');
    }
  } else {
    assert.equal(p.status, 'paid');
    assert.notEqual(order.status, 'unpaid');
  }
  assert.ok(ledgers().filter((l) => l.paymentId === o._id && l.cashDelta > 0).length <= 1, '入账流水至多一条');
});

test('P3-4 失败退款的三种结案并发：最终只有一个结果，最多记一笔退款，订单解锁', async () => {
  const o = await livePaid(2);
  wxPay.refund = async (p) => {
    mock.__state.payCalls.push({ refund: p });
    return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'USER_ACCOUNT_ABNORMAL', errCodeDes: '用户账户异常' };
  };
  wxPay.queryRefund = async () => ({
    returnCode: 'SUCCESS',
    resultCode: 'FAIL',
    errCode: 'REFUNDNOTEXIST',
    errCodeDes: '退款不存在',
  });
  wxPay.refundQuery = (p) => wxPay.queryRefund(p);
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'f',
  });
  assert.equal(store().refunds[r._id].status, 'failed');
  optimistic();
  await Promise.allSettled([
    finance.resolveRefund('boss', { id: r._id, resolution: 'offline', note: '线下已转' }),
    finance.resolveRefund('boss', { id: r._id, resolution: 'cancel', note: '撤销一下' }),
  ]);
  const final = store().refunds[r._id];
  assert.ok(['success', 'cancelled'].includes(final.status), final.status);
  assert.ok(ledgers().filter((l) => l.type === 'refund').length <= 1);
  if (final.status === 'cancelled') assert.equal(ledgers().filter((l) => l.type === 'refund').length, 0);
  assert.equal(store().orders[o._id].financialLock, false);
  assertOrderMoney(o._id);
});
