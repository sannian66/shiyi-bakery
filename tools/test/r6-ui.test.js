// 评审6-UI 修复回归：页面逻辑用 mp-harness 加载，显示用 wxml-render 按数据展开断言（不对 WXML 源码做正则）。
// P2-1、P3-1 把页面的 wx.cloud.callFunction 直连真实云函数 api.main（内存 SDK）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, stubProviderReady } = require('./helpers');
stubProviderReady();
const shop = require('../../cloudfunctions/api/shop.config');
const { C } = require('../../cloudfunctions/api/lib/common');
const api = require('../../cloudfunctions/api/index');
const { harness, ev } = require('./mp-harness');
const wxml = require('./wxml-render');

const put = (coll, id, data) => C(coll).doc(id).set({ data });
const all = async (coll) => (await C(coll).get()).data;
const real = { MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY };
test.afterEach(() => Object.assign(shop, real));

/** 重置内存库并放一个可下单的小店：店主 boss、顾客 alice、商品 p（¥12，库存 30） */
async function seedShop() {
  mock.__reset();
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('counters', 'timer', { at: Date.now() });
  await put('products', 'p', {
    name: '海盐卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '默认', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', { fullReduceTiers: [] });
}
/** 页面直连真实 api.main；net.failNext：服务端照常执行、客户端收到超时（回包丢失） */
function bridge(h, openid = 'alice') {
  const net = { failNext: false, sent: [] };
  h.wx.cloud.callFunction = async ({ data }) => {
    mock.__state.openid = openid;
    net.sent.push(JSON.parse(JSON.stringify(data)));
    const result = await api.main(JSON.parse(JSON.stringify(data)), {});
    if (net.failNext) {
      net.failNext = false;
      throw new Error('cloud.callFunction:fail timeout');
    }
    return { result };
  };
  return net;
}
async function settle(h, ms = 10) {
  for (let i = 0; i < 5; i++) {
    await h.advance(i ? 0 : ms);
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function openCheckout(fulfillment = 'pickup') {
  await seedShop();
  const h = harness();
  const net = bridge(h);
  h.storage.set('cart_v1', {
    takeout: [{ productId: 'p', skuId: 's', name: '海盐卷', skuName: '默认', price: 1200, qty: 1, max: 30 }],
  });
  const p = h.page('pages/checkout/checkout');
  await p.onLoad({ mode: 'takeout', fulfillment });
  await settle(h, 10);
  assert.equal(p.data.quoteReady, true, '报价就绪');
  return { h, p, net };
}
const modalAnswer = (h, answer) => {
  const asked = [];
  h.wx.showModal = (r) => {
    asked.push(r);
    r.success({ confirm: answer === 'confirm', cancel: answer === 'cancel' });
  };
  return asked;
};
const createIds = (net) => net.sent.filter((d) => d.action === 'createOrder').map((d) => d.requestId);

// ───────────── P2-1 ─────────────
test('P2-1 回包丢失后改备注再付款：不再原地报“内容不一致”，弹窗说明已下单，“查看原单”直达那张单', async () => {
  const { h, p, net } = await openCheckout();
  net.failNext = true;
  await p.submit();
  await settle(h, 10);
  const [first] = await all('orders');
  assert.equal(first.status, 'unpaid');
  p.onRemark({ detail: { value: '少放糖' } });
  const asked = modalAnswer(h, 'confirm');
  await p.submit();
  await settle(h, 10);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].confirmText, '查看原单');
  assert.ok(!h.toasts().some((t) => /内容不一致/.test(t)), h.toasts().join(' | '));
  assert.deepEqual(
    h.events.filter((e) => e[0] === 'redirect'),
    [['redirect', '/pages/order/order?id=' + first._id]],
  );
  assert.equal((await all('orders')).length, 1, '没有多建一张单');
  assert.deepEqual(h.storage.get('cart_v1').takeout || [], [], '原单就是这份托盘：托盘已清空');
  const ids = createIds(net);
  assert.equal(ids[0], ids[1], '没收到答复时沿用原请求号去问服务端');
});

test('P2-1 选“按当前内容重新下单”：换新请求号建单（带新备注）并进入新订单，不再卡住', async () => {
  const { h, p, net } = await openCheckout();
  net.failNext = true;
  await p.submit();
  await settle(h, 10);
  p.onRemark({ detail: { value: '少放糖' } });
  modalAnswer(h, 'cancel');
  await p.submit();
  await settle(h, 10);
  const orders = await all('orders');
  assert.equal(orders.length, 2);
  const fresh = orders.find((o) => o.remark === '少放糖');
  assert.ok(fresh, '新单带上了新备注');
  assert.ok(h.events.some((e) => e[0] === 'redirect' && e[1].startsWith('/pages/order/order?id=' + fresh._id)));
  const ids = createIds(net);
  assert.equal(ids.length, 3);
  assert.notEqual(ids[2], ids[0], '重新下单用了新请求号');
});

test('P2-1 服务端 REQUEST_CHANGED 带回原单号与状态（只给下单人本人）', async () => {
  await seedShop();
  mock.__state.openid = 'alice';
  const q = await api.main(
    {
      action: 'checkoutQuote',
      mode: 'takeout',
      fulfillment: 'pickup',
      items: [{ productId: 'p', skuId: 's', qty: 1 }],
    },
    {},
  );
  const base = {
    action: 'createOrder',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
    requestId: 'r1',
    quoteToken: q.data.quoteToken,
  };
  const made = await api.main(base, {});
  assert.equal(made.ok, true);
  const r = await api.main({ ...base, remark: '改了' }, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'REQUEST_CHANGED');
  assert.deepEqual(r.data, { orderId: made.data._id, status: 'unpaid' });
  const r2 = await api.main({ ...base, pickupTime: '23:59' }, {});
  assert.equal(r2.code, 'REQUEST_CHANGED');
  assert.equal(r2.data.orderId, made.data._id);
});

test('P2-1 服务端已答复（未建单）后改了任何提交字段：换新请求号；内容不变沿用原号', async () => {
  const { h, p } = await openCheckout();
  // 让服务端拒单（业务错误 = 已答复、没建单），再逐项改提交字段
  const ids = [];
  h.wx.cloud.callFunction = async ({ data }) => {
    if (data.action === 'createOrder') ids.push(data.requestId);
    return { result: { ok: false, code: 400, msg: '暂不可下单' } };
  };
  p.setData({ quoteReady: true, quote: { total: 1200, quoteToken: 't' } });
  await p.submit();
  await p.submit(); // 内容不变
  p.onRemark({ detail: { value: '放门口' } });
  p.setData({ quoteReady: true });
  await p.submit();
  p.setData({
    fulfillment: 'courier',
    ship: { name: '张三', phone: '13800000000', lat: 30, lng: 120, address: '某路1号', room: '' },
    quoteReady: true,
  });
  await p.submit();
  p.onShipInput(ev({ k: 'room' }, { value: '3-201' }));
  p.setData({ quoteReady: true });
  await p.submit();
  p.setData({ fulfillment: 'pickup', quoteReady: true });
  await p.submit();
  assert.equal(ids.length, 6);
  assert.equal(ids[0], ids[1], '内容不变沿用原号');
  assert.equal(new Set(ids.slice(1)).size, 5, '备注、方式与地址、门牌、再换回自取各自换了新号');
});
