// 评审4-code P2-2 / P3-8：内存 SDK 的事务默认与真实云数据库一致（乐观、快照隔离、写集冲突、冲突自动重跑 2 次、失败只丢本事务写集）。
// 前半是 mock 自身的语义回归（评审复现 mock-fidelity 的两处失真改为断言真实语义），后半是余额并发支付、改单对退款并发的业务不变量。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, lib } = require('./helpers');
const shop = require('../../cloudfunctions/api/shop.config');
const common = lib('common');
const orders = lib('orders');
const finance = lib('finance');
const changes = lib('changes');
const fulfillment = lib('fulfillment');

const db = mock.database();
const store = () => mock.__store();
const tick = () => new Promise((r) => setImmediate(r));
const put = (c, id, data) => common.C(c).doc(id).set({ data });
const originalError = console.error;
const realProviderReady = fulfillment.providerReady;
test.beforeEach(() => {
  mock.__reset();
  common.resetSecretCache();
  console.error = () => {};
  fulfillment.providerReady = async () => ({ ready: true });
});
test.afterEach(() => {
  console.error = originalError;
  fulfillment.providerReady = realProviderReady;
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
});

// ---------- mock 语义 ----------
test(
  '默认事务语义：乐观 + 交错让出 + 冲突重跑 2 次',
  { skip: process.env.SHIYI_TX === 'serial' ? 'SHIYI_TX=serial 对照模式' : false },
  () => {
    assert.equal(mock.__state.txMode, 'optimistic');
    assert.equal(mock.__state.txYield, true);
    assert.equal(mock.__state.txRetries, 2);
  },
);

for (const mode of ['optimistic', 'serial']) {
  test(mode + '：事务失败只回滚本事务的写集，事务进行期间别人在事务外写的无关文档保留', async () => {
    mock.__state.txMode = mode;
    await put('orders', 'A', { status: 'unpaid' });
    const tx = db.runTransaction(async (t) => {
      await t.collection('orders').doc('A').get();
      await t
        .collection('orders')
        .doc('A')
        .update({ data: { status: 'paid' } });
      await tick();
      await tick();
      throw new Error('业务失败');
    });
    await tick();
    await put('users', 'B', { name: 'b' });
    await assert.rejects(tx, /业务失败/);
    assert.deepEqual(store().users.B, { _id: 'B', name: 'b' }, '无关写入保留');
    assert.equal(store().orders.A.status, 'unpaid', '本事务写过的文档恢复');
  });
}

test('事务读过并要写的文档被事务外写接口改过：提交报 -502001；不重跑时不丢失那次更新', async () => {
  Object.assign(mock.__state, { txMode: 'optimistic', txYield: true, txRetries: 0 });
  await put('products', 'p', { stock: 10 });
  const tx = db.runTransaction(async (t) => {
    const { data } = await t.collection('products').doc('p').get();
    await tick();
    await tick();
    await t
      .collection('products')
      .doc('p')
      .update({ data: { stock: data.stock - 1 } });
  });
  await tick();
  await db
    .collection('products')
    .doc('p')
    .update({ data: { stock: db.command.inc(-5) } });
  await assert.rejects(tx, (e) => e.errCode === -502001);
  assert.equal(store().products.p.stock, 5, '事务外的 -5 保留，事务的 -1 没有覆盖它');
});

test('同上，默认重跑：冲突后重跑读到新值，两次扣减都生效', async () => {
  Object.assign(mock.__state, { txMode: 'optimistic', txYield: true, txRetries: 2 });
  await put('products', 'p', { stock: 10 });
  const before = mock.__txStats();
  const tx = db.runTransaction(async (t) => {
    const { data } = await t.collection('products').doc('p').get();
    await tick();
    await t
      .collection('products')
      .doc('p')
      .update({ data: { stock: data.stock - 1 } });
  });
  await tick();
  await db
    .collection('products')
    .doc('p')
    .update({ data: { stock: db.command.inc(-5) } });
  await tx;
  assert.equal(store().products.p.stock, 4);
  assert.ok(mock.__txStats().retries > before.retries);
});

