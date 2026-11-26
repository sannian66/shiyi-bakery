const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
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
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('users', 'alice', { role: 'customer' });
  await put('categories', 'cat', { name: '欧包' });
  await put('products', 'p', {
    name: '卷',
    categoryId: 'cat',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('products', 'delivery-only', {
    name: '配送商品',
    onSale: true,
    dinein: false,
    pickup: false,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('tables', 't', { name: '1号桌' });
  await put('settings', 'shop', {
    rechargeOpen: true,
    topupTiers: [10000],
    memberLevels: [{ id: 'silver', name: '常客', threshold: 1000 }],
    latitude: 30,
    longitude: 120,
    deliveryTiers: [{ maxM: 5000, fee: 500 }],
    deliveryMaxM: 5000,
  });
}
const create = (qty = 1, extra = {}) =>
  orders.createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
    ...extra,
  });
async function topup() {
  const t = await finance.createTopup('alice', { amount: 10000, requestId: 'topup' });
  await finance.payTopup('alice', { id: t._id });
  return t;
}
test.beforeEach(setup);

test('等额充值及付款回调幂等，会员钱包仅返回本人记录', async () => {
  const t = await topup();
  await finance.markPaymentPaid(t.paymentId, 'MOCK');
  const w = await finance.wallet('alice');
  assert.equal(w.balance, 10000);
  assert.equal(w.ledger.length, 1);
  const other = await finance.wallet('other');
  assert.equal(other.balance, 0);
  assert.equal(other.ledger.length, 0);
  await assert.rejects(finance.payTopup('other', { id: t._id }), /不存在/);
  await assert.rejects(finance.createTopup('alice', { amount: 1 }), /档位/);
});
test('两个并发余额付款只能扣一次，库存不重复扣', async () => {
  await topup();
  const o = await create(2);
  await Promise.all([
    finance.payOrder('alice', { id: o._id, method: 'balance' }),
    finance.payOrder('alice', { id: o._id, method: 'balance' }),
  ]);
  assert.equal((await finance.wallet('alice')).balance, 7600);
  assert.equal(mock.__store().products.p.skus[0].stock, 28);
  assert.equal(Object.values(mock.__store().ledger).filter((l) => l.type === 'balance_consume').length, 1);
});
test('余额不足不扣款，仍可选择微信全额支付', async () => {
  const o = await create();
  await assert.rejects(finance.payOrder('alice', { id: o._id, method: 'balance' }), /余额不足/);
  assert.equal(mock.__store().payments[o._id].method, '');
  await finance.payOrder('alice', { id: o._id, method: 'wechat' });
  assert.equal(mock.__store().orders[o._id].status, 'paid');
});
test('按数量多次退款，累计上限、库存、消费及保级正确', async () => {
  await topup();
  const o = await create(3);
  await finance.payOrder('alice', { id: o._id, method: 'balance' });
  const lineId = o.items[0].lineId;
  const a = await finance.refundOrder('staff', { id: o._id, items: [{ lineId, qty: 1 }], requestId: 'r1' });
  assert.equal(a.amount, 1200);
  assert.equal(a.status, 'success');
  assert.equal(mock.__store().products.p.skus[0].stock, 28);
  await finance.refundOrder('staff', { id: o._id, items: [{ lineId, qty: 1 }], requestId: 'r1' });
  assert.equal(mock.__store().products.p.skus[0].stock, 28, '重复请求不再返库存');
  await finance.refundOrder('staff', { id: o._id, items: [{ lineId, qty: 2 }], requestId: 'r2' });
  assert.equal(mock.__store().products.p.skus[0].stock, 30);
  assert.equal((await finance.wallet('alice')).balance, 10000);
  assert.equal((await finance.wallet('alice')).netConsumption, 0);
  assert.equal((await finance.wallet('alice')).level.id, 'silver');
  await assert.rejects(finance.refundOrder('staff', { id: o._id, items: [{ lineId, qty: 1 }] }), /可退数量/);
});
test('已制作退款先不返库存，验收返库仅一次', async () => {
  const o = await create(2);
  await finance.payOrder('alice', { id: o._id });
  mock.__store().orders[o._id].preparationStatus = 'preparing';
  const r = await finance.refundOrder('staff', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }] });
  assert.equal(r.requiresReturn, true);
  assert.equal(mock.__store().products.p.skus[0].stock, 28);
  await finance.returnRefundStock('staff', { id: r._id });
  await finance.returnRefundStock('staff', { id: r._id });
  assert.equal(mock.__store().products.p.skus[0].stock, 29);
});
test('充值本金只退未消费来源，店员和顾客不能调用店主资金接口', async () => {
  const t = await topup();
  const o = await create(2);
  await finance.payOrder('alice', { id: o._id, method: 'balance' });
  await assert.rejects(finance.refundTopup('staff', { id: t._id, amount: 1000 }), /店主/);
  await assert.rejects(finance.financeLedger('alice'), /店主/);
  await assert.rejects(finance.refundTopup('boss', { id: t._id, amount: 10000 }), /未消费/);
  const r = await finance.refundTopup('boss', { id: t._id, amount: 7600, requestId: 'principal' });
  assert.equal(r.status, 'success');
  assert.equal((await finance.wallet('alice')).balance, 0);
  assert.equal((await finance.walletReconcile('boss')).differences.length, 0);
  await finance.refundOrder('staff', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 2 }] });
  assert.equal((await finance.wallet('alice')).balance, 2400);
  await finance.refundTopup('boss', { id: t._id, amount: 2400, requestId: 'restored-principal' });
  assert.equal((await finance.wallet('alice')).balance, 0);
});
test('微信查询付款金额不一致拒绝入账，正确回调仅入账一次', async () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  mock.__state.paidAmounts.set(o._id, o.total + 1);
  await assert.rejects(finance.verifyPayment(o._id), /金额/);
  assert.equal(mock.__store().orders[o._id].status, 'unpaid');
  mock.__state.paidAmounts.set(o._id, o.total);
  await finance.verifyPayment(o._id);
  await finance.verifyPayment(o._id);
  assert.equal(mock.__store().orders[o._id].paidAmount, o.total);
  assert.equal(Object.values(mock.__store().ledger).length, 1);
});
test('微信退款受理未到账时不更新商品库存，查询成功后再返库存', async () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  const rid = finance.operationId('F', 'staff', o._id, 'processing');
  const refundNo =
    'R' +
    crypto
      .createHash('sha256')
      .update(rid + o._id)
      .digest('hex')
      .slice(0, 27);
  mock.__state.refundStatuses.set(refundNo, 'PROCESSING');
  const r = await finance.refundOrder('staff', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'processing',
  });
  assert.equal(r.status, 'processing');
  assert.equal(mock.__store().products.p.skus[0].stock, 29);
  mock.__state.refundStatuses.set(refundNo, 'SUCCESS');
  await finance.processRefund(r._id);
  assert.equal(mock.__store().refunds[r._id].status, 'success');
  assert.equal(mock.__store().products.p.skus[0].stock, 30);
});
test('原价篡改无效，普通邮寄从直接接口也被拒绝', async () => {
  const o = await create(1, { items: [{ productId: 'p', skuId: 's', qty: 1, price: 1 }], total: 1 });
  assert.equal(o.total, 1200);
  await assert.rejects(
    orders.createOrder('alice', { type: 'mail', items: [{ productId: 'p', skuId: 's', qty: 1 }] }),
    /普通点单/,
  );
});
test('报价保留不可用方式和可选自取，越界不自动转邮寄', async () => {
  const q = await orders.checkoutQuote('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'courier',
    address: { name: '小明', phone: '13800000000', detail: '门牌', lat: 31, lng: 120 },
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  assert.equal(q.available, false);
  assert.equal(q.options.find((o) => o.fulfillment === 'pickup').available, true);
  const only = await orders.checkoutQuote('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'delivery-only', skuId: 's', qty: 1 }],
  });
  assert.equal(only.options.find((o) => o.fulfillment === 'pickup').available, false);
  assert.equal(only.options.find((o) => o.fulfillment === 'courier').requiresAddress, true);
});
test('单独退邮费不还商品库存，全退未产生费用自动退余运费', async () => {
  await put('groups', 'g', {
    title: '团',
    startAt: Date.now() - 1000,
    endAt: Date.now() + 3600000,
    allowedFulfillments: ['express'],
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock: 10, sold: 0 }],
  });
  const o = await orders.createOrder('alice', {
    source: 'group',
    groupId: 'g',
    mode: 'takeout',
    fulfillment: 'express',
    address: {
      name: '小明',
      phone: '13800000000',
      province: '浙江省',
      city: '杭州市',
      district: '西湖区',
      detail: '某路1号',
    },
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  await finance.payOrder('alice', { id: o._id });
  await finance.refundOrder('staff', { id: o._id, items: [], shippingAmount: 200, requestId: 'fee' });
  assert.equal(mock.__store().groups.g.items[0].sold, 1);
  const r = await finance.refundOrder('staff', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'all',
  });
  assert.equal(r.shippingAmount, o.shippingFee - 200);
  assert.equal(mock.__store().groups.g.items[0].sold, 0);
  assert.equal(mock.__store().products.p.skus[0].stock, 30, '团购不触碰普通库存');
});
test('微信未付款改用余额，原微信记录保留且晚到付款自动退回', async () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  const t = await finance.createTopup('alice', { amount: 10000 });
  await finance.payTopup('alice', { id: t._id });
  mock.__state.paidOrders.add(t.paymentId);
  await finance.verifyPayment(t.paymentId);
  const o = await create();
  await finance.payOrder('alice', { id: o._id, method: 'wechat' });
  await finance.payOrder('alice', { id: o._id, method: 'balance' });
  assert.equal((await finance.wallet('alice')).balance, 8800);
  assert.equal(mock.__store().payments[o._id].status, 'cancelled');
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  assert.equal(mock.__store().payments[o._id].refundedAmount, 1200);
  assert.equal(mock.__store().orders[o._id].paidAmount, 1200, '旧付款晚到不重复计入订单');
  assert.equal((await finance.wallet('alice')).balance, 8800);
});
test('新订单不允许无法归属商品的自由金额退款，核销后返库需验收', async () => {
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  await assert.rejects(finance.refundOrder('staff', { id: o._id, amount: 100 }), /商品数量/);
  mock.__store().orders[o._id].verificationAt = Date.now();
  const r = await finance.refundOrder('staff', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }] });
  assert.equal(r.requiresReturn, true);
  assert.equal(mock.__store().products.p.skus[0].stock, 29);
});
test('微信确认旧退款关闭才换子退款号，未知状态仍用同号补偿', async () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  const rid = finance.operationId('F', 'staff', o._id, 'closed');
  const firstNo =
    'R' +
    crypto
      .createHash('sha256')
      .update(rid + o._id)
      .digest('hex')
      .slice(0, 27);
  mock.__state.refundStatuses.set(firstNo, 'REFUNDCLOSE');
  const r = await finance.refundOrder('staff', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'closed',
  });
  assert.equal(r.status, 'processing');
  await finance.processRefund(r._id);
  const current = mock.__store().refunds[r._id];
  assert.equal(current.status, 'success');
  assert.equal(current.allocations[0].previousRefundNos[0], firstNo);
  assert.equal(mock.__store().payments[o._id].refundedAmount, 1200);
  assert.equal(mock.__store().products.p.skus[0].stock, 30);
});
test('模拟充值余额不能跨到正式环境消费，也不转成正式会员消费', async () => {
  await topup();
  const mockOrder = await create();
  await finance.payOrder('alice', { id: mockOrder._id, method: 'balance' });
  assert.equal((await finance.wallet('alice')).netConsumption, 1200);
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  const w = await finance.wallet('alice');
  assert.equal(w.availableBalance, 0);
  assert.equal(w.testBalance, 8800);
  assert.equal(w.netConsumption, 0);
  const o = await create();
  await assert.rejects(finance.payOrder('alice', { id: o._id, method: 'balance' }), /模拟余额/);
  assert.equal(mock.__store().payments[o._id].status, 'unpaid');
});
test('两笔店主余额调整消费后，整笔余额退款可以完整恢复', async () => {
  await finance.adjustBalance('boss', { openid: 'alice', delta: 1200, reason: '测试1', requestId: 'a1' });
  await finance.adjustBalance('boss', { openid: 'alice', delta: 1200, reason: '测试2', requestId: 'a2' });
  const o = await create(2);
  await finance.payOrder('alice', { id: o._id, method: 'balance' });
  await finance.refundOrder('staff', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 2 }] });
  assert.equal((await finance.wallet('alice')).balance, 2400);
  assert.equal((await finance.walletReconcile('boss')).differences.length, 0);
});
test('完整对账超过1000位会员，日期流水不被最近条数截断', async () => {
  for (let i = 0; i < 1100; i++) {
    await put('users', 'u' + i, { balance: 1, walletVersion: 1 });
    await put('ledger', 'l' + i, { openid: 'u' + i, walletDelta: 1, createdAt: i, type: 'adjustment' });
  }
  const result = await finance.walletReconcile('boss');
  assert.equal(result.checked, 1103);
  assert.equal(result.differences.length, 0);
  const filtered = await finance.financeLedger('boss', { from: 0, to: 10 });
  assert.equal(filtered.ledger.length, 10);
});
async function mergedOrders() {
  await put('groups', 'g', {
    title: '团',
    startAt: Date.now() - 1000,
    endAt: Date.now() + 3600000,
    allowedFulfillments: ['express'],
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock: 10, sold: 0 }],
  });
  const payload = {
    source: 'group',
    groupId: 'g',
    mode: 'takeout',
    fulfillment: 'express',
    address: {
      name: '小明',
      phone: '13800000000',
      province: '浙江省',
      city: '杭州市',
      district: '西湖区',
      detail: '某路1号',
    },
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const a = await orders.createOrder('alice', payload),
    b = await orders.createOrder('alice', payload);
  await finance.payOrder('alice', { id: a._id });
  await finance.payOrder('alice', { id: b._id });
  return [a, b];
}
test('合并邮费确认一次退多收，重复请求不重复退款且新内容被拒绝', async () => {
  const [a, b] = await mergedOrders();
  const input = { orderIds: [a._id, b._id], expectedShippingAmount: 1200, requestId: 'merged' };
  const batch = await finance.refundMergedShipping('staff', input);
  assert.equal(batch.status, 'success');
  assert.equal(batch.refundAmount, 1200);
  const total = mock.__store().orders[a._id].refundAmount + mock.__store().orders[b._id].refundAmount;
  assert.equal(total, 1200);
  await finance.refundMergedShipping('staff', input);
  assert.equal(mock.__store().orders[a._id].refundAmount + mock.__store().orders[b._id].refundAmount, total);
  await assert.rejects(finance.refundMergedShipping('staff', { ...input, expectedShippingAmount: 0 }), /内容不一致/);
  assert.equal(mock.__store().groups.g.items[0].sold, 2);
  assert.equal(mock.__store().orders[a._id].financialLock, false);
});
test('合并邮费部分退款处理中锁整组，后台恢复后全部释放', async () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  // 首先创建真实环境的两笔团购并查单付款。
  await put('groups', 'g', {
    title: '团',
    startAt: Date.now() - 1000,
    endAt: Date.now() + 3600000,
    allowedFulfillments: ['express'],
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock: 10, sold: 0 }],
  });
  const payload = {
    source: 'group',
    groupId: 'g',
    mode: 'takeout',
    fulfillment: 'express',
    address: {
      name: '小明',
      phone: '13800000000',
      province: '浙江省',
      city: '杭州市',
      district: '西湖区',
      detail: '某路1号',
    },
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const a = await orders.createOrder('alice', payload),
    b = await orders.createOrder('alice', payload);
  for (const o of [a, b]) {
    await finance.payOrder('alice', { id: o._id });
    mock.__state.paidOrders.add(o._id);
    await finance.verifyPayment(o._id);
  }
  const originalRefund = mock.cloudPay.refund;
  mock.cloudPay.refund = async (p) => {
    mock.__state.refundStatuses.set(p.outRefundNo, 'PROCESSING');
    return originalRefund.call(mock.cloudPay, p);
  };
  let batch;
  try {
    batch = await finance.refundMergedShipping('staff', {
      orderIds: [a._id, b._id],
      expectedShippingAmount: 0,
      requestId: 'wait',
    });
  } finally {
    mock.cloudPay.refund = originalRefund;
  }
  assert.equal(batch.status, 'processing');
  assert.equal(mock.__store().orders[a._id].financialLock, true);
  await assert.rejects(finance.refundOrder('staff', { id: a._id, shippingAmount: 100 }), /进行中/);
  mock.__state.refundStatuses.forEach((_, no) => mock.__state.refundStatuses.set(no, 'SUCCESS'));
  await finance.maintenance();
  assert.equal((await finance.shippingRefundBatch('staff', { id: batch.id })).status, 'success');
  assert.equal(mock.__store().orders[a._id].financialLock, false);
  assert.equal(mock.__store().orders[b._id].financialLock, false);
});
test('历史库存源缺失不阻止已到账退款落账，返库存明确待核对', async () => {
  const o = await create();
  await finance.payOrder('alice', { id: o._id });
  delete mock.__store().products.p;
  const r = await finance.refundOrder('staff', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }] });
  assert.equal(r.status, 'success');
  assert.match(r.stockReturnError, /库存记录缺失/);
  assert.equal(mock.__store().orders[o._id].refundAmount, 1200);
  assert.equal(mock.__store().orders[o._id].financialLock, false);
});
test('历史已付款记录环境由交易事实决定，不跟当前模拟开关变化', async () => {
  await put('orders', 'old-real', {
    openid: 'alice',
    orderNo: 'old-real',
    type: 'pickup',
    status: 'paid',
    total: 1200,
    paidAt: 1,
    transactionId: 'REAL',
    items: [{ productId: 'p', skuId: 's', qty: 1, price: 1200 }],
  });
  const real = await require('../../cloudfunctions/api/lib/common').txn((tx) =>
    finance.ensureLegacyPayment(tx, mock.__store().orders['old-real']),
  );
  assert.equal(real.mock, false);
  assert.equal(real.environment, 'live');
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  await put('orders', 'old-mock', {
    openid: 'alice',
    orderNo: 'old-mock',
    type: 'pickup',
    status: 'paid',
    total: 1200,
    paidAt: 1,
    transactionId: 'MOCK',
    items: [{ productId: 'p', skuId: 's', qty: 1, price: 1200 }],
  });
  const mocked = await require('../../cloudfunctions/api/lib/common').txn((tx) =>
    finance.ensureLegacyPayment(tx, mock.__store().orders['old-mock']),
  );
  assert.equal(mocked.mock, true);
  assert.equal(mocked.environment, 'mock');
});

