// 评审4-UI P3-12 托盘增量 setData、P3-15 多规格全售罄。vm 模拟页面逻辑。
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, ev, read } = require('./mp-harness');

function menu() {
  const h = harness();
  const p = h.page('pages/menu/menu');
  const one = { _id: 'p1', name: '可颂', images: [], skus: [{ id: 's', name: '默认', price: 1200, stock: null }] };
  const two = { _id: 'p2', name: '吐司', images: [], skus: [{ id: 'a', name: '原味', price: 1500, stock: 5 }, { id: 'b', name: '全麦', price: 1600, stock: 5 }] };
  p.products = [one, two];
  p.setData({ mode: 'dinein' });
  return { h, p };
}

test('P3-12 托盘 ± 只提交变化的数量路径，托盘关着不提交明细，打开时再补', () => {
  const { p } = menu();
  p.quickChange({ currentTarget: { dataset: { id: 'p1' } }, detail: { delta: 1 } });
  p.patches = [];
  p.quickChange({ currentTarget: { dataset: { id: 'p1' } }, detail: { delta: 1 } });
  const keys = p.patches.flat();
  assert.ok(keys.includes('sum.count') && keys.includes('sum.total') && keys.includes('sum.byProduct.p1'));
  assert.ok(!keys.includes('sum') && !keys.includes('sum.lines'), '不整包提交 sum，托盘关着不提交 lines: ' + keys);
  assert.equal(p.data.sum.count, 2); assert.equal(p.data.sum.byProduct.p1, 2);
  p.toggleCart();
  assert.equal(p.data.cartOpen, true);
  assert.equal(p.data.sum.lines.length, 1); assert.equal(p.data.sum.lines[0].qty, 2, '打开托盘时明细是最新的');
  // 托盘打开时改数量：同步明细
  p.cartChange({ currentTarget: { dataset: { pid: 'p1', sid: 's' } }, detail: { delta: -1 } });
  assert.equal(p.data.sum.lines[0].qty, 1);
  p.cartChange({ currentTarget: { dataset: { pid: 'p1', sid: 's' } }, detail: { delta: -1 } });
  assert.equal(p.data.sum.count, 0); assert.equal(p.data.cartOpen, false, '清空后托盘收起');
  assert.equal(p.data.sum.byProduct.p1, 0);
});

test('P3-12 多规格在列表上点减号：打开托盘并带上最新明细', () => {
  const { p } = menu();
  p.data.detail = null;
  p.openDetail(ev({ id: 'p2' })); p.setData({ detailQty: 2 }); p.addDetail();
  assert.equal(p.data.sum.byProduct.p2, 2);
  p.quickChange({ currentTarget: { dataset: { id: 'p2' } }, detail: { delta: -1 } });
  assert.equal(p.data.cartOpen, true);
  assert.equal(p.data.sum.lines[0].qty, 2);
});
