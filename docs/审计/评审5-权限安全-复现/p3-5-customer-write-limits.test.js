// 评审5-权限安全 P3-5：顾客侧写接口缺少数量/频率限制：createTopup 没有“未付款充值单”上限（下单有 UNPAID_ORDER_LIMIT=3），
// 换 requestId 即可无限新建 topups + payments 记录。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, req, put, as } = require('./_env');
const api = req('cloudfunctions/api');
test.beforeEach(async () => {
  mock.__reset();
  await put('settings', 'shop', { rechargeOpen: true, topupTiers: [10000] });
});
test('同一顾客连续创建 30 张未付款充值单全部成功', async () => {
  as('spammer');
  for (let i = 0; i < 30; i++) {
    const r = await api.main({ action: 'createTopup', amount: 10000, requestId: 'r' + i }, {});
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  const store = mock.__store();
  assert.equal(Object.values(store.topups).filter((t) => t.openid === 'spammer' && t.status === 'unpaid').length, 30);
  assert.ok(Object.keys(store.payments).length >= 30, '问题仍在：未付款充值单无上限');
});
