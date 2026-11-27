// 商业交付加固的回归测试：事务内状态复核、入口防护等。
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
const orders = require(path.join(API_DIR, 'lib/orders.js'));

test('超10天自动确认收货：有财务锁/改单/退款的已发货单不被改成已完成', async () => {
  mock.__reset();
  const old = Date.now() - 11 * 24 * 3600e3;
  const base = { status: 'shipped', shippedAt: old, openid: 'c', items: [] };
  mock.__store().orders = {
    a: { _id: 'a', ...base },
    b: { _id: 'b', ...base, financialLock: true },
    c: { _id: 'c', ...base, pendingRefundId: 'R1' },
    d: { _id: 'd', ...base, pendingChangeId: 'X1' },
  };
  const r = await orders.expireJob();
  assert.equal(r.autoCompleted, 1);
  const s = mock.__store().orders;
  assert.equal(s.a.status, 'completed');
  assert.equal(s.a.autoCompleted, true);
  for (const id of ['b', 'c', 'd']) assert.equal(s[id].status, 'shipped', id);
});

const shop = require(path.join(API_DIR, 'shop.config.js'));
async function withLivePay(fn) {
  const prev = { MOCK_PAY: shop.MOCK_PAY, MCH_ID: shop.MCH_ID };
  const cp = mock.cloudPay;
  const orig = { q: cp.queryOrder, c: cp.closeOrder };
  shop.MOCK_PAY = false;
  shop.MCH_ID = 'M1';
  try {
    return await fn(cp);
  } finally {
    Object.assign(shop, prev);
    cp.queryOrder = orig.q;
    cp.closeOrder = orig.c;
  }
}

test('微信侧订单不存在（统一下单未成功）时，超时单照常取消并释放库存', async () => {
  mock.__reset();
  const t = Date.now();
  mock.__store().products = {
    p1: { _id: 'p1', name: '面包', onSale: true, skus: [{ id: 's1', name: '默认', price: 100, stock: 3 }] },
  };
  mock.__store().orders = {
    o1: {
      _id: 'o1',
      orderNo: 'o1',
      openid: 'c',
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'pickup',
      status: 'unpaid',
      expireAt: t - 1000,
      currentPaymentId: 'o1',
      items: [{ productId: 'p1', skuId: 's1', qty: 2 }],
    },
  };
  mock.__store().payments = {
    o1: {
      _id: 'o1',
      paymentNo: 'o1',
      openid: 'c',
      amount: 200,
      method: 'wechat',
      status: 'unpaid',
      environment: 'live',
      purpose: 'order',
      orderId: 'o1',
    },
  };
  await withLivePay(async (cp) => {
    cp.queryOrder = async () => ({ returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'ORDERNOTEXIST' });
    cp.closeOrder = async () => ({ returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'ORDERNOTEXIST' });
    const r = await orders.expireJob();
    assert.equal(r.cancelled, 1);
  });
  assert.equal(mock.__store().orders.o1.status, 'cancelled');
  assert.equal(mock.__store().products.p1.skus[0].stock, 5);
});

test('模拟环境遗留的付款单切到正式收款后不去微信查单，直接取消', async () => {
  mock.__reset();
  const t = Date.now();
  mock.__store().products = {
    p1: { _id: 'p1', name: '面包', onSale: true, skus: [{ id: 's1', name: '默认', price: 100, stock: 0 }] },
  };
  mock.__store().orders = {
    o2: {
      _id: 'o2',
      orderNo: 'o2',
      openid: 'c',
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'pickup',
      status: 'unpaid',
      expireAt: t - 1000,
      currentPaymentId: 'o2',
      items: [{ productId: 'p1', skuId: 's1', qty: 1 }],
    },
  };
  mock.__store().payments = {
    o2: {
      _id: 'o2',
      paymentNo: 'o2',
      openid: 'c',
      amount: 100,
      method: 'wechat',
      status: 'unpaid',
      environment: 'mock',
      purpose: 'order',
      orderId: 'o2',
    },
  };
  let queried = 0;
  await withLivePay(async (cp) => {
    cp.queryOrder = async () => {
      queried++;
      throw new Error('不应查单');
    };
    const r = await orders.expireJob();
    assert.equal(r.cancelled, 1);
  });
  assert.equal(queried, 0);
  assert.equal(mock.__store().products.p1.skus[0].stock, 1);
});

test('查单持续失败的超时单退避重试，不再每轮占满批次，多次失败标记人工核对', async () => {
  mock.__reset();
  const t = Date.now();
  mock.__store().orders = {
    o3: {
      _id: 'o3',
      orderNo: 'o3',
      openid: 'c',
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'pickup',
      status: 'unpaid',
      expireAt: t - 1000,
      currentPaymentId: 'o3',
      items: [],
    },
  };
  await withLivePay(async (cp) => {
    cp.queryOrder = async () => ({ returnCode: 'FAIL', returnMsg: 'SYSTEMERROR' });
    const r1 = await orders.expireJob();
    assert.equal(r1.expireFailed, 1);
    const o = mock.__store().orders.o3;
    assert.equal(o.expireFails, 1);
    assert.ok(o.expireRetryAt > Date.now());
    const r2 = await orders.expireJob();
    assert.equal(r2.expireFailed, 0, '退避期内不再重试');
    o.expireRetryAt = 0;
    o.expireFails = 4;
    await orders.expireJob();
    assert.equal(mock.__store().orders.o3.needsReview, true);
  });
  assert.equal(mock.__store().orders.o3.status, 'unpaid');
});

