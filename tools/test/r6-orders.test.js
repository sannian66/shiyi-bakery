// 评审6-订单 回归：原复现（docs/审计/评审6-订单-复现/r6-orders.test.js）改为正向断言。
// 只用内存 SDK 与虚拟时钟（orders6-env.js），不产生真实支付或物流费用。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./orders6-env');
const orders = E.lib('orders');
const finance = E.lib('finance');
const fulfillment = E.lib('fulfillment');
const admin = E.lib('admin');

const H = 3600e3;
test.beforeEach(E.reset);
test.afterEach(() => E.restore());

async function seedGroup({ fulfillments, pickupStartAt = 0, pickupEndAt = 0, stock = 10 } = {}) {
  await E.put('users', 'alice', { role: 'customer' });
  await E.put('users', 'staff', { role: 'admin', createdAt: 2 });
  await E.put('settings', 'shop', { shopName: '十一', shippingFee: 0, freeShippingOver: 0 });
  await E.put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1000, stock: 300 }],
  });
  await E.put('groups', 'g', {
    title: '团',
    startAt: E.env.clock - 1000,
    endAt: E.env.clock + 72 * H,
    allowedFulfillments: fulfillments,
    pickupStartAt,
    pickupEndAt,
    joined: 0,
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock, sold: 0 }],
  });
}
async function groupOrder(fulfillment, qty = 1, requestId = 'r1', groupId = 'g') {
  const payload = {
    source: 'group',
    groupId,
    mode: fulfillment === 'dinein' ? 'dinein' : 'takeout',
    fulfillment,
    ...(['express', 'courier'].includes(fulfillment) ? { address: E.address } : {}),
    items: [{ productId: 'p', skuId: 's', qty }],
  };
  const q = await orders.checkoutQuote('alice', payload);
  const o = await orders.createOrder('alice', { ...payload, quoteToken: q.quoteToken, requestId });
  await finance.payOrder('alice', { id: o._id });
  return E.read('orders', o._id);
}

// ---------- P1-1 团购堂食：窗口内核销、窗口过后出餐 ----------
test('P1-1 团购堂食在领取窗口内核销，出餐时窗口已过：出餐与完成都能结案', async () => {
  const start = E.env.clock - H,
    end = E.env.clock + 10 * 60e3;
  await seedGroup({ fulfillments: ['dinein'], pickupStartAt: start, pickupEndAt: end });
  const o = await groupOrder('dinein');
  await fulfillment.verifyOrder('staff', { code: o.verificationCode });
  await fulfillment.readyOrder('staff', { id: o._id });
  E.env.clock = end + 5 * 60e3;
  await admin.serveOrder({ id: o._id }, 'staff');
  const after = await E.read('orders', o._id);
  assert.equal(after.status, 'completed');
  assert.ok(after.verificationAt < end); // 核销时间保持原样，不被出餐改写
  assert.equal((await admin.dashboard('boss')).pendingDinein, 0);
});
test('P1-1 completeOrder 同样放行已核销的团购堂食；未核销的单过窗仍要求先延长或退款', async () => {
  const start = E.env.clock - H,
    end = E.env.clock + 10 * 60e3;
  await seedGroup({ fulfillments: ['dinein'], pickupStartAt: start, pickupEndAt: end });
  const a = await groupOrder('dinein', 1, 'ra');
  const b = await groupOrder('dinein', 1, 'rb');
  await fulfillment.verifyOrder('staff', { code: a.verificationCode });
  E.env.clock = end + 5 * 60e3;
  await admin.completeOrder({ id: a._id }, 'staff');
  assert.equal((await E.read('orders', a._id)).status, 'completed');
  // 未核销：过窗后仍不能核销、不能手工出餐，只能延长或退款
  await assert.rejects(fulfillment.verifyOrder('staff', { code: b.verificationCode }), /超过约定时间/);
  await assert.rejects(admin.serveOrder({ id: b._id }, 'staff'), /预约堂食请先到店核销/);
  await fulfillment.extendPickup('staff', { id: b._id, until: E.env.clock + H });
  await fulfillment.verifyOrder('staff', { code: b.verificationCode });
  await admin.serveOrder({ id: b._id }, 'staff');
  assert.equal((await E.read('orders', b._id)).status, 'completed');
});
test('P1-1 团购自取：未核销的单过窗手工取走仍被拒（窗口约束不放松）', async () => {
  const start = E.env.clock - H,
    end = E.env.clock + 10 * 60e3;
  await seedGroup({ fulfillments: ['pickup'], pickupStartAt: start, pickupEndAt: end });
  const o = await groupOrder('pickup');
  await fulfillment.readyOrder('staff', { id: o._id });
  E.env.clock = end + 60e3;
  await assert.rejects(admin.serveOrder({ id: o._id }, 'staff'), /超过约定的领取时间/);
});
