// 评审4-UI P3-4 / P3-5：刷新失败轻提示、同一错误不重复弹窗。vm 模拟页面逻辑。
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, read } = require('./mp-harness');

test('P3-4 团购列表已有内容时刷新失败：保留旧列表并显示“没刷新成功”条', async () => {
  const h = harness();
  let fail = false;
  h.api(() => {
    if (fail) throw Object.assign(new Error('网络不太好'), { code: 500 });
    return [{ _id: 'g1', title: '团', startAt: 0, endAt: h.now() + 1e6, items: [{ price: 100 }] }];
  });
  const p = h.page('pages/groups/groups');
  await p.load();
  assert.equal(p.data.list.length, 1);
  fail = true;
  await p.load();
  assert.equal(p.data.list.length, 1, '旧列表保留');
  assert.ok(p.data.loadError);
  assert.equal(h.toasts().length, 0, '不额外弹窗');
  assert.ok(
    /wx:if="\{\{loadError && list\.length\}\}" class="state-error" bindtap="load"[^>]*>团购没刷新成功 · 点这里重试/.test(
      read('pages/groups/groups.wxml'),
    ),
  );
});

test('P3-5 同一错误只在页内显示一次：我的订单刷新失败、后台核销失败不再另外弹窗', async () => {
  const h = harness();
  h.api(() => {
    throw Object.assign(new Error('订单服务忙'), { code: 500 });
  });
  const p = h.page('pages/orders/orders');
  p.data.tab = 'all';
  await p.fetch(true);
  assert.equal(p.data.loadError, '订单服务忙');
  assert.equal(h.toasts().length, 0);
  const hv = harness();
  hv.api((action) => {
    if (action === 'verifyOrder') throw Object.assign(new Error('核销码已使用'), { code: 400 });
    return [];
  });
  const v = hv.page('admin/verification/verification');
  v.load = async () => {};
  v.setData({ code: 'ABC', preview: { canVerify: true, order: {} } });
  v.confirm();
  await hv.flush();
  await hv.flush();
  assert.equal(v.data.error, '核销码已使用');
  assert.equal(hv.toasts().length, 0, '页内已显示错误卡片，不再弹 toast');
});