test('事务内读到自己的写；只读文档不进冲突判断（快照隔离允许写偏斜，用例能观察到）', async () => {
  Object.assign(mock.__state, { txMode: 'optimistic', txYield: true, txRetries: 0 });
  await put('guard', 'g', { open: true });
  await put('orders', 'o', { n: 0 });
  const tx = db.runTransaction(async (t) => {
    await t
      .collection('orders')
      .doc('o')
      .update({ data: { n: 1 } });
    assert.equal((await t.collection('orders').doc('o').get()).data.n, 1, '读到自己的写');
    const { data } = await t.collection('guard').doc('g').get();
    await tick();
    await tick();
    if (data.open)
      await t
        .collection('orders')
        .doc('o')
        .update({ data: { n: 2 } });
  });
  await tick();
  await db
    .collection('guard')
    .doc('g')
    .update({ data: { open: false } });
  await tx;
  assert.equal(store().orders.o.n, 2, '只读的 guard 被改不报冲突：业务要防写偏斜就得把守卫文档也写进写集');
  assert.equal(store().guard.g.open, false);
});

test('事务失败（含冲突重跑用尽）不落任何写入', async () => {
  Object.assign(mock.__state, { txMode: 'optimistic', txYield: true, txRetries: 1, txConflicts: 2 });
  await put('orders', 'o', { n: 0 });
  await assert.rejects(
    db.runTransaction((t) =>
      t
        .collection('orders')
        .doc('o')
        .update({ data: { n: 9 } }),
    ),
    (e) => e.errCode === -502001,
  );
  assert.equal(store().orders.o.n, 0);
  assert.equal(store().x, undefined, '事务失败不建集合');
});

test('事务内只允许 doc()：where / add / 集合级 update 直接抛错（两种模式）', async () => {
  for (const mode of ['optimistic', 'serial']) {
    mock.__state.txMode = mode;
    for (const f of [
      (t) => t.collection('x').where({}),
      (t) => t.collection('x').add({ data: {} }),
      (t) => t.collection('x').update({ data: {} }),
    ])
      await assert.rejects(
        db.runTransaction(async (t) => f(t)),
        /事务内不支持/,
        mode,
      );
  }
});

test('getHook 第三个参数区分事务内读（inTx）', async () => {
  await put('c', 'a', { n: 1 });
  const seen = [];
  mock.__state.getHook = (n, id, info) => {
    seen.push(info.inTx);
    return null;
  };
  await db.collection('c').doc('a').get();
  mock.__state.txMode = 'optimistic';
  await db.runTransaction((t) => t.collection('c').doc('a').get());
  mock.__state.txMode = 'serial';
  await db.runTransaction((t) => t.collection('c').doc('a').get());
  assert.deepEqual(seen, [false, true, false], '串行模式事务直接走普通读');
});

// ---------- 业务：余额并发支付（评审复现 probe-balance 收为正式用例） ----------
async function shopWithProduct() {
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  shop.UNPAID_ORDER_LIMIT = 0;
  mock.__state.openid = 'alice';
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', { latitude: 30, longitude: 120 });
}
async function create(qty = 1) {
  mock.__state.openid = 'alice';
  const p = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty }] };
  const q = await orders.checkoutQuote('alice', p);
  return orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
}

test('P3-8 余额只够一单时两单并发余额支付：只成功一单，余额不为负，扣款流水与余额一致', async () => {
  await shopWithProduct();
  await put('users', 'alice', { role: 'customer', mockBalance: 1200, balance: 1200 });
  const a = await create();
  const b = await create();
  const rs = await Promise.allSettled([a, b].map((o) => finance.payOrder('alice', { id: o._id, method: 'balance' })));
  const paid = Object.values(store().orders).filter((o) => o.status === 'paid');
  assert.equal(paid.length, 1, JSON.stringify(rs.map((r) => (r.reason ? r.reason.message : 'ok'))));
  const u = store().users.alice;
  for (const k of ['balance', 'mockBalance']) assert.ok((u[k] || 0) >= 0, k + ' 不为负');
  const failed = rs.find((r) => r.status === 'rejected');
  assert.ok(failed, '另一单被拒');
  assert.match(failed.reason.message, /余额不足/);
});