const fulfillment = require(path.join(API_DIR, 'lib/fulfillment.js'));
test('发货维护：大量在途快递单不会把新排队的发单任务挤出批次', async () => {
  mock.__reset();
  const ships = {};
  for (let i = 0; i < 120; i++)
    ships['t' + i] = { _id: 't' + i, fulfillment: 'express', state: 'in_transit', updatedAt: i, orderIds: [] };
  ships.q = {
    _id: 'q',
    fulfillment: 'express',
    state: 'queued',
    updatedAt: 10_000,
    orderIds: ['missing'],
    attempts: 0,
    configVersion: 'none',
  };
  mock.__store().shipments = ships;
  await fulfillment.maintenance();
  assert.notEqual(mock.__store().shipments.q.state, 'queued', '排队任务应被处理（本例因订单缺失转为失败待人工）');
  assert.equal(mock.__store().shipments.t0.state, 'in_transit');
});

const api = require(API_DIR);
const callAs = (openid, action, params = {}) => {
  mock.__state.openid = openid;
  return api.main({ action, ...params }, {});
};
test('开店码只能首次开店用：并发开店只产生一个店主，老店铺店主查看时自动生成随机店员码', async () => {
  mock.__reset();
  const rs = await Promise.all(
    ['a', 'b', 'c'].map((who) => callAs(who, 'joinAdmin', { code: shop.ADMIN_INVITE_CODE, nickname: who })),
  );
  assert.equal(rs.filter((r) => r.ok).length, 1, '只有一人用开店码成功');
  const owners = Object.values(mock.__store().users).filter((u) => u.owner);
  assert.equal(owners.length, 1);
  // 老店铺：已有店员但还没有手机端邀请码
  mock.__reset();
  mock.__store().users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  assert.equal((await callAs('x', 'joinAdmin', { code: shop.ADMIN_INVITE_CODE })).ok, false);
  const info = await callAs('boss', 'inviteInfo');
  assert.equal(info.ok, true);
  assert.match(info.data.code, /^[A-HJKMNP-Z2-9]{8}$/);
  assert.equal((await callAs('y', 'joinAdmin', { code: info.data.code, nickname: '新店员' })).ok, true);
});

const finance = require(path.join(API_DIR, 'lib/finance.js'));
test('微信退款异常CHANGE：不再同号反复重发，转人工；店主线下处理后确认结案并解除订单锁', async () => {
  mock.__reset();
  const s = mock.__store();
  s.users = {
    boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 },
    staff: { _id: 'staff', role: 'admin', createdAt: 2 },
  };
  s.orders = {
    o9: {
      _id: 'o9',
      orderNo: 'o9',
      openid: 'c',
      status: 'paid',
      schemaVersion: 3,
      total: 300,
      goodsAmount: 300,
      paidAmount: 300,
      refundAmount: 0,
      shippingFee: 0,
      paymentIds: ['o9'],
      preparationStatus: 'ready',
      readyAt: 1,
      items: [{ lineId: 'p:s', productId: 'p', skuId: 's', qty: 1, price: 300, netAmount: 300 }],
    },
  };
  s.payments = {
    o9: {
      _id: 'o9',
      paymentNo: 'o9',
      openid: 'c',
      amount: 300,
      method: 'wechat',
      status: 'paid',
      transactionId: 'TX1',
      purpose: 'order',
      orderId: 'o9',
      refundedAmount: 0,
      reservedRefundAmount: 0,
    },
  };
  let refundCalls = 0;
  await withLivePay(async (cp) => {
    const origRefund = cp.refund,
      origQ = cp.queryRefund;
    cp.refund = async () => {
      refundCalls++;
      return { returnCode: 'SUCCESS', result_code: 'SUCCESS' };
    };
    cp.queryRefund = async () => ({ returnCode: 'SUCCESS', result_code: 'SUCCESS', refund_status_0: 'CHANGE' });
    try {
      const r = await finance.refundOrder('staff', { id: 'o9', items: [{ lineId: 'p:s', qty: 1 }], requestId: 'x' });
      assert.equal(r.status, 'processing');
      assert.equal(r.needsManual, true);
      const callsAfterFirst = refundCalls;
      s.refunds[r._id].processingUntil = 0;
      await finance.processRefund(r._id);
      assert.equal(refundCalls, callsAfterFirst, '转人工后不再重发退款');
      await assert.rejects(finance.confirmManualRefund('staff', { id: r._id, note: '已处理' }), /店主/);
      await assert.rejects(finance.confirmManualRefund('boss', { id: r._id, note: '' }), /说明/);
      const done = await finance.confirmManualRefund('boss', { id: r._id, note: '商户平台单号123' });
      assert.equal(done.status, 'success');
    } finally {
      cp.refund = origRefund;
      cp.queryRefund = origQ;
    }
  });
  assert.equal(s.orders.o9.refundAmount, 300);
  assert.equal(s.orders.o9.pendingRefundId, '');
  assert.equal(s.orders.o9.financialLock, false);
  assert.equal(s.orders.o9.status, 'refunded');
});

test('临近超时再点付款：微信侧已付款则入账而不是取消返库', async () => {
  mock.__reset();
  const t = Date.now();
  const s = mock.__store();
  s.products = {
    p1: { _id: 'p1', name: '面包', onSale: true, skus: [{ id: 's1', name: '默认', price: 100, stock: 0 }] },
  };
  s.orders = {
    o5: {
      _id: 'o5',
      orderNo: 'o5',
      openid: 'c',
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'pickup',
      status: 'unpaid',
      expireAt: t + 3000,
      currentPaymentId: 'o5',
      goodsAmount: 100,
      total: 100,
      items: [{ productId: 'p1', skuId: 's1', qty: 1 }],
    },
  };
  s.payments = {
    o5: {
      _id: 'o5',
      paymentNo: 'o5',
      openid: 'c',
      amount: 100,
      method: 'wechat',
      status: 'unpaid',
      environment: 'live',
      purpose: 'order',
      orderId: 'o5',
      expireAt: t + 3000,
    },
  };
  mock.__state.paidOrders.add('o5');
  mock.__state.paidAmounts.set('o5', 100);
  await withLivePay(async () => {
    const r = await finance.payOrder('c', { id: 'o5' });
    assert.equal(r.paid, true);
  });
  assert.equal(s.orders.o5.status, 'paid');
  assert.equal(s.products.p1.skus[0].stock, 0, '未返库，不会超卖');
});

