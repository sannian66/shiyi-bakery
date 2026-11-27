// 评审6-权限安全 P3-1 复现：店主结案说明经钱包流水 note 原文漏给顾客。用例通过 = 问题仍存在。
// 运行：node --test "docs/审计/评审6-权限安全-复现/*.test.js"
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { mock, stubProviderReady } = require('../../../tools/test/helpers');
stubProviderReady();
const API_DIR = path.resolve(__dirname, '../../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const api = require(API_DIR);

const store = () => mock.__store();
const put = (c, id, data) => common.C(c).doc(id).set({ data });
const saved = { mch: shop.MCH_ID, mock: shop.MOCK_PAY };
const original = { ...mock.cloudPay };

test.beforeEach(async () => {
  mock.__reset();
  common.resetSecretCache();
  Object.assign(mock.cloudPay, original);
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', { memberLevels: [] });
});
test.after(() => {
  shop.MCH_ID = saved.mch;
  shop.MOCK_PAY = saved.mock;
  Object.assign(mock.cloudPay, original);
});

async function paidOrder() {
  mock.__state.openid = 'alice';
  const p = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty: 1 }] };
  const q = await orders.checkoutQuote('alice', p);
  const o = await orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  await finance.verifyPayment(o._id);
  return store().orders[o._id];
}

test('P3-1 线下已退结案说明（店主内部备注）出现在顾客 wallet 流水 note 里', async () => {
  const o = await paidOrder();
  // 让微信退款进入 failed（金额不符），只能由店主「线下已退」结案
  const realRefund = mock.cloudPay.refund;
  mock.cloudPay.refund = async (p) => {
    const r = await realRefund.call(mock.cloudPay, p);
    mock.__state.refundFees.set(p.outRefundNo, p.refundFee - 100);
    return r;
  };
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    reason: '顾客不想要了',
    requestId: 'leak1',
  });
  assert.equal(r.status, 'failed');
  const INTERNAL = '内部：此人难缠，已从老板私人微信转账，凭证见相册';
  await finance.resolveRefund('boss', { id: r._id, resolution: 'offline', note: INTERNAL });

  // 对照：订单详情的退款记录走白名单，不给 resolutionNote（评审4 P3-5 的设计）
  mock.__state.openid = 'alice';
  const detail = await api.main({ action: 'order', id: o._id }, {});
  assert.equal(detail.ok, true);
  assert.ok(!JSON.stringify(detail.data.refunds).includes(INTERNAL), '订单详情已按白名单隐藏结案说明');

  // 问题：顾客「会员/钱包」页的流水 note 原样带出店主写的结案说明
  const w = await api.main({ action: 'wallet' }, {});
  assert.equal(w.ok, true);
  const leaked = w.data.ledger.filter((row) => String(row.note).includes(INTERNAL));
  assert.equal(leaked.length, 1, '结案说明经 ledger.note 漏给顾客');
  assert.equal(leaked[0].note, '线下已退：' + INTERNAL);
});

test('P3-1 店主余额调整原因（必填、内部填写）原文出现在顾客 wallet 流水 note 里', async () => {
  const REASON = '内部：投诉安抚，下次别再给他补';
  await finance.adjustBalance('boss', { openid: 'alice', delta: 500, reason: REASON, requestId: 'adj1' });
  mock.__state.openid = 'alice';
  const w = await api.main({ action: 'wallet' }, {});
  assert.equal(w.ok, true);
  assert.ok(
    w.data.ledger.some((row) => row.note === REASON),
    '调整原因原文给到顾客',
  );
});
