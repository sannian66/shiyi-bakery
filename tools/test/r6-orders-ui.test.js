// 评审6-订单 P2-1 / P3-1 / P3-2 页面回归：后台首页在给定数据下实际显示什么（wxml-render 展开），不对源码做正则。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./mp-harness');
const { render, find, findAll, text, hasClass } = require('./wxml-render');

async function home(d, owner = true) {
  const h = harness();
  h.app.login = async () => ({ isOwner: owner });
  h.api(async (action) => (action === 'dashboard' ? d : action === 'fundsAlerts' ? { count: 0 } : {}));
  const p = h.page('admin/index/index');
  await p.load();
  return { p, root: render('admin/index/index.wxml', p.data) };
}

test('P2-1 后台首页“运单需处理”：逐条列出订单与原因，点进发货管理对应方式', async () => {
  const { root } = await home({
    shipmentAttention: 2,
    shipmentAttentionList: [
      { _id: 's1', orderId: 'o1', orderNo: 'N1', orders: 1, fulfillment: 'express', reason: '失败', error: '余额不足' },
      {
        _id: 's2',
        orderId: 'o2',
        orderNo: 'N2',
        orders: 3,
        fulfillment: 'courier',
        reason: '排队超过10分钟',
        error: '',
      },
    ],
  });
  const warn = find(root, (n) => hasClass(n, 'warn') && /运单需要处理/.test(text(n)));
  assert.ok(warn);
  assert.match(text(warn), /2 个运单需要处理/);
  const rows = findAll(warn, (n) => n.attrs.bindtap === 'go');
  assert.equal(rows.length, 2);
  assert.match(text(rows[0]), /订单 N1：失败（余额不足）/);
  assert.match(text(rows[1]), /订单 N2等 3 单：排队超过10分钟/);
  assert.equal(rows[0].attrs['data-url'], '/admin/fulfillment/fulfillment?kind=express');
  assert.equal(rows[1].attrs['data-url'], '/admin/fulfillment/fulfillment?kind=courier');
  const none = await home({ shipmentAttention: 0, shipmentAttentionList: [] });
  assert.ok(!find(none.root, (n) => hasClass(n, 'warn') && /运单需要处理/.test(text(n))));
});

test('P2-1 fulfillmentWorker 心跳停了：店主看到部署级告警（技术细节可展开），店员不显示', async () => {
  for (const owner of [true, false]) {
    const { p, root } = await home({ timerOk: true, fulfillmentWorkerOk: owner ? false : null }, owner);
    const warn = findAll(root, (n) => hasClass(n, 'warn') && /联系开发者/.test(text(n)));
    if (!owner) {
      assert.equal(warn.length, 0);
      continue;
    }
    assert.equal(warn.length, 1);
    assert.match(text(warn[0]), /自动发货任务超过10分钟没有运行/);
    p.toggleDeployDetail();
    const open = findAll(
      render('admin/index/index.wxml', p.data),
      (n) => /联系开发者/.test(text(n)) && hasClass(n, 'warn'),
    );
    assert.match(text(open[0]), /fulfillmentWorker 心跳/);
  }
});