test('配送任务进行中的已付款单不能手动完成', async () => {
  mock.__reset();
  const s = mock.__store();
  s.users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  s.orders = {
    d1: {
      _id: 'd1',
      openid: 'c',
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'courier',
      status: 'paid',
      shipmentId: 'S1',
      items: [],
    },
    d2: {
      _id: 'd2',
      openid: 'c',
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'courier',
      status: 'paid',
      shipmentId: 'S2',
      items: [],
    },
  };
  s.shipments = { S1: { _id: 'S1', state: 'courier_waiting' }, S2: { _id: 'S2', state: 'cancelled' } };
  const r1 = await callAs('boss', 'completeOrder', { id: 'd1' });
  assert.equal(r1.ok, false);
  assert.match(r1.msg, /配送任务还在进行中/);
  const r2 = await callAs('boss', 'completeOrder', { id: 'd2' });
  assert.equal(r2.ok, true, r2.msg);
});

const catalog = require(path.join(API_DIR, 'lib/catalog.js'));
test('编辑商品按打开时库存差值保存，不覆盖期间卖出的数量；补货扣除未付款占用', async () => {
  mock.__reset();
  const s = mock.__store();
  s.products = {
    p1: {
      _id: 'p1',
      name: '面包',
      onSale: true,
      skus: [{ id: 's1', name: '默认', price: 100, stock: 7, dailyStock: 10 }],
    },
  };
  // 店员打开时看到 10，期间卖掉 3 → 现在 7。只改价格：库存保持 7
  await catalog.saveProduct({
    product: { _id: 'p1', skus: [{ id: 's1', name: '默认', price: 120, stock: 10, stockBase: 10, dailyStock: 10 }] },
  });
  assert.equal(s.products.p1.skus[0].stock, 7);
  assert.equal(s.products.p1.skus[0].price, 120);
  assert.equal('stockBase' in s.products.p1.skus[0], false);
  // 店员把 10 改成 15（+5）：7 + 5 = 12
  await catalog.saveProduct({
    product: { _id: 'p1', skus: [{ id: 's1', name: '默认', price: 120, stock: 15, stockBase: 10, dailyStock: 10 }] },
  });
  assert.equal(s.products.p1.skus[0].stock, 12);
  // 旧客户端不带 stockBase：按原行为直接写入
  await catalog.saveProduct({
    product: { _id: 'p1', skus: [{ id: 's1', name: '默认', price: 120, stock: 4, dailyStock: 10 }] },
  });
  assert.equal(s.products.p1.skus[0].stock, 4);
  // 补货：未付款单占着 2 份 → 补到 8，超时返库后恰好回到 10
  s.orders = { u1: { _id: 'u1', status: 'unpaid', source: 'menu', items: [{ productId: 'p1', skuId: 's1', qty: 2 }] } };
  await catalog.restock();
  assert.equal(s.products.p1.skus[0].stock, 8);
});

test('核销小程序码同一码只生成上传一次', async () => {
  mock.__reset();
  mock.__store().orders = {
    v1: {
      _id: 'v1',
      openid: 'c',
      status: 'paid',
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'pickup',
      verificationCode: 'abc123',
      items: [],
    },
  };
  let uploads = 0;
  const orig = mock.uploadFile;
  mock.uploadFile = async (x) => {
    uploads++;
    return orig(x);
  };
  try {
    const a = await fulfillment.verificationQrcode('c', { id: 'v1' });
    const b = await fulfillment.verificationQrcode('c', { id: 'v1' });
    assert.equal(a.fileID, b.fileID);
    assert.equal(uploads, 1);
  } finally {
    mock.uploadFile = orig;
  }
});

test('付款回调金额不一致：留档并在后台首页提示资金异常，同时让微信重试', async () => {
  mock.__reset();
  const s = mock.__store();
  s.users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  s.orders = {
    m1: { _id: 'm1', orderNo: 'm1', openid: 'c', status: 'unpaid', currentPaymentId: 'm1', total: 500, items: [] },
  };
  s.payments = {
    m1: {
      _id: 'm1',
      paymentNo: 'm1',
      openid: 'c',
      amount: 500,
      method: 'wechat',
      status: 'unpaid',
      environment: 'live',
      purpose: 'order',
      orderId: 'm1',
    },
  };
  mock.__state.paidOrders.add('m1');
  mock.__state.paidAmounts.set('m1', 1);
  await withLivePay(async () => {
    const r = await callAs('', '__payNotify', { orderNo: 'm1' });
    assert.equal(r.ok, false);
    assert.equal(s.payment_alerts.Am1.resolved, false);
    assert.equal(s.orders.m1.status, 'unpaid');
    const d = await callAs('boss', 'dashboard');
    assert.equal(d.data.financeAlerts, 1);
  });
});

test('后台兜底维护在事务内抢占，同时打开后台只执行一次', async () => {
  mock.__reset();
  mock.__store().users = {
    a: { _id: 'a', role: 'admin', owner: true, createdAt: 1 },
    b: { _id: 'b', role: 'admin', createdAt: 2 },
  };
  let runs = 0;
  const orig = orders.expireJob;
  orders.expireJob = async () => {
    runs++;
    return { cancelled: 0 };
  };
  try {
    await Promise.all([callAs('a', 'dashboard'), callAs('b', 'dashboard'), callAs('a', 'dashboard')]);
  } finally {
    orders.expireJob = orig;
  }
  assert.equal(runs, 1);
});

