// 订阅通知文案（C15）：按来源与履约方式生成，不依赖旧 type；只算文案，不调用微信接口。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const notify = require('../../cloudfunctions/api/lib/notify');

const settings = { shopName: '十一的面包', address: '某路1号' };
const base = { orderNo: 'N1', total: 1200, items: [{ name: '海盐卷', qty: 2 }], pickupNo: '12' };
const ready = (o) => notify.valuesOf('ready', { ...base, ...o }, settings);
const shipped = (o) => notify.valuesOf('shipped', { ...base, ...o }, settings);

test('C15：新订单按 source+fulfillment 生成类型名与提示，不出现空类型或「送到桌上」误用', () => {
  assert.equal(ready({ source: 'menu', fulfillment: 'dinein', tableName: 'A3' }).type, '堂食');
  assert.equal(ready({ source: 'menu', fulfillment: 'dinein', tableName: 'A3' }).table, 'A3');
  assert.match(ready({ source: 'menu', fulfillment: 'dinein' }).tip, /桌上/);
  const pick = ready({ source: 'menu', fulfillment: 'pickup' });
  assert.equal(pick.type, '自取');
  assert.equal(pick.table, '到店自取');
  assert.match(pick.tip, /核销码/);
  assert.doesNotMatch(pick.tip, /取餐号/, '取餐序号不是凭证');
  const gDine = ready({ source: 'group', fulfillment: 'dinein', type: 'group' });
  assert.equal(gDine.type, '团购堂食');
  assert.doesNotMatch(gDine.tip, /桌上/);
  assert.notEqual(gDine.table, '');
  const gPick = ready({ source: 'group', fulfillment: 'pickup', type: 'group' });
  assert.equal(gPick.type, '团购自取');
  assert.equal(gPick.table, '到店自取');
  assert.equal(ready({ source: 'menu', fulfillment: 'courier', type: 'delivery' }).type, '跑腿');
  for (const v of [gDine, gPick, pick]) assert.ok(v.type.length <= 5 && v.tip.length <= 20, JSON.stringify(v));
});

test('C15：旧订单只有 type 也能兼容；跑腿发货不显示快递文案', () => {
  assert.equal(ready({ type: 'pickup' }).type, '自取');
  assert.equal(ready({ type: 'delivery' }).type, '跑腿');
  assert.equal(ready({ type: 'group', groupId: 'g1' }).type, '团购快递');
  assert.equal(shipped({ type: 'mail' }).type, '快递');
  const c = shipped({ source: 'menu', fulfillment: 'courier', address: { name: '小明', detail: '某路1号' } });
  assert.equal(c.type, '跑腿');
  assert.equal(c.expressCompany, '同城跑腿');
  assert.match(c.tip, /骑手/);
  const e = shipped({
    source: 'group',
    fulfillment: 'express',
    expressCompany: '顺丰',
    expressNo: 'SF1',
    address: { name: '小明', province: '浙江省', city: '杭州市', district: '西湖区', detail: '1号' },
  });
  assert.equal(e.type, '团购快递');
  assert.equal(e.expressCompany, '顺丰');
  assert.equal(e.address, '浙江省杭州市西湖区1号');
  assert.match(e.tip, /注意查收/);
});
