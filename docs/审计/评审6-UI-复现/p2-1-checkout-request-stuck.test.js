// P2-1 结算页：建单回包丢失后改备注/地址/方式再点付款，沿用旧 requestId → 服务端 REQUEST_CHANGED，页面原地反复报错，
// 已建好的未付款单（占着库存）顾客看不到入口。用例通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { seedShop, bridge, harness, all, shop, settle } = require('./_setup');

const real = { MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY };
test.afterEach(() => Object.assign(shop, real));

async function openCheckout() {
  await seedShop();
  const h = harness();
  const net = bridge(h);
  h.storage.set('cart_v1', {
    takeout: [{ productId: 'p', skuId: 's', name: '海盐卷', skuName: '默认', price: 1200, qty: 1, max: 30 }],
  });
  const p = h.page('pages/checkout/checkout');
  await p.onLoad({ mode: 'takeout', fulfillment: 'pickup' });
  await settle(h, 10);
  assert.equal(p.data.quoteReady, true, '报价就绪');
  return { h, p, net };
}

test('P2-1 回包丢失后改备注再付款：同一 requestId 内容不一致，页面卡在“同一次下单请求内容不一致”，不跳到已建的订单', async () => {
  const { h, p, net } = await openCheckout();
  net.failNext = true; // 服务端已建单，客户端收到超时
  await p.submit();
  await settle(h, 10);
  let orders = await all('orders');
  assert.equal(orders.length, 1, '服务端已经建了一张单');
  assert.equal(orders[0].status, 'unpaid');
  assert.ok(h.toasts().includes('网络不太好，请重试'));

  // 顾客按提示“重试”前顺手补了备注
  p.onRemark({ detail: { value: '少放糖' } });
  for (let i = 0; i < 3; i++) {
    await p.submit();
    await settle(h, 10);
  }
  const toasts = h.toasts();
  assert.equal(toasts.filter((t) => /同一次下单请求内容不一致/.test(t)).length, 3, toasts.join(' | '));
  assert.ok(!h.events.some((e) => e[0] === 'redirect'), '始终没有进入订单页');
  orders = await all('orders');
  assert.equal(orders.length, 1);
  assert.equal(orders[0].remark || '', '', '已建的单没有备注，顾客也看不到它');
  assert.equal(orders[0].status, 'unpaid', '未付款单占着库存直到超时取消');
});

test('P2-1 根因：备注、跑腿门牌、取货方式变化时前端不换 requestId（只有托盘、自取时间、自取电话会换）', async () => {
  const { h, p, net } = await openCheckout();
  net.failNext = true;
  await p.submit();
  await settle(h, 10);
  // 换回同样的方式但改了备注，前端 token 不变；直接检查前端没有在这些输入上换号
  const before = p.token;
  p.onRemark({ detail: { value: '放门口' } });
  p.setData({ ship: { name: '张三', phone: '13800000000', lat: 30, lng: 120, address: '某路1号', room: '' } });
  p.onShipInput({ currentTarget: { dataset: { k: 'room' } }, detail: { value: '3-201' } });
  p.chooseFulfillment({ currentTarget: { dataset: { f: 'courier' } } });
  await settle(h, 1000);
  assert.equal(p.token, before, '备注、门牌、取货方式变化都没有换 requestId');
});
