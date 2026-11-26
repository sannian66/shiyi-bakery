// 评审5-UI P2-1 / P2-2 回归：订单小票逐行相加等于合计（顾客端与后台同口径）；带 loading 的调用失败时先收 loading 再弹错误。
// 页面在 vm 里加载（mp-harness），小票按页面数据用 wxml-render 展开后读“显示出来的金额”，不对源码做正则。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { harness } = require('./mp-harness');
const { render, findAll, find, text, hasClass } = require('./wxml-render');
const { lib } = require('./helpers');

const orders = lib('orders');
const yuan = (s) => Math.round(Number(String(s).replace(/[^\d.]/g, '')) * 100);

/** 满50减10：30+20 元两行，按服务端同一算法生成订单 */
function discountedOrder(extra = {}) {
  const lines = [
    { lineId: 'L1', productId: 'a', skuId: 's', name: '吐司', skuName: '默认', price: 3000, qty: 1 },
    { lineId: 'L2', productId: 'b', skuId: 's', name: '可颂', skuName: '默认', price: 2000, qty: 1 },
  ];
  const b = orders.bill(
    lines,
    { fullReduceTiers: [{ over: 5000, off: 1000 }] },
    { fulfillment: 'pickup', source: 'menu' },
    null,
  );
  return {
    _id: 'o1',
    orderNo: 'N1',
    status: 'paid',
    source: 'menu',
    fulfillment: 'pickup',
    createdAt: Date.UTC(2026, 10, 26, 1),
    paidAt: Date.UTC(2026, 10, 26, 1),
    ...b,
    ...extra,
  };
}

/** 小票卡片里逐行读金额：商品行 + 运费 − 优惠，并读出“当前订单金额” */
function receiptOf(root, lineClass) {
  const card = find(root, (n) => findAll(n, (x) => text(x) === '当前订单金额').length && hasClass(n, 'card'));
  assert.ok(card, '找到小票');
  const lines = findAll(card, (n) => hasClass(n, lineClass)).map((n) => {
    const amt = n.children.filter((c) => c.tag === 'text').pop();
    return yuan(text(amt));
  });
  const rows = findAll(card, (n) => hasClass(n, 'between') && hasClass(n, 'small'));
  let extra = 0;
  for (const r of rows) {
    const [label, amt] = r.children.filter((c) => c.tag === 'text').map(text);
    if (/邮费|配送费/.test(label)) extra += yuan(amt);
    if (/优惠|满/.test(label)) extra -= yuan(amt);
  }
  const totalRow = find(card, (n) => n.tag === 'price');
  return { lines, sum: lines.reduce((s, x) => s + x, 0) + extra, total: totalRow.attrs.value };
}

test('P2-1 顾客端订单详情：商品行显示原价小计，保留优惠行，逐行相加 = 当前订单金额', async () => {
  const h = harness();
  const o = discountedOrder();
  h.api(async (action) => (action === 'order' ? o : {}));
  const p = h.page('pages/order/order');
  p.onLoad({ id: 'o1' });
  await p.load();
  const root = render('pages/order/order.wxml', p.data);
  const r = receiptOf(root, 'line');
  assert.deepEqual(r.lines, [3000, 2000], '行金额是原价小计，不是分摊后的 24/16');
  assert.equal(r.total, 4000);
  assert.equal(r.sum, r.total, '30 + 20 − 10 = 40');
  const discountRow = findAll(root, (n) => hasClass(n, 'between') && /满|优惠/.test(text(n.children[0] || {})));
  assert.ok(discountRow.length, '优惠行保留');
  p.onHide && p.onHide();
});

test('P2-1 后台订单详情与顾客端同口径（含运费）；退款弹层另标优惠后实付', async () => {
  const h = harness();
  const o = discountedOrder({
    fulfillment: 'express',
    shippingFee: 800,
    total: 4800,
    address: { name: '甲', phone: '1' },
  });
  h.api(async (action) => (action === 'adminOrder' ? o : action === 'orderRefunds' ? [] : {}));
  const p = h.page('admin/order/order');
  p.onLoad({ id: 'o1' });
  await p.load();
  const root = render('admin/order/order.wxml', p.data);
  const r = receiptOf(root, 'it');
  assert.deepEqual(r.lines, [3000, 2000]);
  assert.equal(r.sum, 4800);
  assert.equal(r.total, 4800);
  p.refund();
  const sheet = render('admin/order/order.wxml', p.data);
  const notes = findAll(sheet, (n) => text(n).startsWith(' · 优惠后实付') || /^· 优惠后实付/.test(text(n))).map(text);
  assert.ok(notes.some((t) => t.includes('¥24')) && notes.some((t) => t.includes('¥16')), JSON.stringify(notes));
});

test('P2-2 带 loading 的调用失败：先 hideLoading 再 showToast，loading 只收一次；成功路径照常收起', async () => {
  const seq = [];
  let result = { ok: false, msg: '库存不足', code: 400 };
  global.wx = {
    showLoading: () => seq.push('showLoading'),
    hideLoading: () => seq.push('hideLoading'),
    showToast: (r) => seq.push('showToast:' + r.title),
    cloud: { callFunction: () => Promise.resolve({ result }) },
  };
  const file = path.resolve(__dirname, '../../miniprogram/utils/api.js');
  delete require.cache[file];
  const api = require(file);
  try {
    await assert.rejects(api.call('createOrder', {}, { loading: '下单中' }));
    assert.deepEqual(seq, ['showLoading', 'hideLoading', 'showToast:库存不足']);
    seq.length = 0;
    global.wx.cloud.callFunction = () => Promise.reject(new Error('timeout'));
    const origError = console.error;
    console.error = () => {};
    await assert.rejects(api.call('confirmPay', {}, { loading: true }));
    console.error = origError;
    assert.deepEqual(seq, ['showLoading', 'hideLoading', 'showToast:网络不太好，请重试']);
    seq.length = 0;
    await assert.rejects(api.call('x', {}, { loading: '处理中', silent: true }));
    assert.deepEqual(seq, ['showLoading', 'hideLoading'], 'silent 失败也收起 loading');
    seq.length = 0;
    global.wx.cloud.callFunction = () => Promise.resolve({ result: (result = { ok: true, data: 1 }) });
    assert.equal(await api.call('x', {}, { loading: '处理中' }), 1);
    assert.deepEqual(seq, ['showLoading', 'hideLoading']);
  } finally {
    delete global.wx;
    delete require.cache[file];
  }
});
