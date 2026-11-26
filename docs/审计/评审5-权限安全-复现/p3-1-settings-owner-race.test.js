// 评审5-权限安全 P3-1：saveSettings 的店主字段校验与写入不在同一事务，店员“原样提交”的旧值会覆盖校验后、写入前店主刚改的新值。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, req, put, read, as } = require('./_env');
const api = req('cloudfunctions/api');

test.beforeEach(async () => {
  mock.__reset();
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'clerk', { role: 'admin', createdAt: 2 });
  await put('products', 'p1', { name: '吐司', onSale: true, skus: [{ id: 's1', price: 100 }] });
  await put('settings', 'shop', { contactPhone: '13800000000', heroProductIds: ['p1'] });
});

test('店主在店员校验之后改了联系电话，店员保存把它改回旧值', async () => {
  // 店员页面保存时会带上 contactPhone 等店主字段（admin/settings/settings.js 只删定价类字段）与特色商品。
  // 校验特色商品（事务外读 products）的间隙里，店主的改动已经提交：
  mock.__state.getHook = (coll, id, { inTx } = {}) => {
    if (coll === 'products' && id === 'p1' && !inTx && !mock.__state.ownerSaved) {
      mock.__state.ownerSaved = true;
      mock.__store().settings.shop.contactPhone = '13900000000'; // 店主新号码已落库
    }
    return null;
  };
  as('clerk');
  const r = await api.main(
    { action: 'saveSettings', settings: { contactPhone: '13800000000', heroProductIds: ['p1'], notice: '今天早关' } },
    {},
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(mock.__state.ownerSaved, true);
  assert.equal(
    (await read('settings', 'shop')).contactPhone,
    '13800000000',
    '问题仍在：店员把店主刚改的联系电话覆盖回旧值',
  );
});
