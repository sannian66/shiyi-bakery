// 评审4 P3-5 / P3-7 / P3-8 / P3-9：报价过期口径、合并退邮费后改地址、超时取消批量、到店单超期提醒。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./orders6-env');
const orders = E.lib('orders');

test.beforeEach(async () => {
  await E.reset();
  await E.put('users', 'alice', { role: 'customer' });
  await E.put('settings', 'shop', { shopName: '十一' });
  await E.put('products', 'p', { name: '卷', onSale: true, dinein: true, pickup: true, skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }] });
});
test.afterEach(E.restore);

test('P3-5 报价仅过期：createOrder 返回 reason=expired 与金额相同的新报价，前端据此免确认重提', async () => {
  const params = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty: 1 }] };
  const q = await orders.checkoutQuote('alice', params);
  E.env.clock += orders.QUOTE_TTL_MS + 1000;
  const err = await orders.createOrder('alice', { ...params, quoteToken: q.quoteToken, requestId: 'r1' }).catch((e) => e);
  assert.equal(err.code, 'QUOTE_CHANGED'); assert.equal(err.data.reason, 'expired');
  assert.equal(err.data.quote.total, q.total); assert.notEqual(err.data.quote.quoteToken, q.quoteToken);
  const o = await orders.createOrder('alice', { ...params, quoteToken: err.data.quote.quoteToken, requestId: 'r2' });
  assert.equal(o.total, q.total);
});
