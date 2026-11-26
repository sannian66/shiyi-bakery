// 评审4-code P3-4：余额不足的提示按实际原因区分，不再一律说“模拟余额不能用于正式订单”。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, lib } = require('./helpers');
const shop = require('../../cloudfunctions/api/shop.config');
const common = lib('common');
const orders = lib('orders');
const finance = lib('finance');

const put = (c, id, data) => common.C(c).doc(id).set({ data });
const real = { MOCK_PAY: shop.MOCK_PAY, MCH_ID: shop.MCH_ID, UNPAID_ORDER_LIMIT: shop.UNPAID_ORDER_LIMIT };
test.beforeEach(async () => {
  mock.__reset();
  common.resetSecretCache();
  shop.UNPAID_ORDER_LIMIT = 0;
  mock.__state.openid = 'alice';
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', { latitude: 30, longitude: 120 });
});
test.afterEach(() => Object.assign(shop, real));

async function payWithBalance() {
  const p = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty: 1 }] };
  const q = await orders.checkoutQuote('alice', p);
  const o = await orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
  return finance.payOrder('alice', { id: o._id, method: 'balance' });
}
const lot = (available, mock) => ({ topupId: '', amount: available, available, mock, at: 1 });

test('模拟环境余额不够：只提示余额不足', async () => {
  Object.assign(shop, { MOCK_PAY: true, MCH_ID: '' });
  await put('users', 'alice', { balance: 500, walletLots: [lot(500, true)] });
  await assert.rejects(payWithBalance(), (e) => /余额不足/.test(e.message) && !/模拟余额/.test(e.message));
});

test('正式订单：正式余额不够而模拟余额够时才提示模拟余额不能用于正式订单', async () => {
  Object.assign(shop, { MOCK_PAY: false, MCH_ID: 'merchant' });
  await put('users', 'alice', { balance: 5000, walletLots: [lot(100, false), lot(4900, true)] });
  await assert.rejects(payWithBalance(), /模拟余额不能用于正式订单/);
  await put('users', 'alice', { balance: 100, walletLots: [lot(100, false)] });
  await assert.rejects(payWithBalance(), (e) => /余额不足/.test(e.message) && !/模拟余额/.test(e.message));
});
