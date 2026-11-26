// 评审5-权限安全 P3-6：catalog.menu 用 CHANNEL[mode] 查普通对象，mode='toString' 等原型链键绕过可售方式过滤（入口已对路由表做过同类加固）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, req, put, as } = require('./_env');
const api = req('cloudfunctions/api');
test.beforeEach(async () => {
  mock.__reset();
  await put('products', 'mailOnly', { name: '只寄不卖', onSale: true, mail: true, skus: [{ id: 's', price: 1 }] });
});
test("mode='toString' 返回了堂食/外卖都不可售的商品", async () => {
  as('c1');
  const normal = await api.main({ action: 'menu', mode: 'dinein' }, {});
  const proto = await api.main({ action: 'menu', mode: 'toString' }, {});
  assert.equal(normal.data.products.length, 0);
  assert.equal(proto.data.products.length, 1, '问题仍在：原型链键绕过渠道过滤');
});