// ---------- 业务：改单与退款并发（真实收款模式） ----------
async function livePaid(qty) {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  const o = await create(qty);
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  return store().orders[o._id];
}
function assertMoneyConsistent(orderId) {
  const p = store().payments[orderId];
  const o = store().orders[orderId];
  const ok = Object.values(store().refunds || {}).filter((r) => r.orderId === orderId && r.status === 'success');
  assert.equal(p.reservedRefundAmount || 0, 0, '预留额度归零');
  assert.ok((p.refundedAmount || 0) <= p.amount, '累计退款不超过实付');
  assert.equal(
    p.refundedAmount || 0,
    ok.reduce((s, r) => s + r.amount, 0),
    '已退额 = 成功退款合计',
  );
  assert.equal(o.refundAmount || 0, p.refundedAmount || 0, '订单累计退款 = 付款已退额');
  assert.ok(!o.pendingRefundId, '没有悬空的退款锁');
}

for (const refundFirst of [false, true]) {
  test(
    'P3-8 改单（减量退差价）与整单退款并发（' +
      (refundFirst ? '退款先发' : '改单先发') +
      '）：只成一个，资金不多退、记账一致',
    async () => {
      await shopWithProduct();
      await put('users', 'alice', { role: 'customer' });
      const o = await livePaid(2);
      const line = o.items[0].lineId;
      const change = { id: o._id, requestId: 'chg-1', items: [{ productId: 'p', skuId: 's', qty: 1 }] };
      const preview = await changes.previewOrderChange('boss', change);
      const jobs = [
        () => changes.createOrderChange('boss', { ...change, quoteToken: preview.quoteToken }),
        () => finance.refundOrder('staff', { id: o._id, items: [{ lineId: line, qty: 2 }], requestId: 'rf-1' }),
      ];
      if (refundFirst) jobs.reverse();
      const rs = await Promise.allSettled(jobs.map((f) => f()));
      const why = JSON.stringify(rs.map((r) => (r.reason ? r.reason.message : 'ok')));
      assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1, why);
      assert.match(rs.find((r) => r.status === 'rejected').reason.message, /进行中的改单或退款|已退|改单/, why);
      assertMoneyConsistent(o._id);
      const applied = Object.values(store().order_changes || {}).filter(
        (c) => c.orderId === o._id && c.status === 'applied',
      );
      const refunded = store().payments[o._id].refundedAmount;
      if (applied.length) assert.equal(refunded, 1200, '改单生效：只退差价');
      else assert.equal(refunded, 2400, '整单退款生效：改单未生效');
      assert.equal(store().orders[o._id].financialLock || false, false, '资金锁已释放');
    },
  );
}

// ---------- 业务：核销与退款并发（模拟收款环境） ----------
for (const refundFirst of [false, true]) {
  test(
    'P3-8 核销与整单退款并发（' +
      (refundFirst ? '退款先发' : '核销先发') +
      '）：核销记录不会落在退款锁期间，库存只按实际顺序处理',
    async () => {
      await shopWithProduct();
      await put('users', 'alice', { role: 'customer' });
      const o = await create(2);
      await finance.payOrder('alice', { id: o._id });
      await fulfillment.readyOrder('boss', { id: o._id });
      const code = store().orders[o._id].verificationCode;
      const line = store().orders[o._id].items[0].lineId;
      const jobs = [
        () => fulfillment.verifyOrder('staff', { code }),
        () => finance.refundOrder('boss', { id: o._id, items: [{ lineId: line, qty: 2 }], requestId: 'rf-v' }),
      ];
      if (refundFirst) jobs.reverse();
      const rs = await Promise.allSettled(jobs.map((f) => f()));
      const why = JSON.stringify(rs.map((r) => (r.reason ? r.reason.message : 'ok')));
      const verifications = Object.values(store().verifications || {});
      const after = store().orders[o._id];
      assert.equal(after.status, 'refunded', why);
      assert.ok(!after.pendingRefundId && !after.financialLock, '没有悬空的锁');
      const stock = store().products.p.skus[0].stock;
      if (verifications.length) {
        // 先核销（交付）后退款：核销记录按交付时的全部数量，已交付的商品不自动返库
        assert.equal(verifications.length, 1);
        assert.equal(verifications[0].items[0].qty, 2, why);
        assert.equal(stock, 28, why);
      } else {
        // 退款先落账：核销被拒，未交付的商品返库
        assert.ok(
          rs.some((r) => r.status === 'rejected'),
          why,
        );
        assert.equal(stock, 30, why);
      }
    },
  );
}

