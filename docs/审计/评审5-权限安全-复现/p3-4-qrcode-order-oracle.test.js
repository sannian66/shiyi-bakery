// 评审5-权限安全 P3-4：verificationQrcode 对“别人的订单”返回 403 没有管理权限、对不存在的订单返回“订单不存在”，可探测订单号是否存在。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, req, put, as } = require('./_env');
const api = req('cloudfunctions/api');
test.beforeEach(async () => {
  mock.__reset();
  await put('orders', '261126120000123456', { openid: 'victim', status: 'paid', fulfillment: 'pickup', items: [] });
});
test('顾客可区分他人订单存在与否', async () => {
  as('prober');
  const exist = await api.main({ action: 'verificationQrcode', id: '261126120000123456' }, {});
  const none = await api.main({ action: 'verificationQrcode', id: '261126120000999999' }, {});
  assert.equal(exist.code, 403);
  assert.notEqual(exist.msg, none.msg, '问题仍在：响应不同即为存在性预言机');
});
