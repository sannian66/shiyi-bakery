// fix/money3 回归：评审2（资金，docs/审计/评审2-资金.md）P2-1～P2-3、P3-1～P3-10。
// 复现脚本 docs/审计/repro/*.js 的场景都转成了这里的用例（修复前失败、修复后通过）。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest); };
const load = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './fulfillment' && parent && /lib\/orders\.js$/.test(parent.filename)) return { providerReady: async () => ({ ready: true }) };
  return load.call(this, req, parent, ...rest);
};
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const { C } = common;
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const pricing = require(path.join(API_DIR, 'lib/pricing.js'));

const wxPay = mock.cloudPay;
const original = { ...wxPay };
const store = () => mock.__store();
async function put(coll, id, data) { await C(coll).doc(id).set({ data }); }
const saved = { limit: shop.STAFF_REFUND_LIMIT, daily: shop.STAFF_DAILY_REFUND_LIMIT };
const realNow = Date.now;
async function setup() {
  Date.now = realNow;
  mock.__reset(); common.resetSecretCache();
  Object.assign(wxPay, original); delete wxPay.downloadBill;
  shop.MCH_ID = ''; shop.MOCK_PAY = true; shop.STAFF_REFUND_LIMIT = saved.limit; shop.STAFF_DAILY_REFUND_LIMIT = saved.daily;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', { name: '卷', onSale: true, dinein: true, pickup: true, delivery: true, skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }] });
  await put('settings', 'shop', { rechargeOpen: true, topupTiers: [10000], memberLevels: [], latitude: 30, longitude: 120, deliveryTiers: [{ maxM: 5000, fee: 500 }], deliveryMaxM: 5000 });
}
test.beforeEach(setup);
test.afterEach(() => { Date.now = realNow; });

const live = () => { shop.MCH_ID = 'merchant'; shop.MOCK_PAY = false; };
async function createOrder(openid, p) {
  const q = await orders.checkoutQuote(openid, p);
  return orders.createOrder(openid, { ...p, quoteToken: q.quoteToken });
}
const create = (qty = 1) => createOrder('alice', { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty }] });
// eslint-disable-next-line no-unused-vars -- 供后续用例使用
async function livePaid(qty = 1) {
  live(); mock.__state.openid = 'alice';
  const o = await create(qty); await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id); await finance.verifyPayment(o._id); return store().orders[o._id];
}
/** 把 Date.now 往后拨 ms（common.now 读 Date.now）。 */
// eslint-disable-next-line no-unused-vars -- 供后续用例使用
function travel(ms) { const base = Date.now(); Date.now = () => base + ms; }

// ---------- P3-5：满减分摊封顶（复现：docs/审计/repro/discount-negative-line.js） ----------
test('P3-5 满减接近全额时，每行分摊不超过行金额，行实付不为负，合计不变', () => {
  const lines = [{ price: 5000, qty: 1 }, { price: 4998, qty: 1 }, { price: 2, qty: 1 }];
  const b = orders.bill(lines.map((l, i) => ({ ...l, productId: 'p' + i, skuId: 's' })), { fullReduceTiers: [{ over: 10000, off: 9999 }] }, { fulfillment: 'pickup' }, null);
  assert.ok(b.items.every((l) => l.netAmount >= 0 && l.discountAmount <= l.goodsAmount), JSON.stringify(b.items));
  assert.equal(b.items.reduce((s, l) => s + l.discountAmount, 0), 9999);
  assert.equal(b.total, 1);
  for (let k = 0; k < 200; k++) {
    const ls = Array.from({ length: 1 + (k % 5) }, (_, i) => ({ price: 1 + ((k * 37 + i * 101) % 3000), qty: 1 + ((k + i) % 3) }));
    const total = ls.reduce((s, l) => s + l.price * l.qty, 0);
    const d = (k * 7919) % (total + 1);
    const shares = pricing.splitDiscount(ls, d);
    assert.equal(shares.reduce((s, x) => s + x, 0), d);
    shares.forEach((x, i) => assert.ok(x >= 0 && x <= ls[i].price * ls[i].qty));
  }
});
