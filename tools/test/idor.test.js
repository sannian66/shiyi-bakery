// 评审3 P2-5：成体系越权测试（表驱动）。
// 一、顾客 A 拿顾客 B 的订单 / 改单补款 / 充值 / 核销码 id，逐个调用所有带 id 的顾客 action：一律被拒，数据库前后快照完全一致；
//     B 本人调用同样的参数能通过（证明用的是真实可用的 id，不是因为 id 无效才被拒）。
// 二、权限矩阵里每个 ADMIN / OWNER action 用真实 id 和完整参数：顾客调用一律 403、店员调用店主 action 一律 403，且都不写库。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const orders = require('../../cloudfunctions/api/lib/orders');
const finance = require('../../cloudfunctions/api/lib/finance');
const changes = require('../../cloudfunctions/api/lib/changes');
const { C } = require('../../cloudfunctions/api/lib/common');

const doc = fs.readFileSync(path.join(__dirname, '../../docs/权限矩阵.md'), 'utf8');
const MATRIX = [...doc.matchAll(/^\| `([\w]+)` \| (顾客|店员\*?|店主|内部) \| (.+) \|$/gm)].map((m) => ({
  action: m[1],
  role: m[2],
}));
const store = () => mock.__store();
const snapshot = () => JSON.stringify(store());
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (action, p = {}) => api.main({ action, ...p }, {});

let ids;
const originalError = console.error;
async function setup() {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  console.error = () => {};
  const put = (coll, id, data) => C(coll).doc(id).set({ data });
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('users', 'custA', { role: 'customer', createdAt: 3 });
  await put('users', 'custB', { role: 'customer', createdAt: 4 });
  await put('counters', 'timer', { at: Date.now() }); // 定时任务在跑：店员请求不触发兜底维护，快照只反映本次调用
  await put('settings', 'shop', { rechargeOpen: true, topupTiers: [10000] });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  await put('products', 'q', {
    name: '新品',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1800, stock: 10 }],
  });
  const sel = (qty) => ({
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
  });
  const place = async (who, qty) =>
    orders.createOrder(who, { ...sel(qty), quoteToken: (await orders.checkoutQuote(who, sel(qty))).quoteToken });
  // B：一张已付款到店单（可改单、有核销码）、一张未付款单、一张待补款改单、一张充值单；另有一张已发货的单（可确认收货）
  const paid = await place('custB', 2);
  await finance.payOrder('custB', { id: paid._id });
  const unpaid = await place('custB', 1);
  const shipped = await place('custB', 1);
  await finance.payOrder('custB', { id: shipped._id });
  await C('orders')
    .doc(shipped._id)
    .update({ data: { status: 'shipped', shippedAt: Date.now() } });
  const changeItems = [
    { productId: 'p', skuId: 's', qty: 2 },
    { productId: 'q', skuId: 's', qty: 1 },
  ];
  const { quoteToken } = await changes.previewOrderChange('boss', { id: paid._id, items: changeItems });
  const change = await changes.createOrderChange('boss', {
    id: paid._id,
    requestId: 'chg-1',
    items: changeItems,
    quoteToken,
  });
  assert.equal(change.status, 'awaiting_payment');
  const topup = await finance.createTopup('custB', { amount: 10000, requestId: 'tp-1' });
  ids = { paid: paid._id, unpaid: unpaid._id, shipped: shipped._id, change: change._id, topup: topup._id || topup.id };
  // 让 A 也先登录一次、建好集合，避免首次写入混进快照比对
  as('custA');
  await call('login');
  as('custB');
  await call('login');
}
test.beforeEach(setup);
test.afterEach(() => {
  console.error = originalError;
});

// 带 id 的顾客 action：参数、A 被拒时的提示、B 本人能否成功（会改状态的放在最后单独验证）
const ID_ACTIONS = {
  order: { p: () => ({ id: ids.paid }), deny: /订单不存在/ },
  confirmPay: { p: () => ({ id: ids.unpaid }), deny: /订单不存在/ },
  payOrder: { p: () => ({ id: ids.unpaid }), deny: /订单不存在/ },
  cancelOrder: { p: () => ({ id: ids.unpaid }), deny: /订单不存在/ },
  confirmReceive: { p: () => ({ id: ids.shipped }), deny: /订单不存在/ },
  payChange: { p: () => ({ id: ids.change }), deny: /补款单不存在/ },
  confirmChange: { p: () => ({ id: ids.change }), deny: /补款单不存在/ },
  payTopup: { p: () => ({ id: ids.topup }), deny: /充值单不存在/ },
  confirmTopup: { p: () => ({ id: ids.topup }), deny: /充值单不存在/ },
  // 核销码：他人订单须店员（403），与订单不存在同样拒绝；是否统一成“不存在”见交接剩余问题
  verificationQrcode: { p: () => ({ id: ids.paid }), deny: /没有管理权限|订单不存在/ },
};
// 不带他人单据 id 的顾客 action（只作用于调用者自己或公共数据）：新增顾客 action 必须在两张表之一登记
const NO_ID_ACTIONS = [
  'login',
  'joinAdmin',
  'settings',
  'home',
  'menu',
  'groups',
  'group',
  'table',
  'createOrder',
  'deliveryQuote',
  'checkoutQuote',
  'myOrders',
  'wallet',
  'createTopup',
];

test('每个顾客 action 都已分类：带 id 的逐条做越权断言，其余明确登记为不带他人 id', () => {
  const customer = MATRIX.filter((r) => r.role === '顾客')
    .map((r) => r.action)
    .sort();
  assert.deepEqual([...Object.keys(ID_ACTIONS), ...NO_ID_ACTIONS].sort(), customer);
});