test('资金异常：店主可查看明细并标记付款告警已核对；店员不能', async () => {
  mock.__reset();
  const s = mock.__store();
  s.users = {
    boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 },
    st: { _id: 'st', role: 'admin', createdAt: 2 },
  };
  s.payment_alerts = { Ax: { _id: 'Ax', paymentNo: 'x', msg: '金额不一致', resolved: false } };
  assert.equal((await callAs('st', 'financeAlerts')).ok, false);
  const r = await callAs('boss', 'financeAlerts');
  assert.equal(r.data.items.length, 1);
  assert.equal((await callAs('boss', 'resolvePaymentAlerts', {})).data.resolved, 1);
  assert.equal((await callAs('boss', 'dashboard')).data.financeAlerts, 0);
});

test('同一顾客最多保留3张未付款单，防止锁光当天库存；同请求号重试不受限', async () => {
  mock.__reset();
  const s = mock.__store();
  s.products = {
    p1: {
      _id: 'p1',
      name: '面包',
      onSale: true,
      dinein: true,
      pickup: true,
      skus: [{ id: 's1', name: '默认', price: 100, stock: 50 }],
    },
  };
  const shop = require(path.join(API_DIR, 'shop.config.js'));
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  const make = (rid) =>
    callAs('greedy', 'createOrder', {
      type: 'pickup',
      requestId: rid,
      items: [{ productId: 'p1', skuId: 's1', qty: 1 }],
    });
  for (const rid of ['r1', 'r2', 'r3']) assert.equal((await make(rid)).ok, true);
  const blocked = await make('r4');
  assert.equal(blocked.ok, false);
  assert.match(blocked.msg, /未付款的订单/);
  assert.equal((await make('r3')).ok, true, '同一请求号重试返回原单');
  assert.equal(
    (await callAs('other', 'createOrder', { type: 'pickup', items: [{ productId: 'p1', skuId: 's1', qty: 1 }] })).ok,
    true,
  );
});

test('定时维护有时间预算：超出预算立即停手，未处理的单留给下一轮', async () => {
  mock.__reset();
  const t = Date.now();
  mock.__store().orders = Object.fromEntries(
    Array.from({ length: 5 }, (_, i) => [
      'e' + i,
      {
        _id: 'e' + i,
        orderNo: 'e' + i,
        openid: 'c',
        source: 'menu',
        mode: 'takeout',
        fulfillment: 'pickup',
        status: 'unpaid',
        expireAt: t - 1000 - i,
        currentPaymentId: 'e' + i,
        items: [],
      },
    ]),
  );
  let calls = 0;
  const r = await orders.expireJob(() => calls++ < 2);
  assert.equal(r.cancelled, 2);
  assert.equal(Object.values(mock.__store().orders).filter((o) => o.status === 'unpaid').length, 3);
});

test('退款结果不确定时指数退避，不每轮重复调用微信', async () => {
  mock.__reset();
  const s = mock.__store();
  s.users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  s.orders = {
    f1: {
      _id: 'f1',
      orderNo: 'f1',
      openid: 'c',
      status: 'paid',
      schemaVersion: 3,
      total: 300,
      goodsAmount: 300,
      paidAmount: 300,
      refundAmount: 0,
      shippingFee: 0,
      paymentIds: ['f1'],
      preparationStatus: 'ready',
      readyAt: 1,
      items: [{ lineId: 'p:s', productId: 'p', skuId: 's', qty: 1, price: 300, netAmount: 300 }],
    },
  };
  s.payments = {
    f1: {
      _id: 'f1',
      paymentNo: 'f1',
      openid: 'c',
      amount: 300,
      method: 'wechat',
      status: 'paid',
      transactionId: 'TX1',
      purpose: 'order',
      orderId: 'f1',
      refundedAmount: 0,
      reservedRefundAmount: 0,
    },
  };
  await withLivePay(async (cp) => {
    const oq = cp.queryRefund;
    cp.queryRefund = async () => ({ returnCode: 'SUCCESS', result_code: 'SUCCESS', refund_status_0: 'NOTSURE' });
    try {
      const r = await finance.refundOrder('boss', { id: 'f1', items: [{ lineId: 'p:s', qty: 1 }], requestId: 'b' });
      assert.equal(s.refunds[r._id].failCount, 1);
      assert.ok(s.refunds[r._id].nextCheckAt > Date.now());
      const res = await finance.maintenance();
      assert.equal(res.refundsChecked, 0, '退避期内不重试');
    } finally {
      cp.queryRefund = oq;
    }
  });
});

test('团购到店单超过领取窗口不能在后台直接完成；店主转交在事务内完成', async () => {
  mock.__reset();
  const s = mock.__store();
  const t = Date.now();
  s.users = {
    boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 },
    amy: { _id: 'amy', role: 'admin', createdAt: 2 },
  };
  s.orders = {
    g1: {
      _id: 'g1',
      openid: 'c',
      source: 'group',
      groupId: 'G',
      mode: 'takeout',
      fulfillment: 'pickup',
      status: 'paid',
      schemaVersion: 3,
      readyAt: 1,
      pickupStartAt: t - 7200e3,
      pickupEndAt: t - 3600e3,
      items: [],
    },
  };
  const r = await callAs('boss', 'serveOrder', { id: 'g1' });
  assert.equal(r.ok, false);
  assert.match(r.msg, /超过约定领取时间/);
  mock.__store().orders.g1.pickupExtendedUntil = t + 3600e3; // 失败事务回滚会替换内存库，需重新取引用
  const r2 = await callAs('boss', 'serveOrder', { id: 'g1' });
  assert.equal(r2.ok, true, r2.msg);
  assert.equal((await callAs('boss', 'transferOwner', { id: 'amy' })).ok, true);
  assert.equal(mock.__store().users.amy.owner, true);
  assert.equal(mock.__store().users.boss.owner, false);
});