// ---------- 业务：批量安排配送与退款并发（真实收款模式） ----------
for (const refundFirst of [false, true]) {
  test(
    'P3-8 批量安排配送与整单退款并发（' + (refundFirst ? '退款先发' : '发货先发') + '）：只成一个，不会既有运单又退款',
    async () => {
      shop.MCH_ID = 'merchant';
      shop.MOCK_PAY = false;
      await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
      const c = {
        version: 'iv_test',
        kuaidi100: {
          enabled: true,
          key: 'k',
          secret: 's',
          printerId: 'pr',
          callbackUrl: 'https://example.test/l',
          defaultWeightKg: 1,
          trackingEnabled: true,
          sender: { name: '面包店', phone: '13800000000', address: '地址' },
          carriers: [{ code: 'shunfeng', name: '顺丰速运', partnerId: 'x', partnerKey: 'y', tempId: 'z' }],
        },
        dada: {},
      };
      await put('settings', 'integrations', c);
      await put('settings', c.version, c);
      await put('groups', 'g', { defaultCarrier: 'shunfeng' });
      await put('products', 'p', {
        name: '卷',
        onSale: true,
        skus: [{ id: 's', name: '单个', price: 1000, stock: 30 }],
      });
      await put('orders', 'o1', {
        orderNo: 'o1',
        openid: 'alice',
        source: 'group',
        groupId: 'g',
        fulfillment: 'express',
        status: 'paid',
        total: 2500,
        paidAmount: 2500,
        shippingFee: 500,
        refundAmount: 0,
        shippingRefundedAmount: 0,
        mock: false,
        transactionId: 'WX1',
        paymentMethod: 'wechat',
        currentPaymentId: 'o1',
        paymentIds: ['o1'],
        paidAt: 1,
        preparationStatus: 'queued',
        items: [
          {
            lineId: 'L',
            productId: 'p',
            skuId: 's',
            name: '卷',
            qty: 2,
            price: 1000,
            refundedQty: 0,
            netAmount: 2000,
            goodsAmount: 2000,
            inventorySource: 'product',
          },
        ],
        address: { name: '顾客', phone: '13900000000', province: '省', city: '市', district: '区', detail: '1号' },
      });
      await put('payments', 'o1', {
        paymentNo: 'o1',
        amount: 2500,
        openid: 'alice',
        purpose: 'order',
        targetId: 'o1',
        orderId: 'o1',
        method: 'wechat',
        status: 'paid',
        environment: 'live',
        refundedAmount: 0,
        reservedRefundAmount: 0,
        paidAt: 1,
        transactionId: 'WX1',
      });
      const jobs = [
        () => fulfillment.createShipmentBatch('boss', { orderIds: ['o1'], requestId: 'ship-1', carrier: 'shunfeng' }),
        () =>
          finance.refundOrder('boss', {
            id: 'o1',
            items: [{ lineId: 'L', qty: 2 }],
            shippingAmount: 500,
            requestId: 'rf-s',
          }),
      ];
      if (refundFirst) jobs.reverse();
      const rs = await Promise.allSettled(jobs.map((f) => f()));
      const why = JSON.stringify(rs.map((r) => (r.reason ? r.reason.message : 'ok')));
      assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1, why);
      const o = store().orders.o1;
      const shipments = Object.values(store().shipments || {});
      if (shipments.length) {
        assert.equal(o.shipmentId, shipments[0]._id);
        assert.equal(o.refundAmount || 0, 0, why);
        assert.equal(store().payments.o1.reservedRefundAmount || 0, 0, '没有悬空的退款预留');
      } else {
        assert.ok(!o.shipmentId && !o.fulfillmentLocked, why);
        assert.equal(o.refundAmount, 2500, why);
      }
      assert.ok(!o.pendingRefundId, '没有悬空的退款锁');
    },
  );
}
