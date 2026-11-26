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
const orders = require('../../cloudfunctions/api/lib/orders');
const finance = require('../../cloudfunctions/api/lib/finance');
const changes = require('../../cloudfunctions/api/lib/changes');
const rawCreateChange = changes.createOrderChange; // O14：改单必须带预览报价凭证，测试按前端流程先预览再提交
const previewToken = async (op, p) => (await changes.previewOrderChange(op, p).catch(() => ({}))).quoteToken || '';
changes.createOrderChange = async (op, p = {}) =>
  rawCreateChange(op, p.quoteToken !== undefined ? p : { ...p, quoteToken: await previewToken(op, p) });
// 下单必须带 quoteToken：旧用例按顾客流程先取报价再提交（报价失败时由 createOrder 报原本的错误）。
const rawCreateOrder = orders.createOrder;
orders.createOrder = async (openid, p = {}) =>
  rawCreateOrder(
    openid,
    p.quoteToken !== undefined
      ? p
      : { ...p, quoteToken: (await orders.checkoutQuote(openid, p).catch(() => ({}))).quoteToken || '' },
  );
async function put(coll, id, data) {
  await C(coll).doc(id).set({ data });
}
async function setup() {
  mock.__reset();
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('products', 'q', {
    name: '新商品',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1800, stock: 10 }],
  });
  await put('settings', 'shop', { rechargeOpen: true, topupTiers: [10000] });
}
async function paid(qty = 2) {
  const o = await orders.createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
  });
  await finance.payOrder('alice', { id: o._id });
  return o;
}
test.beforeEach(setup);

test('增量单改保留原明细、暂停履约，付款后才返旧SKU库存', async () => {
  const o = await paid();
  const c = await changes.createOrderChange('boss', {
    id: o._id,
    requestId: 'swap',
    items: [
      { productId: 'p', skuId: 's', qty: 1 },
      { productId: 'q', skuId: 's', qty: 1 },
    ],
  });
  assert.equal(c.difference, 600);
  assert.equal(c.status, 'awaiting_payment');
  assert.equal(mock.__store().orders[o._id].items.length, 1);
  assert.equal(mock.__store().orders[o._id].financialLock, true);
  assert.equal(mock.__store().products.p.skus[0].stock, 28);
  assert.equal(mock.__store().products.q.skus[0].stock, 9);
  await changes.payChange('alice', { id: c._id });
  const current = mock.__store().orders[o._id];
  assert.equal(current.items.length, 2);
  assert.equal(current.total, 3000);
  assert.equal(current.paidAmount, 3000);
  assert.equal(current.financialLock, false);
  assert.equal(mock.__store().products.p.skus[0].stock, 29);
  assert.equal(mock.__store().payments[o._id].amount, 2400, '原微信金额永久保留');
  await changes.confirmChange('alice', { id: c._id });
  assert.equal(mock.__store().products.p.skus[0].stock, 29);
});
test('退款型改单按原活动门槛重算，当前价格与新活动不改老单', async () => {
  mock.__store().settings.shop.fullReduceTiers = [{ over: 2000, off: 500 }];
  const o = await paid();
  assert.equal(o.total, 1900);
  mock.__store().settings.shop.fullReduceTiers = [{ over: 100, off: 99 }];
  mock.__store().products.p.skus[0].price = 9999;
  const preview = await changes.previewOrderChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  assert.equal(preview.difference, -700);
  assert.equal(preview.total, 1200);
  const c = await changes.createOrderChange('boss', {
    id: o._id,
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
    quoteToken: preview.quoteToken,
  });
  assert.equal(c.status, 'applied');
  assert.equal(mock.__store().orders[o._id].refundAmount, 700);
  assert.equal(mock.__store().products.p.skus[0].stock, 29);
  assert.equal((await finance.wallet('alice')).netConsumption, 1200);
});
test('补款过期撤销只释放新增库存，原订单恢复', async () => {
  const o = await paid();
  const c = await changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 3 }] });
  assert.equal(mock.__store().products.p.skus[0].stock, 27);
  mock.__store().order_changes[c._id].expireAt = Date.now() - 1;
  await changes.maintenance();
  assert.equal(mock.__store().order_changes[c._id].status, 'cancelled');
  assert.equal(mock.__store().orders[o._id].items[0].qty, 2);
  assert.equal(mock.__store().products.p.skus[0].stock, 28);
  assert.equal(mock.__store().orders[o._id].financialLock, false);
});
test('多次补款可不同付款渠道，退款依次原路返回', async () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  const topup = await finance.createTopup('alice', { amount: 10000 });
  await finance.payTopup('alice', { id: topup._id });
  mock.__state.paidOrders.add(topup.paymentId);
  await finance.verifyPayment(topup.paymentId);
  const o = await orders.createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  const c = await changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 2 }] });
  await changes.payChange('alice', { id: c._id, method: 'balance' });
  assert.equal((await finance.wallet('alice')).balance, 8800);
  const current = mock.__store().orders[o._id];
  const r = await finance.refundOrder('boss', { id: o._id, items: [{ lineId: current.items[0].lineId, qty: 2 }] });
  assert.equal(r.status, 'success');
  assert.deepEqual(
    r.allocations.map((a) => a.method),
    ['balance', 'wechat'],
  );
  assert.equal((await finance.wallet('alice')).balance, 10000);
  assert.equal(mock.__store().products.p.skus[0].stock, 30);
  assert.equal(
    mock.__state.payCalls.filter((p) => p.refund).at(-1).refund.totalFee,
    1200,
    '退款使用原支付金额而非新总额',
  );
});
test('撤销补款晚到微信付款自动退，不改原单库存', async () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  const o = await orders.createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
  });
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  const c = await changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 3 }] });
  await changes.payChange('alice', { id: c._id });
  await changes.cancelOrderChange('boss', { id: c._id });
  mock.__state.paidOrders.add(c.paymentId);
  await finance.verifyPayment(c.paymentId);
  assert.equal(mock.__store().order_changes[c._id].status, 'cancelled');
  assert.equal(mock.__store().orders[o._id].items[0].qty, 2);
  assert.equal(mock.__store().products.p.skus[0].stock, 28);
  assert.equal(mock.__store().payments[c.paymentId].refundedAmount, 1200);
  await finance.verifyPayment(c.paymentId);
  assert.equal(mock.__store().payments[c.paymentId].refundedAmount, 1200);
});
test('进行中改单与其他改单、退款互斥，制作后禁止改单', async () => {
  const o = await paid();
  await changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 3 }] });
  await assert.rejects(
    changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'q', skuId: 's', qty: 1 }] }),
    /进行中/,
  );
  await assert.rejects(
    finance.refundOrder('boss', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }] }),
    /进行中/,
  );
  const other = await paid();
  mock.__store().orders[other._id].preparationStatus = 'preparing';
  await assert.rejects(
    changes.previewOrderChange('boss', { id: other._id, items: [{ productId: 'p', skuId: 's', qty: 1 }] }),
    /制作/,
  );
});
test('团购只能原团商品，单改新增占用只影响团库存', async () => {
  await put('groups', 'g', {
    title: '团',
    startAt: Date.now() - 1000,
    endAt: Date.now() + 3600000,
    allowedFulfillments: ['pickup'],
    pickupStartAt: Date.now() + 1000,
    pickupEndAt: Date.now() + 7200000,
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock: 10, sold: 0 }],
  });
  const o = await orders.createOrder('alice', {
    source: 'group',
    groupId: 'g',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  await finance.payOrder('alice', { id: o._id });
  await assert.rejects(
    changes.previewOrderChange('boss', { id: o._id, items: [{ productId: 'q', skuId: 's', qty: 1 }] }),
    /原团内/,
  );
  const c = await changes.createOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 2 }] });
  await changes.payChange('alice', { id: c._id });
  assert.equal(mock.__store().groups.g.items[0].sold, 2);
  assert.equal(mock.__store().products.p.skus[0].stock, 30);
});
test('整单减到零退款终结，报价变化需要重新确认', async () => {
  const o = await paid();
  const preview = await changes.previewOrderChange('boss', {
    id: o._id,
    items: [{ productId: 'q', skuId: 's', qty: 1 }],
  });
  mock.__store().products.q.skus[0].price = 2000;
  await assert.rejects(
    changes.createOrderChange('boss', {
      id: o._id,
      items: [{ productId: 'q', skuId: 's', qty: 1 }],
      quoteToken: preview.quoteToken,
    }),
    /报价已变化/,
  );
  const c = await changes.createOrderChange('boss', { id: o._id, items: [] });
  assert.equal(c.status, 'applied');
  assert.equal(mock.__store().orders[o._id].status, 'refunded');
  assert.equal(mock.__store().products.p.skus[0].stock, 30);
});