test('已取消返库的订单收到晚到付款：库存够则重新占用入账，不够则自动原路退款', async () => {
  for (const stock of [5, 0]) {
    mock.__reset();
    const s = mock.__store();
    s.products = {
      p1: { _id: 'p1', name: '面包', onSale: true, skus: [{ id: 's1', name: '默认', price: 100, stock }] },
    };
    s.orders = {
      z1: {
        _id: 'z1',
        orderNo: 'z1',
        openid: 'c',
        source: 'menu',
        mode: 'takeout',
        fulfillment: 'pickup',
        status: 'cancelled',
        stockReturned: true,
        currentPaymentId: 'z1',
        goodsAmount: 100,
        total: 100,
        items: [{ productId: 'p1', skuId: 's1', qty: 2 }],
      },
    };
    s.payments = {
      z1: {
        _id: 'z1',
        paymentNo: 'z1',
        openid: 'c',
        amount: 100,
        method: 'wechat',
        status: 'cancelled',
        environment: 'live',
        purpose: 'order',
        orderId: 'z1',
        refundedAmount: 0,
        reservedRefundAmount: 0,
      },
    };
    mock.__state.paidOrders.add('z1');
    mock.__state.paidAmounts.set('z1', 100);
    await withLivePay(async () => {
      await finance.verifyPayment('z1');
    });
    const o = mock.__store().orders.z1,
      prod = mock.__store().products.p1;
    if (stock) {
      assert.equal(o.status, 'paid');
      assert.equal(o.revivedAfterCancel, true);
      assert.ok(!o.paidAfterCancel);
      assert.equal(prod.skus[0].stock, 3);
    } else {
      assert.equal(o.status, 'cancelled');
      assert.equal(prod.skus[0].stock, 0);
      assert.ok(
        Object.values(mock.__store().refunds || {}).some((r) => r.purpose === 'late'),
        '晚到款自动退',
      );
    }
  }
});

test('团购整单退款后参团人数减一，重复处理不重复减', async () => {
  mock.__reset();
  const s = mock.__store();
  s.users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  s.groups = { G: { _id: 'G', joined: 3, items: [{ productId: 'p', skuId: 's', stock: null, sold: 1 }] } };
  s.orders = {
    j1: {
      _id: 'j1',
      orderNo: 'j1',
      openid: 'c',
      source: 'group',
      groupId: 'G',
      mode: 'takeout',
      fulfillment: 'express',
      status: 'paid',
      schemaVersion: 3,
      total: 300,
      goodsAmount: 300,
      paidAmount: 300,
      refundAmount: 0,
      shippingFee: 0,
      paymentIds: ['j1'],
      preparationStatus: 'queued',
      mock: true,
      items: [{ lineId: 'p:s', productId: 'p', skuId: 's', qty: 1, price: 300, netAmount: 300 }],
    },
  };
  s.payments = {
    j1: {
      _id: 'j1',
      paymentNo: 'j1',
      openid: 'c',
      amount: 300,
      method: 'wechat',
      status: 'paid',
      transactionId: 'MOCK',
      mock: true,
      purpose: 'order',
      orderId: 'j1',
      refundedAmount: 0,
      reservedRefundAmount: 0,
    },
  };
  await finance.refundOrder('boss', { id: 'j1', requestId: 'all' });
  const st = mock.__store();
  assert.equal(st.orders.j1.status, 'refunded');
  assert.equal(st.groups.G.joined, 2);
  assert.equal(st.groups.G.items[0].sold, 0, '未制作的团购商品返团量');
});

test('资金锁期间物流已在途：退款完成解锁时订单补为已发货', async () => {
  mock.__reset();
  const s = mock.__store();
  s.users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  s.orders = {
    k1: {
      _id: 'k1',
      orderNo: 'k1',
      openid: 'c',
      source: 'group',
      groupId: 'G',
      mode: 'takeout',
      fulfillment: 'express',
      status: 'paid',
      schemaVersion: 3,
      total: 1300,
      goodsAmount: 1000,
      paidAmount: 1300,
      refundAmount: 0,
      shippingFee: 300,
      paymentIds: ['k1'],
      mock: true,
      shipmentId: 'S9',
      logisticsStatus: 'in_transit',
      items: [{ lineId: 'p:s', productId: 'p', skuId: 's', qty: 1, price: 1000, netAmount: 1000 }],
    },
  };
  s.payments = {
    k1: {
      _id: 'k1',
      paymentNo: 'k1',
      openid: 'c',
      amount: 1300,
      method: 'wechat',
      status: 'paid',
      transactionId: 'MOCK',
      mock: true,
      purpose: 'order',
      orderId: 'k1',
      refundedAmount: 0,
      reservedRefundAmount: 0,
    },
  };
  await finance.refundOrder('boss', { id: 'k1', items: [], shippingAmount: 100, requestId: 'ship' });
  const o = mock.__store().orders.k1;
  assert.equal(o.status, 'shipped');
  assert.equal(o.financialLock, false);
  assert.ok(o.shippedAt);
});

