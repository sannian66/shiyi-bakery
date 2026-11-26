// 评审4 P3-5 / P3-7 / P3-8 / P3-9：报价过期口径、合并退邮费后改地址、超时取消批量、到店单超期提醒。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./orders6-env');
const orders = E.lib('orders');

test.beforeEach(async () => {
  await E.reset();
  await E.put('users', 'alice', { role: 'customer' });
  await E.put('settings', 'shop', { shopName: '十一' });
  await E.put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
});
test.afterEach(E.restore);

test('P3-5 报价仅过期：createOrder 返回 reason=expired 与金额相同的新报价，前端据此免确认重提', async () => {
  const params = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const q = await orders.checkoutQuote('alice', params);
  E.env.clock += orders.QUOTE_TTL_MS + 1000;
  const err = await orders
    .createOrder('alice', { ...params, quoteToken: q.quoteToken, requestId: 'r1' })
    .catch((e) => e);
  assert.equal(err.code, 'QUOTE_CHANGED');
  assert.equal(err.data.reason, 'expired');
  assert.equal(err.data.quote.total, q.total);
  assert.notEqual(err.data.quote.quoteToken, q.quoteToken);
  const o = await orders.createOrder('alice', { ...params, quoteToken: err.data.quote.quoteToken, requestId: 'r2' });
  assert.equal(o.total, q.total);
});

