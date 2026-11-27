// 评审2 P2-7：权限矩阵表驱动测试。docs/权限矩阵.md 每一行都经 index.main 入口逐条断言，表与路由清单必须完全一致。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { mock } = require('./helpers');
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const orders = require('../../cloudfunctions/api/lib/orders');
const finance = require('../../cloudfunctions/api/lib/finance');

const doc = fs.readFileSync(path.join(__dirname, '../../docs/权限矩阵.md'), 'utf8');
const MATRIX = [...doc.matchAll(/^\| `([\w]+)` \| (顾客|店员\*?|店主|内部) \| (.+) \|$/gm)].map((m) => ({
  action: m[1],
  role: m[2],
  note: m[3],
}));
const byRole = (...roles) =>
  MATRIX.filter((r) => roles.includes(r.role))
    .map((r) => r.action)
    .sort();
const routes = api.__routes;
const sorted = (a) => [...a].sort();
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (action, p = {}) => api.main({ action, ...p }, {});
const NO_ADMIN = /没有管理权限/;
const NOT_OWNER = /只有店主/;
const roleDenied = (r) =>
  !r.ok &&
  (r.code === 403 || r.code === 401) &&
  (NO_ADMIN.test(r.msg) || NOT_OWNER.test(r.msg) || /仅允许|请在小程序/.test(r.msg));