const changesLib = require(path.join(API_DIR, 'lib/changes.js'));
test('单独退过运费的跑腿单改单：不再重复收运费，生效后保留已退运费记录', async () => {
  mock.__reset();
  const shop = require(path.join(API_DIR, 'shop.config.js'));
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  const s = mock.__store();
  s.users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  const policy = {
    fullReduceTiers: [],
    shippingFee: 0,
    freeShippingOver: 0,
    latitude: 30,
    longitude: 120,
    deliveryTiers: [{ maxM: 5000, fee: 800 }],
    deliveryMaxM: 5000,
    deliveryFreeOver: 0,
    groupFreeShipping: false,
  };
  s.orders = {
    w1: {
      _id: 'w1',
      orderNo: 'w1',
      openid: 'c',
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'courier',
      status: 'paid',
      schemaVersion: 3,
      version: 1,
      mock: true,
      transactionId: 'MOCK',
      pricingPolicy: policy,
      address: { name: '顾客', phone: '13800000000', detail: '1号', lat: 30.001, lng: 120.001 },
      preparationStatus: 'queued',
      goodsAmount: 2400,
      discountAmount: 0,
      shippingFee: 800,
      total: 3200,
      paidAmount: 3200,
      refundAmount: 800,
      shippingRefundedAmount: 800,
      paymentIds: ['w1'],
      items: [
        {
          lineId: 'p:s',
          productId: 'p',
          skuId: 's',
          name: '面包',
          qty: 2,
          price: 1200,
          goodsAmount: 2400,
          discountAmount: 0,
          netAmount: 2400,
          inventorySource: 'product',
        },
      ],
    },
  };
  s.payments = {
    w1: {
      _id: 'w1',
      paymentNo: 'w1',
      openid: 'c',
      amount: 3200,
      method: 'wechat',
      status: 'paid',
      transactionId: 'MOCK',
      mock: true,
      purpose: 'order',
      orderId: 'w1',
      refundedAmount: 800,
      reservedRefundAmount: 0,
    },
  };
  s.products = {
    p: {
      _id: 'p',
      name: '面包',
      onSale: true,
      delivery: true,
      skus: [{ id: 's', name: '默认', price: 1200, stock: 10 }],
    },
  };
  const preview = await changesLib.previewOrderChange('boss', { id: 'w1', remark: '放门口' });
  assert.equal(preview.difference, 0, '只改备注不应补收已退运费');
  const c = await changesLib.createOrderChange('boss', {
    id: 'w1',
    remark: '放门口',
    quoteToken: preview.quoteToken,
    requestId: 'r',
  });
  assert.equal(c.difference, 0);
  const o = mock.__store().orders.w1;
  assert.equal(o.shippingRefundedAmount, 800, '保留已退运费记录');
  assert.equal(o.remark, '放门口');
});

const pricing = require(path.join(API_DIR, 'lib/pricing.js'));
test('满减分摊：合计等于优惠，任何一行实付都不为负', () => {
  const lines = [
    { price: 9999, qty: 1 },
    { price: 9999, qty: 1 },
    { price: 1, qty: 1 },
  ];
  const shares = pricing.splitDiscount(lines, 19990);
  assert.equal(
    shares.reduce((a, b) => a + b, 0),
    19990,
  );
  shares.forEach((x, i) => assert.ok(x <= lines[i].price * lines[i].qty && x >= 0));
});

test('测试选桌仅店员可用；顾客余额明细不含操作店员标识', async () => {
  mock.__reset();
  const s = mock.__store();
  s.users = {
    boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 },
    cust: { _id: 'cust', role: 'customer' },
  };
  s.tables = { t1: { _id: 't1', name: '1号桌' } };
  assert.equal((await callAs('cust', 'tableList')).ok, false);
  assert.equal((await callAs('boss', 'tableList')).ok, true);
  s.ledger = {
    L1: {
      _id: 'L1',
      openid: 'cust',
      type: 'adjustment',
      operator: 'boss',
      amount: 100,
      walletDelta: 100,
      createdAt: 1,
    },
  };
  const w = await callAs('cust', 'wallet');
  assert.equal(w.ok, true);
  assert.equal('operator' in w.data.ledger[0], false);
});

test('补货后退前一天未制作的单：不把库存加回当天；补货前当天下的单不受影响', async () => {
  mock.__reset();
  const s = mock.__store();
  s.users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  s.products = {
    p: {
      _id: 'p',
      name: '面包',
      onSale: true,
      skus: [{ id: 's', name: '默认', price: 300, stock: 1, dailyStock: 10 }],
    },
  };
  const order = (id, createdAt) => ({
    _id: id,
    orderNo: id,
    openid: 'c',
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    status: 'paid',
    schemaVersion: 3,
    createdAt,
    total: 300,
    goodsAmount: 300,
    paidAmount: 300,
    refundAmount: 0,
    shippingFee: 0,
    paymentIds: [id],
    preparationStatus: 'queued',
    mock: true,
    items: [
      { lineId: 'p:s', productId: 'p', skuId: 's', qty: 1, price: 300, netAmount: 300, inventorySource: 'product' },
    ],
  });
  const pay1 = (id) => ({
    _id: id,
    paymentNo: id,
    openid: 'c',
    amount: 300,
    method: 'wechat',
    status: 'paid',
    transactionId: 'MOCK',
    mock: true,
    purpose: 'order',
    orderId: id,
    refundedAmount: 0,
    reservedRefundAmount: 0,
  });
  s.orders = { y1: order('y1', Date.now() - 86400e3) };
  s.payments = { y1: pay1('y1') };
  await catalog.restock();
  assert.equal(mock.__store().products.p.skus[0].stock, 10);
  await finance.refundOrder('boss', { id: 'y1', requestId: 'a' });
  assert.equal(mock.__store().products.p.skus[0].stock, 10, '昨天的单退款不加回今天');
  const st = mock.__store();
  st.orders.t1 = order('t1', Date.now() + 1000);
  st.payments.t1 = pay1('t1');
  await finance.refundOrder('boss', { id: 't1', requestId: 'b' });
  assert.equal(mock.__store().products.p.skus[0].stock, 11, '补货后下的单退款正常返库');
});

