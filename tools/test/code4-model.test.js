// 评审4-code P3-2：订单行 ID 兜底写法统一到 order-model.lineIdOf。
const test = require('node:test');
const assert = require('node:assert/strict');
const { lib } = require('./helpers');

const model = lib('order-model');

test('lineIdOf：有 lineId 用 lineId，旧订单按 productId:skuId 兜底', () => {
  assert.equal(model.lineIdOf({ lineId: 'L1', productId: 'p', skuId: 's' }), 'L1');
  assert.equal(model.lineIdOf({ productId: 'p', skuId: 's' }), 'p:s');
  assert.equal(model.lineIdOf({ lineId: '', productId: 'p', skuId: 's' }), 'p:s');
});