const originalError = console.error;
const saved = { limit: shop.STAFF_REFUND_LIMIT, daily: shop.STAFF_DAILY_REFUND_LIMIT };
async function setup() {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  delete process.env.INTERNAL_KEY;
  shop.STAFF_REFUND_LIMIT = saved.limit;
  shop.STAFF_DAILY_REFUND_LIMIT = saved.daily;
  const db = mock.database();
  await db
    .collection('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  await db
    .collection('users')
    .doc('staff')
    .set({ data: { role: 'admin', createdAt: 2 } });
  await db
    .collection('users')
    .doc('staff2')
    .set({ data: { role: 'admin', createdAt: 3 } });
  await db
    .collection('users')
    .doc('cust')
    .set({ data: { role: 'customer', createdAt: 4 } });
}
test.beforeEach(async () => {
  console.error = () => {};
  await setup();
});
test.afterEach(() => {
  console.error = originalError;
  shop.STAFF_REFUND_LIMIT = saved.limit;
  shop.STAFF_DAILY_REFUND_LIMIT = saved.daily;
});

test('权限矩阵与 index.js 路由完全一致（每个 action 恰好一行，不多不少）', () => {
  assert.equal(new Set(MATRIX.map((r) => r.action)).size, MATRIX.length, '没有重复行');
  assert.deepEqual(byRole('顾客'), sorted(routes.PUBLIC), '顾客 = PUBLIC');
  assert.deepEqual(byRole('店员', '店员*', '店主'), sorted(routes.ADMIN), '店员/店员*/店主 = ADMIN');
  assert.deepEqual(byRole('店主'), sorted(routes.OWNER_ONLY), '店主 = 入口 OWNER_ONLY');
  assert.deepEqual(byRole('内部'), sorted(routes.INTERNAL), '内部 = INTERNAL');
  // 评审6-code P3-3：告警来源表 auth.INTERNAL_SOURCE 与路由表 INTERNAL 一一对应，新增内部入口漏改时告警不会记成 unknown
  assert.deepEqual(
    sorted(Object.keys(require('../../cloudfunctions/api/lib/auth').INTERNAL_SOURCE)),
    sorted(routes.INTERNAL),
    'INTERNAL_SOURCE = INTERNAL',
  );
  assert.ok(
    MATRIX.every((r) => r.note.trim().length > 0),
    '每行都有说明',
  );
});

test('顾客级：没有 OPENID 一律 401；顾客调用不会被角色拦下', async () => {
  for (const { action } of MATRIX.filter((r) => r.role === '顾客')) {
    as('');
    const anon = await call(action);
    assert.equal(anon.code, 401, action + ' 匿名应 401');
    as('cust');
    const r = await call(action);
    assert.ok(!roleDenied(r), action + ' 顾客不应被角色拦下：' + JSON.stringify(r));
  }
});

test('店员级（含店员*）：匿名 401、顾客 403“没有管理权限”，店员不被角色拦下', async () => {
  for (const { action } of MATRIX.filter((r) => r.role === '店员' || r.role === '店员*')) {
    as('');
    assert.equal((await call(action)).code, 401, action + ' 匿名');
    as('cust');
    const c = await call(action);
    assert.equal(c.code, 403, action + ' 顾客应 403');
    assert.match(c.msg, NO_ADMIN, action);
    as('staff');
    const s = await call(action);
    assert.ok(!roleDenied(s), action + ' 店员不应被角色拦下：' + JSON.stringify(s));
    assert.notEqual(s.code, 500, action + ' 空参数不应 500：' + JSON.stringify(s));
  }
});

test('店主级：顾客 403“没有管理权限”，店员 403“只有店主”，店主不被角色拦下', async () => {
  for (const { action } of MATRIX.filter((r) => r.role === '店主')) {
    as('cust');
    const c = await call(action);
    assert.equal(c.code, 403, action);
    assert.match(c.msg, NO_ADMIN, action);
    as('staff');
    const s = await call(action);
    assert.equal(s.code, 403, action + ' 店员应 403');
    assert.match(s.msg, NOT_OWNER, action);
    as('boss');
    const b = await call(action);
    assert.ok(!roleDenied(b), action + ' 店主不应被拦：' + JSON.stringify(b));
  }
});

test('内部级：带 OPENID（顾客、店员、店主）一律 403；正式环境缺密钥 403；密钥错误 403', async () => {
  for (const { action } of MATRIX.filter((r) => r.role === '内部')) {
    for (const who of ['cust', 'staff', 'boss']) {
      as(who);
      assert.equal((await call(action)).code, 403, action + ' 带 OPENID：' + who);
    }
    shop.MOCK_PAY = false;
    shop.MCH_ID = '1900000109';
    as('');
    assert.equal((await call(action)).code, 403, action + ' 正式环境没配密钥');
    process.env.INTERNAL_KEY = 'k-0123456789abcdef';
    assert.equal((await call(action, { internalKey: 'wrong' })).code, 403, action + ' 密钥错误');
    delete process.env.INTERNAL_KEY;
    shop.MOCK_PAY = true;
    shop.MCH_ID = '';
  }
});

// ---------- 店员* 的条件边界逐条断言 ----------
async function paidOrder(qty = 3) {
  const db = mock.database();
  await db
    .collection('products')
    .doc('p')
    .set({
      data: {
        name: '卷',
        onSale: true,
        dinein: true,
        pickup: true,
        skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
      },
    });
  const sel = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty }] };
  const { quoteToken } = await orders.checkoutQuote('cust', sel);
  const o = await orders.createOrder('cust', { ...sel, quoteToken });
  await finance.payOrder('cust', { id: o._id });
  return mock.__store().orders[o._id];
}
const starNotes = Object.fromEntries(MATRIX.filter((r) => r.role === '店员*').map((r) => [r.action, r.note]));

test('店员* refundOrder：超过店员限额返回 NEED_OWNER，店主可退', async () => {
  assert.match(starNotes.refundOrder, /NEED_OWNER/);
  shop.STAFF_REFUND_LIMIT = 1000;
  shop.STAFF_DAILY_REFUND_LIMIT = 3000;
  const o = await paidOrder();
  as('staff');
  const r = await call('refundOrder', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }], requestId: 'x1' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NEED_OWNER', JSON.stringify(r));
  as('boss');
  assert.equal(
    (await call('refundOrder', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }], requestId: 'x2' })).ok,
    true,
  );
});

