// P3-4 后台商品列表“快速改库存”：弹窗是自由文本输入，parseInt 把“12个”“3.5”“1O”悄悄截成 12/3/1 提交，不提示格式不对。
// 用例通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const T = path.resolve(__dirname, '../../../tools/test');
const { harness, ev } = require(path.join(T, 'mp-harness'));

for (const [input, saved] of [
  ['12个', 12],
  ['3.5', 3],
  ['1O', 1],
]) {
  test(`P3-4 快速改库存输入“${input}”被当成 ${saved} 保存`, async () => {
    const h = harness();
    h.wx.showModal = (r) => r.success && r.success({ confirm: true, content: input });
    h.api(async (action) =>
      action === 'products'
        ? {
            categories: [],
            products: [{ _id: 'p', name: '吐司', skus: [{ id: 's', name: '默认', price: 1000, stock: 5 }] }],
          }
        : {},
    );
    const p = h.page('admin/products/products');
    await p.load();
    await p.quickStock(ev({ id: 'p' }));
    const call = h.calls.find((c) => c.action === 'adjustProductStock');
    assert.ok(call, '没有拦下，直接提交');
    assert.equal(call.params.stock, saved);
    assert.ok(!h.toasts().some((t) => /数字|格式/.test(t)));
  });
}