test('P3-7 合并退邮费后改地址：原退的邮费不再抵新运费并提示店员；不改地址照旧免收', async () => {
  const finance = E.lib('finance'),
    changes = E.lib('changes');
  await E.put('settings', 'shop', { shopName: '十一', shippingFee: 1200, freeShippingOver: 0 });
  await E.put('groups', 'g', {
    title: '团',
    startAt: E.env.clock - 1000,
    endAt: E.env.clock + 3600e3,
    allowedFulfillments: ['express'],
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock: 10, sold: 0 }],
  });
  const payload = {
    source: 'group',
    groupId: 'g',
    mode: 'takeout',
    fulfillment: 'express',
    address: E.address,
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const made = [];
  for (const r of ['m1', 'm2']) {
    const q = await orders.checkoutQuote('alice', payload);
    const o = await orders.createOrder('alice', { ...payload, quoteToken: q.quoteToken, requestId: r });
    await finance.payOrder('alice', { id: o._id });
    made.push(o);
  }
  const fee = made[0].shippingFee;
  assert.ok(fee > 0);
  const b = await finance.refundMergedShipping('boss', {
    orderIds: made.map((o) => o._id),
    expectedShippingAmount: fee,
    requestId: 'mg',
  });
  assert.equal(b.status, 'success');
  const target = (await Promise.all(made.map((o) => E.read('orders', o._id)))).find(
    (o) => o.shippingRefundedAmount > 0,
  );
  assert.equal(target.mergedShippingRefunded, fee);
  // 不改地址：已退邮费继续抵扣，无差价
  const same = await changes.previewOrderChange('boss', {
    id: target._id,
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  assert.equal(same.shippingWaived, fee);
  assert.equal(same.difference, 0);
  assert.equal(same.shippingNote, '');
  // 只改地址里的空格：视为同一地址
  const spaced = await changes.previewOrderChange('boss', {
    id: target._id,
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
    address: { ...E.address, detail: ' 1 号' },
  });
  assert.equal(spaced.shippingWaived, fee);
  // 改地址：不再与原包裹合并，按新地址收邮费
  const params = {
    id: target._id,
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
    address: { ...E.address, detail: '2号' },
  };
  const moved = await changes.previewOrderChange('boss', params);
  assert.equal(moved.shippingWaived, 0);
  assert.equal(moved.difference, moved.shippingFee);
  assert.match(moved.shippingNote, /合并发货并退过邮费/);
  const c = await changes.createOrderChange('boss', { ...params, quoteToken: moved.quoteToken, requestId: 'mv' });
  assert.equal(c.status, 'awaiting_payment');
  assert.equal(c.difference, moved.shippingFee);
  await changes.payChange('alice', { id: c._id });
  const after = await E.read('orders', target._id);
  assert.equal(after.address.detail, '2号');
  assert.equal(after.mergedShippingRefunded, 0);
  assert.equal(after.shippingRefundedAmount, 0);
  // 再次改单（地址不变）不会重复收或误抵
  const again = await changes.previewOrderChange('boss', {
    id: target._id,
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  assert.equal(again.difference, 0);
});

test('P3-8 超时取消在预算内连续取下一页：75 张到期的模拟单一轮全部取消；预算用尽留给下一轮', async () => {
  const finance = E.lib('finance');
  const t = E.env.clock;
  for (let i = 0; i < 75; i++)
    await E.put('orders', 'U' + String(i).padStart(3, '0'), {
      openid: 'alice',
      orderNo: 'U' + i,
      status: 'unpaid',
      expireAt: t - 1000 - i,
      items: [],
      mock: true,
    });
  const r = await finance.expireUnpaidOrders({ deadline: Date.now() + 40e3 });
  assert.equal(r.cancelled, 75);
  assert.equal(E.all('orders').filter((o) => o.status === 'unpaid').length, 0);
  // 预算已用尽：一单不处理
  for (let i = 0; i < 3; i++)
    await E.put('orders', 'V' + i, {
      openid: 'alice',
      orderNo: 'V' + i,
      status: 'unpaid',
      expireAt: t - 1000,
      items: [],
      mock: true,
    });
  assert.equal((await finance.expireUnpaidOrders({ deadline: Date.now() - 1 })).cancelled, 0);
  assert.equal((await finance.expireUnpaidOrders({ deadline: Date.now() + 40e3 })).cancelled, 3);
});

test('P3-9 到店单超过领取时间未核销：首页提醒（团购按领取窗口、预约自取按预约+2小时、其余付款后12小时），已核销/未到期不提醒', async () => {
  const admin = E.lib('admin');
  const t = E.env.clock,
    H = 3600e3;
  const base = { openid: 'alice', status: 'paid', items: [], mock: true, total: 100 };
  await E.put('orders', 'G1', {
    ...base,
    orderNo: 'G1',
    source: 'group',
    fulfillment: 'pickup',
    paidAt: t - 30 * H,
    pickupEndAt: t - H,
  });
  await E.put('orders', 'G2', {
    ...base,
    orderNo: 'G2',
    source: 'group',
    fulfillment: 'pickup',
    paidAt: t - 30 * H,
    pickupEndAt: t - H,
    pickupExtendedUntil: t + H,
  }); // 已延长
  await E.put('orders', 'P1', {
    ...base,
    orderNo: 'P1',
    source: 'menu',
    fulfillment: 'pickup',
    paidAt: t - 5 * H,
    pickupAt: t - 3 * H,
    pickupNo: '012',
  });
  await E.put('orders', 'P2', {
    ...base,
    orderNo: 'P2',
    source: 'menu',
    fulfillment: 'pickup',
    paidAt: t - 5 * H,
    pickupAt: t - H,
  }); // 预约后 1 小时，未超
  await E.put('orders', 'D1', { ...base, orderNo: 'D1', source: 'menu', fulfillment: 'dinein', paidAt: t - 13 * H });
  await E.put('orders', 'D2', { ...base, orderNo: 'D2', source: 'menu', fulfillment: 'dinein', paidAt: t - 3 * H });
  await E.put('orders', 'V1', {
    ...base,
    orderNo: 'V1',
    source: 'group',
    fulfillment: 'dinein',
    paidAt: t - 30 * H,
    pickupEndAt: t - H,
    verificationAt: t - 2 * H,
  }); // 已核销待制作
  await E.put('orders', 'C1', {
    ...base,
    orderNo: 'C1',
    source: 'menu',
    fulfillment: 'dinein',
    paidAt: t - 30 * H,
    status: 'completed',
  });
  await E.put('orders', 'L1', { ...base, orderNo: 'L1', type: 'pickup', paidAt: t - 13 * H }); // 旧 type 兼容
  const d = await admin.dashboard();
  assert.deepEqual(d.overdueInStoreOrders.map((o) => o._id).sort(), ['D1', 'G1', 'L1', 'P1']);
  assert.equal(d.overdueInStore, 4);
  assert.equal(d.overdueInStoreOrders.find((o) => o._id === 'P1').pickupNo, '012');
  assert.equal(admin.inStoreDeadline({ paidAt: 0 }), 12 * H);
});

test('P3-6 部分退款后改单满减口径A定为正式口径：代码与项目说明不再标“待确认”（行为用例见 orders5 O5-P2-2A）', () => {
  const fs = require('fs'),
    path = require('path');
  const root = path.resolve(__dirname, '../..');
  const code = fs.readFileSync(path.join(root, 'cloudfunctions/api/lib/changes.js'), 'utf8');
  const doc = fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
  assert.ok(!/店主未最终确认/.test(code));
  assert.match(code, /定为正式口径/);
  assert.ok(!/口径A，待店主确认/.test(doc));
  assert.match(doc, /口径A，评审4定为正式口径/);
});
