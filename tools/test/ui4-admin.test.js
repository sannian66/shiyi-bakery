// 评审4-UI 后台：P3-6 退款/改单确认弹窗防连点、P3-13 订单列表翻页/刷新合并。vm 模拟页面逻辑。
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./mp-harness');

function orderPage() {
  const h = harness();
  const modals = [];
  h.wx.showModal = (r) => modals.push(r);
  h.api(() => ({ status: 'success', difference: 0 }));
  const p = h.page('admin/order/order');
  p.id = 'o1'; p.load = async () => {};
  p.setData({ o: { _id: 'o1', shippingFee: 0, items: [] }, refundLines: [{ lineId: 'l1', qty: 1, maxQty: 1, selectedQty: 1, price: 100, netAmount: 100 }], changePreview: { difference: 0, quoteToken: 'q' }, changeLines: [{ productId: 'p', skuId: 's', qty: 1 }] });
  return { h, p, modals };
}

test('P3-6 退款：快速双击只弹一个确认框；确认期间已在处理就不再发请求', async () => {
  const { h, p, modals } = orderPage();
  const a = p.submitRefund(); const b = p.submitRefund();
  await h.flush();
  assert.equal(modals.length, 1, '只弹一个确认框');
  p.setData({ busy: true }); // 弹窗期间另一个操作开始处理
  modals[0].success({ confirm: true }); await a; await b;
  assert.equal(h.calls.filter((c) => c.action === 'refundOrder').length, 0, '弹窗回来 busy 时不发请求');
  p.setData({ busy: false });
  const c = p.submitRefund(); await h.flush(); modals[1].success({ confirm: true }); await c;
  assert.equal(h.calls.filter((c2) => c2.action === 'refundOrder').length, 1);
});

test('P3-6 改单：快速双击只弹一个确认框，确认后 busy 再判断', async () => {
  const { h, p, modals } = orderPage();
  const a = p.submitChange(); const b = p.submitChange();
  await h.flush();
  assert.equal(modals.length, 1);
  p.setData({ busy: true });
  modals[0].success({ confirm: true }); await a; await b;
  assert.equal(h.calls.filter((c) => c.action === 'createOrderChange').length, 0);
  p.setData({ busy: false });
  const c = p.submitChange(); await h.flush(); modals[1].success({ confirm: true }); await c;
  assert.equal(h.calls.filter((c2) => c2.action === 'createOrderChange').length, 1);
});
