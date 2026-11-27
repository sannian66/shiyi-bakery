// P2-2 后台订单列表：翻到第 2 页以后，“加载更多”请求还没回来就点进订单详情（onHide 作废了这次请求），
// 返回时走 refreshLoaded，不复位 loading → loading 永远为 true：
// 待出餐/待配送 20 秒轮询（checkNew 开头 if (loading) return）静默停掉，新单不再震动提醒；触底也不再加载更多。
// 顾客端“我的订单”同一写法（refreshLoaded 作废进行中的翻页请求）。用例通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const T = path.resolve(__dirname, '../../../tools/test');
const { harness, ev } = require(path.join(T, 'mp-harness'));

const row = (i, extra = {}) => ({
  _id: 'o' + i,
  orderNo: 'o' + i,
  status: 'paid',
  source: 'menu',
  fulfillment: 'dinein',
  items: [],
  total: 1000,
  paidAt: 1000 + i,
  createdAt: 1000 + i,
  ...extra,
});

test('P2-2 后台：翻页请求被 onHide 作废后返回，loading 卡在 true，新单轮询与触底加载都静默停止', async () => {
  const h = harness();
  let release;
  const pending = new Promise((r) => (release = r));
  let fresh = false;
  h.api(async (action, p) => {
    if (action !== 'adminOrders') return {};
    if (p.since) return fresh ? [row(999, { paidAt: 99999 })] : [];
    if (p.page === 2 && !release.done) return pending; // 第 3 页这次请求还在路上
    const base = fresh && p.page === 0 ? [row(999, { paidAt: 99999 })] : [];
    return base.concat(Array.from({ length: 20 }, (_, i) => row(p.page * 20 + i))).slice(0, 20);
  });
  const p = h.page('admin/orders/orders');
  p.onLoad({ tab: 'dinein' });
  p.onShow();
  await h.advance(10);
  p.onReachBottom();
  await h.advance(10);
  assert.equal(p.data.list.length, 40);
  p.onReachBottom(); // 第 3 页在路上
  await h.advance(10);
  assert.equal(p.data.loading, true);
  p.onHide(); // 店员点进一张订单
  release.done = true;
  release(Array.from({ length: 20 }, (_, i) => row(40 + i)));
  await h.advance(10);
  p.onShow(); // 返回列表：page=2 走 refreshLoaded
  await h.advance(10);
  assert.equal(p.data.loading, true, 'loading 没有复位');

  const before = h.calls.filter((c) => c.action === 'adminOrders').length;
  fresh = true; // 来了新的堂食单
  await h.advance(65000); // 三轮 20 秒轮询
  const after = h.calls.filter((c) => c.action === 'adminOrders').length;
  assert.equal(after, before, '轮询一次也没发出：新单没有提醒');
  assert.ok(!p.data.list.some((o) => o._id === 'o999'));
  p.onReachBottom();
  await h.advance(10);
  assert.equal(h.calls.filter((c) => c.action === 'adminOrders').length, before, '触底也不加载');
});

test('P2-2 顾客端“我的订单”：翻页请求未回时进详情再返回，refreshLoaded 作废该请求，loading 卡住、再也翻不到后面的订单', async () => {
  const h = harness();
  let release;
  const pending = new Promise((r) => (release = r));
  h.api(async (action, p) => {
    if (action !== 'myOrders') return {};
    if (p.page === 2 && !release.done) return pending;
    return Array.from({ length: 20 }, (_, i) => row(p.page * 20 + i));
  });
  const p = h.page('pages/orders/orders');
  p.onShow();
  await h.advance(10);
  p.onReachBottom();
  await h.advance(10);
  p.onReachBottom(); // 第 3 页在路上（弱网）
  await h.advance(10);
  p.open(ev({ id: 'o1' })); // 点进订单
  p.onShow(); // 很快返回
  await h.advance(10);
  release.done = true;
  release(Array.from({ length: 20 }, (_, i) => row(40 + i)));
  await h.advance(10);
  assert.equal(p.data.loading, true, 'loading 没有复位');
  assert.equal(p.data.list.length, 40, '第 3 页结果被丢弃');
  const n = h.calls.length;
  p.onReachBottom();
  await h.advance(10);
  assert.equal(h.calls.length, n, '触底不再加载，也没有“没有更多了”');
});