test('补货期间有人下单：检测到库存变化后重新统计占用，不会多卖', async () => {
  mock.__reset();
  const s = mock.__store();
  s.products = {
    p1: {
      _id: 'p1',
      name: '面包',
      onSale: true,
      skus: [{ id: 's1', name: '默认', price: 100, stock: 6, dailyStock: 10 }],
    },
  };
  s.orders = {};
  // 在补货统计占用之后、写入之前插入一张未付款单（扣2份）
  let injected = false;
  const db = mock.database();
  const origRun = db.runTransaction;
  db.runTransaction = function (fn) {
    if (!injected) {
      injected = true;
      const st = mock.__store();
      st.orders.n1 = { _id: 'n1', status: 'unpaid', source: 'menu', items: [{ productId: 'p1', skuId: 's1', qty: 2 }] };
      st.products.p1.skus[0].stock -= 2;
    }
    return origRun.call(this, fn);
  };
  try {
    await catalog.restock();
  } finally {
    db.runTransaction = origRun;
  }
  assert.equal(mock.__store().products.p1.skus[0].stock, 8, '每日10份减去新下单占用2份');
});

test('改单减少补货前下单的商品：不返回当天库存', async () => {
  mock.__reset();
  const st = mock.__store();
  st.products = {
    p: {
      _id: 'p',
      name: '面包',
      onSale: true,
      skus: [{ id: 's', name: '默认', price: 300, stock: 10, dailyStock: 10, restockedAt: Date.now() }],
    },
  };
  const o = { _id: 'q1', createdAt: Date.now() - 86400e3, source: 'menu', items: [] };
  const back = await mock
    .database()
    .runTransaction((tx) => finance.sameDayItems(tx, o, [{ productId: 'p', skuId: 's', qty: 3 }]));
  assert.equal(back.length, 0);
});

test('重新拉起微信支付复用首次的失效时间参数', async () => {
  mock.__reset();
  const s = mock.__store();
  const t = Date.now();
  s.orders = {
    x1: {
      _id: 'x1',
      orderNo: 'x1',
      openid: 'c',
      status: 'unpaid',
      currentPaymentId: 'x1',
      expireAt: t + 3 * 60e3,
      total: 100,
      items: [{ name: '面包' }],
    },
  };
  s.payments = {
    x1: {
      _id: 'x1',
      paymentNo: 'x1',
      openid: 'c',
      amount: 100,
      status: 'unpaid',
      environment: 'live',
      purpose: 'order',
      orderId: 'x1',
      expireAt: t + 3 * 60e3,
    },
  };
  await withLivePay(async () => {
    await finance.payOrder('c', { id: 'x1' });
    const realNow = Date.now;
    Date.now = () => realNow() + 60e3;
    try {
      await finance.payOrder('c', { id: 'x1' });
    } finally {
      Date.now = realNow;
    }
  });
  const calls = mock.__state.payCalls.filter((c) => c.outTradeNo === 'x1');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].timeExpire, calls[1].timeExpire);
});

test('余额对账按时间预算分段续跑，最终核完并发现差异', async () => {
  mock.__reset();
  const s = mock.__store();
  s.users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  s.ledger = {};
  for (let i = 0; i < 250; i++) {
    s.users['u' + i] = { _id: 'u' + i, balance: 5, walletVersion: 1 };
    s.ledger['l' + i] = { _id: 'l' + i, openid: 'u' + i, walletDelta: i === 7 ? 4 : 5, createdAt: i };
  }
  let ticks = 0;
  const r1 = await finance.walletReconcile(null, () => ticks++ < 1);
  assert.equal(r1.done, false);
  let r;
  let guard = 0;
  do {
    r = await finance.walletReconcile(null, () => true);
  } while (!r.done && guard++ < 5);
  assert.equal(r.done, true);
  assert.equal(r.checked, 251);
  assert.deepEqual(
    r.differences.map((d) => d.openid),
    ['u7'],
  );
});

test('满减单部分退款后只改备注：不产生差价，保留原明细与已退数量', async () => {
  mock.__reset();
  const shop = require(path.join(API_DIR, 'shop.config.js'));
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  const s = mock.__store();
  s.users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  const policy = {
    fullReduceTiers: [{ over: 2000, off: 400 }],
    shippingFee: 0,
    freeShippingOver: 0,
    latitude: 0,
    longitude: 0,
    deliveryTiers: [],
    deliveryMaxM: 5000,
    deliveryFreeOver: 0,
    groupFreeShipping: false,
  };
  s.products = {
    p: {
      _id: 'p',
      name: '面包',
      onSale: true,
      pickup: true,
      skus: [{ id: 's', name: '默认', price: 1200, stock: 10 }],
    },
  };
  s.orders = {
    d1: {
      _id: 'd1',
      orderNo: 'd1',
      openid: 'c',
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'pickup',
      status: 'paid',
      schemaVersion: 3,
      version: 1,
      mock: true,
      transactionId: 'MOCK',
      pricingPolicy: policy,
      preparationStatus: 'queued',
      goodsAmount: 2400,
      discountAmount: 400,
      shippingFee: 0,
      total: 2000,
      paidAmount: 2000,
      refundAmount: 1000,
      shippingRefundedAmount: 0,
      paymentIds: ['d1'],
      items: [
        {
          lineId: 'p:s',
          productId: 'p',
          skuId: 's',
          name: '面包',
          qty: 2,
          price: 1200,
          goodsAmount: 2400,
          discountAmount: 400,
          netAmount: 2000,
          refundedQty: 1,
          refundedAmount: 1000,
          inventorySource: 'product',
        },
      ],
    },
  };
  const preview = await changesLib.previewOrderChange('boss', { id: 'd1', remark: '晚点来拿' });
  assert.equal(preview.difference, 0);
  await changesLib.createOrderChange('boss', {
    id: 'd1',
    remark: '晚点来拿',
    quoteToken: preview.quoteToken,
    requestId: 'x',
  });
  const o = mock.__store().orders.d1;
  assert.equal(o.remark, '晚点来拿');
  assert.equal(o.items[0].refundedQty, 1);
  assert.equal(o.discountAmount, 400);
  assert.equal(o.status, 'paid');
});