test('O13：退款处理中交寄的单停在 paid，退款落账解锁时补成 shipped；签收过的补成 completed', async () => {
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  const o = await create(3);
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  const originalRefund = mock.cloudPay.refund;
  mock.cloudPay.refund = async (p) => {
    mock.__state.refundStatuses.set(p.outRefundNo, 'PROCESSING');
    return originalRefund.call(mock.cloudPay, p);
  };
  let r;
  try {
    r = await finance.refundOrder('staff', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }] });
  } finally {
    mock.cloudPay.refund = originalRefund;
  }
  assert.equal(mock.__store().orders[o._id].financialLock, true);
  // 锁期间运单交寄：履约只写 shippedAt/logisticsStatus，不改状态（与 fulfillment.updateTransport 一致）
  Object.assign(mock.__store().orders[o._id], { shippedAt: Date.now(), logisticsStatus: 'in_transit' });
  mock.__state.refundStatuses.forEach((_, no) => mock.__state.refundStatuses.set(no, 'SUCCESS'));
  await finance.processRefund(r._id || r.refundId || r.id);
  const after = mock.__store().orders[o._id];
  assert.equal(after.financialLock, false);
  assert.equal(after.status, 'shipped', '解锁后补齐为已发货，顾客可确认收货');
  // 纯函数：仍有锁、未交寄、已退款不动；已签收补完成
  assert.deepEqual(orders.statusAfterUnlock({ status: 'paid', shippedAt: 1 }, { pendingChangeId: 'c' }), {});
  assert.deepEqual(orders.statusAfterUnlock({ status: 'paid' }, {}), {});
  assert.deepEqual(orders.statusAfterUnlock({ status: 'paid', shippedAt: 1 }, { status: 'refunded' }), {});
  assert.equal(
    orders.statusAfterUnlock(
      { status: 'paid', shippedAt: 1, logisticsStatus: 'completed', financialLock: true },
      { financialLock: false },
    ).status,
    'completed',
  );
});

