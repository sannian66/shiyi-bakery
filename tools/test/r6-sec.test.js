// 评审6-权限安全 回归（由 docs/审计/评审6-权限安全-复现/ 改为正向断言）。
// P3-1：店主结案说明、余额调整原因只进流水 internalNote（店主资金页），顾客 wallet 流水 note 只见固定文案。
// P3-2：client-write 告警对 users 文档只记 openid 的 sha256 前 12 位。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { mock, stubProviderReady } = require('./helpers');
stubProviderReady();
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const views = require(path.join(API_DIR, 'lib/finance/views.js'));
const api = require(API_DIR);

const store = () => mock.__store();
const put = (c, id, data) => common.C(c).doc(id).set({ data });
const saved = { mch: shop.MCH_ID, mock: shop.MOCK_PAY };
const original = { ...mock.cloudPay };
const originalError = console.error;
const callAs = (openid, action, p = {}) => {
  mock.__state.openid = openid;
  return api.main({ action, ...p }, {});
};

test.beforeEach(async () => {
  mock.__reset();
  common.resetSecretCache();
  Object.assign(mock.cloudPay, original);
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  console.error = () => {};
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
  console.error = originalError;
});

async function unpaidOrder() {
  mock.__state.openid = 'alice';
  const p = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty: 1 }] };
  const q = await orders.checkoutQuote('alice', p);
  const o = await orders.createOrder('alice', { ...p, quoteToken: q.quoteToken });
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  return o;
}
async function paidOrder() {
  const o = await unpaidOrder();
  await finance.verifyPayment(o._id);
  return store().orders[o._id];
}
const customerSees = async (text) => {
  const w = await callAs('alice', 'wallet');
  assert.equal(w.ok, true);
  return { rows: w.data.ledger, leaked: JSON.stringify(w.data).includes(text) };
};
const ownerSees = async (text) => {
  const r = await callAs('boss', 'financeLedger', { openid: 'alice' });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.data.ledger.some((row) => String(row.internalNote || '').includes(text));
};

test('P3-1 线下已退结案：顾客 wallet 只见「线下已退款」，店主资金页可见说明', async () => {
  const o = await paidOrder();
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
  const { rows, leaked } = await customerSees(INTERNAL);
  assert.equal(leaked, false, '结案说明不再经 ledger.note 漏给顾客');
  assert.ok(rows.some((row) => row.type === 'refund' && row.note === '线下已退款'));
  assert.ok(rows.every((row) => !('internalNote' in row)));
  assert.equal(await ownerSees(INTERNAL), true, '店主资金页仍能看到结案说明');
});

test('P3-1 余额调整：顾客只见「余额调整」，原因留给店主', async () => {
  const REASON = '内部：投诉安抚，下次别再给他补';
  await finance.adjustBalance('boss', { openid: 'alice', delta: 500, reason: REASON, requestId: 'adj1' });
  const { rows, leaked } = await customerSees(REASON);
  assert.equal(leaked, false);
  assert.deepEqual(
    rows.map((row) => [row.type, row.note, row.walletDelta]),
    [['adjustment', '余额调整', 500]],
  );
  assert.equal(await ownerSees(REASON), true);
});

test('P3-1 卡住付款结案（确认入账）：说明与微信状态不给顾客', async () => {
  const o = await unpaidOrder();
  mock.__state.payerOf = () => ({ sub_openid: 'mallory' });
  await assert.rejects(finance.verifyPayment(o._id), /不一致/);
  const NOTE = '顾客家人代付，已电话核实，家人手机尾号 1234';
  const r = await callAs('boss', 'resolvePaymentIssue', { id: o._id, resolution: 'confirm', note: NOTE });
  assert.equal(r.ok, true, JSON.stringify(r));
  const { rows, leaked } = await customerSees('家人');
  assert.equal(leaked, false);
  assert.ok(rows.some((row) => row.type === 'payment_resolution' && row.note === '付款已核实'));
  assert.equal(await ownerSees(NOTE), true);
});

test('P3-1 旧数据：note 里已含店主原文的流水，顾客侧按类型换成固定文案', () => {
  const pub = (r) => views.publicLedgerRow({ _id: 'x', createdAt: 1, ...r }).note;
  assert.equal(pub({ type: 'refund', offline: true, note: '线下已退：老板私人微信转账' }), '线下已退款');
  assert.equal(pub({ type: 'adjustment', note: '投诉安抚' }), '余额调整');
  assert.equal(pub({ type: 'payment_resolution', note: '确认入账（微信 SUCCESS）：家人代付' }), '付款已核实');
  assert.equal(pub({ type: 'payment', note: '店主结案：确认入账（家人代付）' }), '付款已核实入账');
  // 普通流水原样
  assert.equal(pub({ type: 'payment', note: '订单付款' }), '订单付款');
  assert.equal(pub({ type: 'refund', note: '少一个' }), '少一个');
  assert.equal(pub({ type: 'refund' }), '');
});

test('P3-2 users/<openid> 为小程序端写入时，errors 告警只留 openid 散列', async () => {
  const OPENID = 'oVictim_RealOpenid_123456';
  await put('users', OPENID, { _openid: OPENID, role: 'admin', createdAt: 2 });
  const r = await callAs(OPENID, 'adminOrders', { tab: 'dinein' });
  assert.equal(r.ok, false, '伪造店员被拒');
  const rows = Object.values(store().errors || {}).filter((e) => e.scope === 'client-write');
  assert.ok(rows.length >= 1, '仍写 client-write 告警');
  const raw = JSON.stringify(rows);
  assert.ok(!raw.includes(OPENID), 'errors 不含 openid 原文');
  assert.ok(rows.some((e) => e.refId === 'users/h:' + common.hashId(OPENID)));
  assert.ok(raw.includes('h:' + common.hashId(OPENID)));
});

test('P3-2 非 users 集合（如 settings/secret）照常记文档 id', async () => {
  await put('settings', 'secret', { _openid: 'x', bootstrapCode: 'abc' });
  assert.equal(await common.getServerDoc('settings', 'secret'), null);
  const rows = Object.values(store().errors || {}).filter((e) => e.scope === 'client-write');
  assert.ok(rows.some((e) => e.refId === 'settings/secret'));
});

test('观察项：本环境存储域名整段锚定，环境 ID 夹在别的环境 ID 中间不再放行', () => {
  const media = require(path.join(API_DIR, 'lib/media.js'));
  const ctx = mock.getWXContext;
  mock.getWXContext = () => ({ ...ctx(), ENV: 'shiyi-prod-7g1x' });
  try {
    assert.ok(media.allowedRemote('https://7368-shiyi-prod-7g1x-1300000000.tcb.qcloud.la/products/a.png'));
    assert.ok(media.allowedRemote('https://shiyi-prod-7g1x-1300000000.tcb.qcloud.la/a.png'));
    assert.ok(media.allowedRemote('https://shiyi-prod-7g1x.tcb.qcloud.la/a.png'));
    for (const host of [
      'evil-shiyi-prod-7g1x-1300000000', // 别人的环境 ID 以本环境 ID 结尾
      '7368-evil-shiyi-prod-7g1x-1300000000',
      '7368-shiyi-prod-7g1x-ab12-1300000000', // 以本环境 ID 开头再加后缀
      '7368-shiyi-prod-7g1x-1234-1300000000',
      '7368-shiyi-prod-7g1xx-1300000000',
      '7368-xshiyi-prod-7g1x-1300000000',
    ])
      assert.equal(media.allowedRemote('https://' + host + '.tcb.qcloud.la/a.png'), '', host);
  } finally {
    mock.getWXContext = ctx;
  }
});