test('评审3 P2-8：退款与改单入口统一用 hasFinancialLock，历史锁字段（refundLock / activeChangeId 等）同样拦住', async () => {
  for (const legacy of ['changeLock', 'refundLock', 'activeChangeId', 'activeRefundId']) {
    await setup();
    const o = await paid();
    await C('orders')
      .doc(o._id)
      .update({ data: { [legacy]: 'OLD' } });
    const line = mock.__store().orders[o._id].items[0];
    await assert.rejects(
      finance.refundOrder('boss', { id: o._id, items: [{ lineId: line.lineId, qty: 1 }], requestId: 'lk-' + legacy }),
      /进行中的改单或退款/,
      legacy + ' 退款',
    );
    await assert.rejects(
      changes.previewOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 1 }] }),
      /进行中的改单或退款/,
      legacy + ' 改单',
    );
    assert.equal(mock.__store().refunds, undefined, legacy + ' 不应预留退款');
  }
  const fs = require('fs');
  const path = require('path');
  const lib = path.join(__dirname, '../../cloudfunctions/api/lib');
  // fix/eng4：finance 拆到 lib/finance/ 后逐个子模块检查
  const files = [
    'changes.js',
    'change-commit.js',
    ...fs.readdirSync(path.join(lib, 'finance')).map((x) => 'finance/' + x),
  ];
  for (const f of files) {
    const src = fs.readFileSync(path.join(__dirname, '../../cloudfunctions/api/lib', f), 'utf8');
    assert.doesNotMatch(
      src,
      /o\.pendingChangeId \|\| o\.pendingRefundId \|\| o\.financialLock/,
      f + ' 不再另写资金锁判断',
    );
  }
});