test('未发货的邮寄/跑腿单不能在后台直接标完成', async () => {
  mock.__reset();
  mock.__store().users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  mock.__store().orders = {
    e1: { _id: 'e1', openid: 'c', source: 'group', mode: 'takeout', fulfillment: 'express', status: 'paid', items: [] },
  };
  const r = await callAs('boss', 'completeOrder', { id: 'e1' });
  assert.equal(r.ok, false);
  assert.match(r.msg, /还没发货/);
});

test('补货后编辑商品保留补货标记；快速改库存按实有数量扣除未付款占用；顾客订单不含店员标识', async () => {
  mock.__reset();
  const s = mock.__store();
  s.products = {
    p: {
      _id: 'p',
      name: '面包',
      onSale: true,
      skus: [{ id: 's', name: '默认', price: 300, stock: 10, dailyStock: 10, restockedAt: 123 }],
    },
  };
  await catalog.saveProduct({
    product: { _id: 'p', skus: [{ id: 's', name: '默认', price: 350, stock: 10, stockBase: 10, dailyStock: 10 }] },
  });
  assert.equal(mock.__store().products.p.skus[0].restockedAt, 123);
  mock.__store().orders = {
    u1: { _id: 'u1', status: 'unpaid', source: 'menu', openid: 'c', items: [{ productId: 'p', skuId: 's', qty: 3 }] },
  };
  await catalog.saveProduct({
    product: { _id: 'p', skus: [{ id: 's', name: '默认', price: 350, stock: 10, physicalStock: 10, dailyStock: 10 }] },
  });
  assert.equal(mock.__store().products.p.skus[0].stock, 7, '实有10份，3份被未付款单占着');
  const o = orders.stripOrder({
    _id: 'o',
    openid: 'c',
    status: 'paid',
    items: [],
    readyBy: 'staff1',
    verificationBy: 'staff1',
    preparingBy: 'staff1',
  });
  assert.equal('readyBy' in o || 'verificationBy' in o || 'preparingBy' in o, false);
});

test('抢购高峰事务写冲突：自动退避重试成功；持续冲突给顾客友好提示；业务错误不重试', async () => {
  mock.__reset();
  const common = require(path.join(API_DIR, 'lib/common.js'));
  const db = mock.database();
  const orig = db.runTransaction;
  let fails = 2,
    runs = 0;
  db.runTransaction = function (fn) {
    runs++;
    if (fails-- > 0) return Promise.reject(new Error('DATABASE_TRANSACTION_CONFLICT'));
    return orig.call(this, fn);
  };
  try {
    assert.equal(await common.txn(async () => 'ok'), 'ok');
    assert.equal(runs, 3);
    fails = 99;
    runs = 0;
    await assert.rejects(
      common.txn(async () => 'x'),
      (e) => e.code === 409 && /人有点多/.test(e.message),
    );
    assert.equal(runs, 4);
    fails = 0;
    runs = 0;
    await assert.rejects(
      common.txn(async () => {
        throw new common.BizError('卖完啦');
      }),
      /卖完啦/,
    );
    assert.equal(runs, 1);
  } finally {
    db.runTransaction = orig;
  }
});

test('事务只重试冲突类错误：文档不存在等错误原样抛出不重试；重试不会重复发送发货通知', async () => {
  const common = require(path.join(API_DIR, 'lib/common.js'));
  const db = mock.database();
  const orig = db.runTransaction;
  let runs = 0;
  db.runTransaction = function () {
    runs++;
    return Promise.reject(new Error('document not exists'));
  };
  try {
    await assert.rejects(
      common.txn(async () => 1),
      /document not exists/,
    );
    assert.equal(runs, 1);
  } finally {
    db.runTransaction = orig;
  }
  // 发货通知：第一次事务提交冲突后重跑，通知只发一次
  mock.__reset();
  mock.__state.msgCalls = [];
  const s = mock.__store();
  s.shipments = {
    S: { _id: 'S', fulfillment: 'express', state: 'awaiting_pickup', orderIds: ['o'], waybill: 'W', carrier: 'sf' },
  };
  s.orders = {
    o: {
      _id: 'o',
      openid: 'c',
      source: 'group',
      fulfillment: 'express',
      status: 'paid',
      shipmentId: 'S',
      readyAt: 1,
      preparationStatus: 'ready',
      total: 100,
      paidAmount: 100,
      paidAt: 1,
      items: [{ lineId: 'l', productId: 'p', skuId: 's', name: '面包', qty: 1, price: 100 }],
    },
  };
  s.users = { boss: { _id: 'boss', role: 'admin', owner: true, createdAt: 1 } };
  const shop = require(path.join(API_DIR, 'shop.config.js'));
  const prevNotify = JSON.parse(JSON.stringify(shop.NOTIFY));
  shop.NOTIFY.shipped = { id: 'T1', fields: { thing1: 'items' } };
  let first = true;
  db.runTransaction = function (fn) {
    if (first) {
      first = false;
      return orig.call(this, async (tx) => {
        await fn(tx);
        throw new Error('DATABASE_TRANSACTION_CONFLICT');
      });
    }
    return orig.call(this, fn);
  };
  try {
    await fulfillment.markShipmentHandover('boss', { id: 'S' });
  } finally {
    db.runTransaction = orig;
    shop.NOTIFY = prevNotify;
  }
  assert.equal(mock.__state.msgCalls.length, 1, '重试后发货通知只发一次');
});