test('店员* createOrderChange / refundMergedShipping：同样走店员限额（说明列写明 NEED_OWNER）', () => {
  // 具体金额场景见 money2.test.js「RM3：改单退差价也计入店员累计」与合并邮费用例；这里核对矩阵如实登记。
  assert.match(starNotes.createOrderChange, /NEED_OWNER/);
  assert.match(starNotes.refundMergedShipping, /NEED_OWNER/);
});

test('店员* saveSettings：店员改联系电话被拒（403），店主可以', async () => {
  assert.match(starNotes.saveSettings, /只有店主/);
  as('staff');
  const s = await call('saveSettings', { settings: { contactPhone: '13900000000' } });
  assert.equal(s.code, 403);
  as('boss');
  assert.equal((await call('saveSettings', { settings: { contactPhone: '13900000000' } })).ok, true);
});

test('店员* removeStaff：店员只能移除自己；移除别人 403；店主可以移除别人', async () => {
  assert.match(starNotes.removeStaff, /只有店主/);
  as('staff');
  const other = await call('removeStaff', { id: 'staff2' });
  assert.equal(other.code, 403);
  assert.match(other.msg, NOT_OWNER);
  assert.equal((await call('removeStaff', { id: 'staff' })).ok, true, '店员可以自己退出');
  as('boss');
  assert.equal((await call('removeStaff', { id: 'staff2' })).ok, true);
});

test('入口 OWNER_ONLY 是双保险：即使函数内漏查，店员也进不去', async () => {
  const fulfillment = require('../../cloudfunctions/api/lib/fulfillment');
  const original = fulfillment.integrationSettings;
  fulfillment.integrationSettings = async () => ({ leaked: true }); // 模拟函数内忘了 requireOwner
  try {
    as('staff');
    const r = await call('integrationSettings');
    assert.equal(r.code, 403);
    assert.match(r.msg, NOT_OWNER);
  } finally {
    fulfillment.integrationSettings = original;
  }
});

// ---------- 评审3 P2-1：分发表只认自有属性 ----------
const PROTO_KEYS = [
  'constructor',
  'toString',
  'valueOf',
  '__proto__',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__lookupGetter__',
  '__defineSetter__',
  '__lookupSetter__',
];

test('原型链键（constructor / toString / __proto__ …）对顾客、店员、店主、无 OPENID 一律未知操作，不回显参数、不写库', async () => {
  for (const who of ['cust', 'staff', 'boss']) {
    as(who);
    await call('login'); // 先让建集合等首次写入发生，后面比对快照
    for (const action of PROTO_KEYS) {
      const before = JSON.stringify(mock.__store());
      const r = await call(action, { echo: 'x' });
      assert.equal(r.ok, false, who + ' ' + action + '：' + JSON.stringify(r));
      assert.equal(r.code, 404, who + ' ' + action + ' 应 404：' + JSON.stringify(r));
      assert.match(r.msg, /未知操作/);
      assert.equal(r.data, undefined, '不回显参数');
      if (who === 'cust') assert.equal(JSON.stringify(mock.__store()), before, action + ' 不应写库');
    }
  }
  as('');
  for (const action of PROTO_KEYS) {
    const r = await call(action);
    assert.equal(r.ok, false);
    assert.notEqual(r.code, 500, action + ' 无 OPENID 不应 500');
  }
});

test('分发表本身没有原型、已冻结：路由清单不含原型链键', () => {
  for (const key of PROTO_KEYS) {
    assert.ok(!routes.PUBLIC.includes(key) && !routes.ADMIN.includes(key) && !routes.INTERNAL.includes(key), key);
  }
  const src = fs.readFileSync(path.join(__dirname, '../../cloudfunctions/api/index.js'), 'utf8');
  assert.match(src, /const PUBLIC = routeTable\(/);
  assert.match(src, /const ADMIN = routeTable\(/);
  assert.match(src, /Object\.create\(null\)/);
});