test('顾客 A 对 B 的订单 / 改单补款 / 充值 / 核销码逐条调用：一律被拒、数据库不变；换成 id 字段的其他写法也一样', async () => {
  for (const [action, spec] of Object.entries(ID_ACTIONS)) {
    for (const params of [spec.p(), { ...spec.p(), orderId: spec.p().id }, { id: spec.p().id, method: 'balance' }]) {
      as('custA');
      const before = snapshot();
      const r = await call(action, params);
      assert.equal(r.ok, false, action + ' 应被拒：' + JSON.stringify(r));
      assert.notEqual(r.code, 500, action + ' 不应 500');
      assert.match(r.msg, spec.deny, action + '：' + r.msg);
      assert.equal(r.data, undefined, action + ' 被拒时不带任何数据');
      assert.equal(snapshot(), before, action + ' 被拒时不得写库');
    }
  }
  // 付款类：没有向微信发起任何下单 / 关单
  assert.equal(mock.__state.payCalls.filter((c) => !c.refund).length, 0);
});

test('对照：B 本人用同样的 id 能通过（证明上面的拒绝不是因为 id 无效）', async () => {
  as('custB');
  for (const action of [
    'order',
    'confirmPay',
    'confirmChange',
    'confirmTopup',
    'verificationQrcode',
    'payOrder',
    'payChange',
    'payTopup',
    'confirmReceive',
  ]) {
    const r = await call(action, ID_ACTIONS[action].p());
    assert.equal(r.ok, true, action + '：' + JSON.stringify(r));
  }
  await setup();
  as('custB'); // 取消要在付款之前：重新准备一套数据
  const r = await call('cancelOrder', ID_ACTIONS.cancelOrder.p());
  assert.equal(r.ok, true, 'cancelOrder：' + JSON.stringify(r));
});

test('店员、店主查看顾客订单的核销码仍可以（他人订单须店员）', async () => {
  for (const who of ['staff', 'boss']) {
    as(who);
    assert.equal((await call('verificationQrcode', { id: ids.paid })).ok, true, who);
  }
});

// ---------- 二、ADMIN / OWNER action 逐条：真实 id、完整参数 ----------
const bag = () => ({
  id: ids.paid,
  orderId: ids.paid,
  ids: [ids.paid, ids.shipped],
  orderIds: [ids.paid],
  productId: 'p',
  skuId: 's',
  groupId: 'g1',
  tableId: 't1',
  items: [{ lineId: 'x', productId: 'p', skuId: 's', qty: 1 }],
  amount: 100,
  shippingAmount: 100,
  delta: 5,
  stock: 99,
  expectedStock: 30,
  requestId: 'idor-1',
  reason: '越权测试',
  resolution: 'offline',
  note: '越权',
  code: 'ABCDEFGHJK',
  random: true,
  nickname: '黑客',
  deviceId: 'd1',
  openid: 'custA',
  expressNo: 'SF1',
  expressCompany: '顺丰速运',
  dir: 'products',
  file: Buffer.from([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0]).toString('base64'),
  settings: { contactPhone: '13900000000', notice: '越权' },
  product: { _id: 'p', name: '被改名', skus: [{ id: 's', name: '单个', price: 1, stock: 999 }] },
  category: { name: '越权' },
  table: { name: '越权' },
  group: { title: '越权' },
  kuaidi100: { enabled: true },
  day: '2026-11-25',
  days: 7,
});

test('权限矩阵每个店员级 / 店主级 action：顾客用真实 id 和完整参数调用一律 403“没有管理权限”，不写库', async () => {
  const adminActions = MATRIX.filter((r) => ['店员', '店员*', '店主'].includes(r.role)).map((r) => r.action);
  assert.ok(adminActions.length > 40);
  for (const action of adminActions) {
    for (const who of ['custA', 'custB']) {
      as(who);
      const before = snapshot();
      const r = await call(action, bag());
      assert.equal(r.code, 403, action + ' ' + who + '：' + JSON.stringify(r));
      assert.match(r.msg, /没有管理权限/, action);
      assert.equal(r.data, undefined);
      assert.equal(snapshot(), before, action + ' 顾客调用不得写库');
    }
  }
});

test('权限矩阵每个店主级 action：店员用真实 id 和完整参数调用一律 403“只有店主”，不写库；店员级 action 不受此限', async () => {
  const ownerActions = MATRIX.filter((r) => r.role === '店主').map((r) => r.action);
  assert.ok(ownerActions.length >= 15);
  for (const action of ownerActions) {
    as('staff');
    const before = snapshot();
    const r = await call(action, bag());
    assert.equal(r.code, 403, action + '：' + JSON.stringify(r));
    assert.match(r.msg, /只有店主/, action);
    assert.equal(snapshot(), before, action + ' 店员调用店主专属不得写库');
  }
});

test('被移除的店员立即失去全部店员 / 店主 action，不写库', async () => {
  as('boss');
  assert.equal((await call('removeStaff', { id: 'staff' })).ok, true);
  for (const { action } of MATRIX.filter((r) => ['店员', '店员*', '店主'].includes(r.role))) {
    as('staff');
    const before = snapshot();
    const r = await call(action, bag());
    assert.equal(r.code, 403, action);
    assert.match(r.msg, /没有管理权限/);
    assert.equal(snapshot(), before, action);
  }
});