test('O13：改单撤销解锁时，锁期间已交寄的单补成 shipped', async () => {
  const o = await create(1);
  await finance.payOrder('alice', { id: o._id });
  await put('order_changes', 'c1', {
    orderId: o._id,
    status: 'awaiting_payment',
    reservedItems: [],
    expireAt: Date.now() - 1,
  });
  Object.assign(mock.__store().orders[o._id], {
    pendingChangeId: 'c1',
    financialLock: true,
    shippedAt: Date.now(),
    logisticsStatus: 'in_transit',
  });
  const changes = require('../../cloudfunctions/api/lib/changes');
  await changes.cancelOrderChange('boss', { id: 'c1' }, true);
  const after = mock.__store().orders[o._id];
  assert.equal(after.pendingChangeId, '');
  assert.equal(after.status, 'shipped');
});

test('C19/O7：定时预算已用完时，超时取消与自动确认收货都不再处理，留给下一轮', async () => {
  const o = await create(1);
  await finance.payOrder('alice', { id: o._id });
  Object.assign(mock.__store().orders[o._id], { status: 'shipped', shippedAt: Date.now() - 11 * 24 * 3600e3 });
  const u = await create(1);
  mock.__store().orders[u._id].expireAt = Date.now() - 1;
  const r = await orders.expireJob({ deadline: Date.now() - 1 });
  assert.deepEqual(r, { cancelled: 0, autoCompleted: 0 });
  assert.equal(mock.__store().orders[o._id].status, 'shipped');
  assert.equal(mock.__store().orders[u._id].status, 'unpaid');
  const next = await orders.expireJob();
  assert.equal(next.cancelled, 1);
  assert.equal(next.autoCompleted, 1);
});
