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
  p.id = 'o1';
  p.load = async () => {};
  p.setData({
    o: { _id: 'o1', shippingFee: 0, items: [] },
    refundLines: [{ lineId: 'l1', qty: 1, maxQty: 1, selectedQty: 1, price: 100, netAmount: 100 }],
    changePreview: { difference: 0, quoteToken: 'q' },
    changeLines: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  return { h, p, modals };
}

test('P3-6 退款：快速双击只弹一个确认框；确认期间已在处理就不再发请求', async () => {
  const { h, p, modals } = orderPage();
  const a = p.submitRefund();
  const b = p.submitRefund();
  await h.flush();
  assert.equal(modals.length, 1, '只弹一个确认框');
  p.setData({ busy: true }); // 弹窗期间另一个操作开始处理
  modals[0].success({ confirm: true });
  await a;
  await b;
  assert.equal(h.calls.filter((c) => c.action === 'refundOrder').length, 0, '弹窗回来 busy 时不发请求');
  p.setData({ busy: false });
  const c = p.submitRefund();
  await h.flush();
  modals[1].success({ confirm: true });
  await c;
  assert.equal(h.calls.filter((c2) => c2.action === 'refundOrder').length, 1);
});

test('P3-6 改单：快速双击只弹一个确认框，确认后 busy 再判断', async () => {
  const { h, p, modals } = orderPage();
  const a = p.submitChange();
  const b = p.submitChange();
  await h.flush();
  assert.equal(modals.length, 1);
  p.setData({ busy: true });
  modals[0].success({ confirm: true });
  await a;
  await b;
  assert.equal(h.calls.filter((c) => c.action === 'createOrderChange').length, 0);
  p.setData({ busy: false });
  const c = p.submitChange();
  await h.flush();
  modals[1].success({ confirm: true });
  await c;
  assert.equal(h.calls.filter((c2) => c2.action === 'createOrderChange').length, 1);
});

function ordersPage(db) {
  const h = harness();
  h.api((action, params) => {
    let rows = db.filter((o) => !params.since || o.paidAt > params.since);
    return rows.slice(params.page * 20, params.page * 20 + 20);
  });
  const p = h.page('admin/orders/orders');
  return { h, p };
}
const mk = (n, from = 0) =>
  Array.from({ length: n }, (_, i) => ({
    _id: 'o' + (from + i),
    status: 'paid',
    fulfillment: 'dinein',
    paidAt: 1000 + from + i,
    items: [],
  }));

test('P3-13 后台新单轮询：翻过的页不被截回第 1 页，别的店员改过的状态按行更新', async () => {
  const db = mk(30);
  const { h, p } = ordersPage(db);
  p.setData({ tab: 'dinein' });
  await p.reload();
  await p.fetch();
  assert.equal(p.data.list.length, 30);
  db[25] = { ...db[25], preparationStatus: 'preparing' };
  p.patches = [];
  await p.checkNew();
  assert.equal(p.data.list.length, 30, '保留已翻的第 2 页');
  assert.equal(p.data.list[25].preparationStatus, 'preparing');
  assert.deepEqual(p.patches.flat(), ['list[25]'], '只提交变化的那一行');
  // 新单进来（升序，排在最后）：整表替换并提醒
  db.push(...mk(1, 30));
  let rang = 0;
  h.wx.vibrateLong = () => {
    rang++;
  };
  await p.checkNew();
  assert.equal(p.data.list.length, 31);
  assert.ok(rang >= 1, '有新单提醒');
});

test('P3-13 已加载页满 20 单时，排在后面页的新单也能发现（since 查询），推进按钮只更新这一行', async () => {
  const db = mk(40);
  const { h, p } = ordersPage(db);
  p.setData({ tab: 'dinein' });
  await p.reload();
  await h.flush();
  await h.flush();
  await h.flush();
  assert.equal(p.data.list.length, 20);
  assert.equal(p.data.noMore, false);
  let rang = 0;
  h.wx.vibrateLong = () => {
    rang++;
  };
  await p.checkNew();
  assert.equal(rang, 0, '没翻到的旧单（第 2 页）不当新单提醒');
  db.push(...mk(1, 40));
  await p.checkNew();
  assert.ok(rang >= 1, '新单在第 3 页也提醒');
  assert.ok(h.calls.some((c) => c.action === 'adminOrders' && c.params.since === 1039));
  await p.checkNew();
  assert.equal(rang, 1, '同一张新单只提醒一次');
  assert.equal(p.data.list.length, 20, '不把后面页的新单插进当前列表');
  p.patches = [];
  await p.start({ currentTarget: { dataset: { id: 'o3' } } });
  assert.ok(p.patches.flat().includes('list[3]') && !p.patches.flat().includes('list'), '推进状态只提交这一行');
});
