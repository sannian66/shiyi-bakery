// P3 商品详情弹层：托盘里已有同规格时，步进器上限仍是整份库存；超出后提示“最多还能买 {库存} 份”，数字不对。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { harness, ev } = require(path.resolve(__dirname, '../../../tools/test/mp-harness'));

test('库存 5、托盘已有 3：详情里还能把数量调到 5，提示说“最多还能买 5 份”', () => {
  const h = harness();
  const p = h.page('pages/menu/menu');
  const prod = { _id: 'p1', name: '吐司', images: [], skus: [{ id: 's', name: '默认', price: 1500, stock: 5 }] };
  p.products = [prod];
  p.setData({ mode: 'dinein' });
  for (let i = 0; i < 3; i++) p.quickChange({ currentTarget: { dataset: { id: 'p1' } }, detail: { delta: 1 } });
  p.openDetail(ev({ id: 'p1' }));
  // 详情步进器 max = detail.skus[detailSku].stock = 5（menu.wxml），不扣托盘已有的 3
  p.detailQtyChange({ detail: { value: 3 } });
  p.addDetail();
  const toast = h.events.filter((e) => e[0] === 'toast').map((e) => e[1]);
  assert.ok(toast.includes('最多还能买 5 份'), '实际只能再加 2 份: ' + JSON.stringify(toast));
  assert.equal(p.data.sum.count, 3);
});
