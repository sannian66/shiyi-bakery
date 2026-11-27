// P3-2 订单详情到店卡片：没设定位也写“· 导航 ›”并声明为按钮（点了没反应）；没营业时间/自取时间时文案以“ · ”开头。
// 首页店铺小票的地址行同样无定位也当按钮。评审5-UI P3-5 只修了结算与“我的”。用例通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const T = path.resolve(__dirname, '../../../tools/test');
const { harness } = require(path.join(T, 'mp-harness'));
const { render, find, text, hasClass } = require(path.join(T, 'wxml-render'));

test('P3-2 订单详情：店铺没设定位、也没营业时间，到店卡仍显示“ · 导航 ›”且是按钮', async () => {
  const h = harness();
  h.app.globalData.settings = { address: '某路1号' }; // 没有 latitude / hours
  const o = {
    _id: 'o1',
    orderNo: 'o1',
    status: 'paid',
    source: 'menu',
    fulfillment: 'pickup',
    items: [{ lineId: 'l', name: '吐司', skuName: '默认', price: 1000, qty: 1 }],
    total: 1000,
    pickupNo: '12',
  };
  h.api(async (action) => (action === 'order' ? o : {}));
  const p = h.page('pages/order/order');
  p.onLoad({ id: 'o1' });
  await p.load();
  const card = find(render('pages/order/order.wxml', p.data), (n) => n.attrs.bindtap === 'openMap');
  assert.equal(card.attrs['aria-role'], 'button');
  assert.equal(card.attrs['hover-class'], 'tap-hover');
  assert.match(text(card), /尽快来取 · 导航 ›$/);
  p.openMap(); // 没定位：什么也不发生
  // 堂食单没有自取时间、也没营业时间：一行只剩“ · 导航 ›”
  o.fulfillment = 'dinein';
  await p.load();
  const dine = find(render('pages/order/order.wxml', p.data), (n) => n.attrs.bindtap === 'openMap');
  assert.equal(text(find(dine, (n) => hasClass(n, 'muted'))), '· 导航 ›');
});

test('P3-2 首页店铺小票：没设定位时地址行仍声明为按钮、有按下效果', () => {
  const root = render('pages/index/index.wxml', {
    settings: { address: '某路1号' },
    doors: { dinein: {}, takeout: {} },
    homeLoaded: true,
    heroProducts: [],
    featured: [],
    groups: [],
  });
  const row = find(root, (n) => n.attrs.bindtap === 'openMap');
  assert.equal(row.attrs['aria-role'], 'button');
  assert.equal(row.attrs['hover-class'], 'tap-hover');
  assert.ok(!/导航/.test(text(row)));
});
