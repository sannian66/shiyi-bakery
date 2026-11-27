// P3-1 结算小票：商品行用本地托盘里的旧单价，“商品/合计”用服务端报价；改价后（重新报价或 QUOTE_CHANGED 新报价）
// 小票行加起来对不上商品小计。用例通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { seedShop, bridge, harness, settle, shop, C, wxml } = require('./_setup');
const { render, findAll, find, text, hasClass } = wxml;

const real = { MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY };
test.afterEach(() => Object.assign(shop, real));

test('P3-1 店员改价后回到结算页：小票行仍是 ¥12，商品小计与合计已是 ¥15', async () => {
  await seedShop();
  const h = harness();
  bridge(h);
  h.storage.set('cart_v1', {
    takeout: [{ productId: 'p', skuId: 's', name: '海盐卷', skuName: '默认', price: 1200, qty: 1, max: 30 }],
  });
  const p = h.page('pages/checkout/checkout');
  await p.onLoad({ mode: 'takeout', fulfillment: 'pickup' });
  await settle(h);
  // 顾客停在结算页（如去选地址/切到微信），店员把海盐卷改成 15 元
  await C('products')
    .doc('p')
    .update({ data: { skus: [{ id: 's', name: '默认', price: 1500, stock: 30 }] } });
  p.onShow();
  await settle(h);
  assert.equal(p.data.quote.goodsAmount, 1500);
  assert.equal(p.data.quote.items[0].price, 1500, '报价里已带各行新单价');

  const root = render('pages/checkout/checkout.wxml', p.data);
  const receipt = find(root, (n) => hasClass(n, 'receipt'));
  const lineAmounts = findAll(receipt, (n) => hasClass(n, 'line')).map((n) => text(n.children[n.children.length - 1]));
  const goodsRow = findAll(receipt, (n) => hasClass(n, 'sum-row')).map(text)[0];
  assert.deepEqual(lineAmounts, ['¥12'], '小票行仍是托盘里的旧价');
  assert.equal(goodsRow, '商品¥15', '小计是新报价');
});
