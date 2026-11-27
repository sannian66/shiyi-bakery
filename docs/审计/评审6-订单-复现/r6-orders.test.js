// 评审6-订单 复现用例：用例通过 = 问题仍存在。运行：node --test "docs/审计/评审6-订单-复现/*.test.js"
// 只用现有测试工具（tools/test/orders6-env.js → mock-sdk 内存数据库、虚拟时钟），不产生真实支付或物流费用。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const E = require(path.resolve(__dirname, '../../../tools/test/orders6-env'));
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
async function groupOrder(fulfillment, qty = 1, requestId = 'r1') {
  const payload = {
    source: 'group',
    groupId: 'g',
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

module.exports = { E, H, seedGroup, groupOrder, orders, finance, fulfillment, admin };

// ---------- P1-1 团购堂食：领取窗口内核销，窗口结束后出餐即永久无法完成 ----------
test('P1-1 团购堂食在领取窗口内到店核销，制作完成时窗口已过：出餐/完成被拒且无法延长，订单永久停在进行中', async () => {
  const start = E.env.clock - H,
    end = E.env.clock + 10 * 60e3; // 领取窗口还剩 10 分钟
  await seedGroup({ fulfillments: ['dinein'], pickupStartAt: start, pickupEndAt: end });
  const o = await groupOrder('dinein');
  // 顾客按时到店，店员扫码核销（团购堂食先核销再制作）
  await fulfillment.verifyOrder('staff', { code: o.verificationCode });
  await fulfillment.readyOrder('staff', { id: o._id });
  E.env.clock = end + 5 * 60e3; // 出餐时窗口刚过 5 分钟
  await assert.rejects(admin.serveOrder({ id: o._id }, 'staff'), /超过约定的领取时间/);
  await assert.rejects(admin.completeOrder({ id: o._id }, 'staff'), /超过约定的领取时间/);
  // 提示让“先延长领取时间”，但已核销的单不能延长
  await assert.rejects(fulfillment.extendPickup('staff', { id: o._id, until: E.env.clock + H }), /不能延长/);
  const after = await E.read('orders', o._id);
  assert.equal(after.status, 'paid'); // 永远是“进行中”
  // 已核销，所以首页“到店单超时未核销”提醒也不包含它：没有任何入口能把它结案
  const d = await admin.dashboard('boss');
  assert.equal(d.overdueInStore, 0);
  assert.ok(d.pendingDinein >= 1); // 但一直计在“待处理堂食”里
  // 自动确认收货只处理 shipped，10 天后依旧 paid
  E.env.clock += 11 * 24 * H;
  await orders.expireJob({});
  assert.equal((await E.read('orders', o._id)).status, 'paid');
});
