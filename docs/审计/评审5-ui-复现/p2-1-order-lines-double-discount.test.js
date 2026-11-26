// P2-1 订单详情（顾客端 pages/order、后台 admin/order）商品行显示 netAmount（已扣掉分摊优惠），
// 下面又单列一行“-¥优惠”，顾客按小票自上而下相加对不上“当前订单金额”。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ROOT = path.resolve(__dirname, '../../..');
const { lib } = require(path.join(ROOT, 'tools/test/helpers.js')); // 接内存 SDK
const orders = lib('orders');

test('小票逐行相加 ≠ 当前订单金额（满减被扣两次）', () => {
  const lines = [
    { productId: 'a', skuId: 's', price: 3000, qty: 1 },
    { productId: 'b', skuId: 's', price: 2000, qty: 1 },
  ];
  const policy = { fullReduceTiers: [{ over: 5000, off: 1000 }] };
  const b = orders.bill(lines, policy, { fulfillment: 'pickup', source: 'menu' }, null);
  // WXML：¥{{f.money(item.netAmount == null ? item.price * item.qty : item.netAmount)}}
  const shownLines = b.items.map((i) => (i.netAmount == null ? i.price * i.qty : i.netAmount));
  const shownSum = shownLines.reduce((s, x) => s + x, 0) + b.shippingFee - b.discountAmount; // 再减“优惠”行
  assert.deepEqual(shownLines, [2400, 1600]);
  assert.equal(b.discountAmount, 1000);
  assert.equal(b.total, 4000);
  assert.notEqual(shownSum, b.total, '顾客看到 24+16-10=30，合计却写 40');
  assert.equal(shownSum, 3000);
});
