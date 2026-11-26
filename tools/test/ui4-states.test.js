// 评审4-UI P3-4 / P3-5：刷新失败轻提示、同一错误不重复弹窗。vm 模拟页面逻辑。
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, read } = require('./mp-harness');

test('P3-4 团购列表已有内容时刷新失败：保留旧列表并显示“没刷新成功”条', async () => {
  const h = harness();
  let fail = false;
  h.api(() => { if (fail) throw Object.assign(new Error('网络不太好'), { code: 500 }); return [{ _id: 'g1', title: '团', startAt: 0, endAt: h.now() + 1e6, items: [{ price: 100 }] }]; });
  const p = h.page('pages/groups/groups');
  await p.load(); assert.equal(p.data.list.length, 1);
  fail = true; await p.load();
  assert.equal(p.data.list.length, 1, '旧列表保留');
  assert.ok(p.data.loadError);
  assert.equal(h.toasts().length, 0, '不额外弹窗');
  assert.ok(/wx:if="\{\{loadError && list\.length\}\}" class="state-error" bindtap="load"[^>]*>团购没刷新成功 · 点这里重试/.test(read('pages/groups/groups.wxml')));
});
