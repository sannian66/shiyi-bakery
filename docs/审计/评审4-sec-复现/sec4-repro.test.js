// 评审4-权限安全 复现用例（只读证明，不改业务代码）。运行：node --test "docs/审计/评审4-sec-复现/sec4-repro.test.js"
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const T = path.join(__dirname, '../../../tools/test');
const mock = require(path.join(T, 'mock-sdk'));
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? require.resolve(path.join(T, 'mock-sdk')) : resolve.call(this, req, ...rest); };
const F = path.join(__dirname, '../../../cloudfunctions/api');
const shop = require(path.join(F, 'shop.config'));
const api = require(F);
const orders = require(path.join(F, 'lib/orders'));
const finance = require(path.join(F, 'lib/finance'));
const media = require(path.join(F, 'lib/media'));
const auth = require(path.join(F, 'lib/auth'));
const { C } = require(path.join(F, 'lib/common'));
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const as = (openid) => { mock.__state.openid = openid; };
const origErr = console.error;

async function setup() {
  mock.__reset(); shop.MOCK_PAY = true; shop.MCH_ID = ''; console.error = () => {};
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'custB', { role: 'customer', createdAt: 4 });
  await put('counters', 'timer', { at: Date.now() });
  await put('products', 'p', { name: '卷', onSale: true, dinein: true, pickup: true, skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }] });
}
test.beforeEach(setup);
test.afterEach(() => { console.error = origErr; delete process.env.INTERNAL_KEY; });

test('P3：顾客 order 接口返回退款记录的店主结案说明 resolutionNote 与微信错误原文 error', async () => {
  const sel = { source: 'menu', mode: 'takeout', fulfillment: 'pickup', items: [{ productId: 'p', skuId: 's', qty: 1 }] };
  const o = await orders.createOrder('custB', { ...sel, quoteToken: (await orders.checkoutQuote('custB', sel)).quoteToken });
  await finance.payOrder('custB', { id: o._id });
  // 模拟一笔已结案的退款记录（字段名与 resolveRefund/offlineRefund 写入的一致）
  await put('refunds', 'R1', { orderId: o._id, status: 'success', amount: 1200, resolution: 'offline',
    resolutionNote: '店主备注：微信转账 凭证 4200001234 给 138****0000', error: 'NOTENOUGH 商户余额不足', createdAt: Date.now() });
  as('custB');
  const r = await api.main({ action: 'order', id: o._id }, {});
  assert.equal(r.ok, true);
  const ref = r.data.refunds.find((x) => x._id === 'R1');
  assert.match(ref.resolutionNote, /凭证/, '顾客拿到了店主内部结案说明');
  assert.match(ref.error, /商户余额不足/, '顾客拿到了微信侧错误原文');
});

test('P3：INTERNAL_KEY 不校验强度，1 位密钥也作为正式密钥生效', async () => {
  process.env.INTERNAL_KEY = '1';
  shop.MOCK_PAY = false; // 正式环境
  const r = await auth.checkInternalCall({ action: '__fulfillmentWorker', internalKey: '1' }, '');
  assert.deepEqual(r, { ok: true, trusted: true });
});

test('P3：uploadImage 的 https 地址不限主机，服务端会去请求任意 https 地址（盲 SSRF，仅店员）', async () => {
  const seen = [];
  const orig = media.fetchRemote;
  media.fetchRemote = async (url) => { seen.push(url); return Buffer.from('not-image-but-fetched'); };
  try {
    await assert.rejects(media.uploadImage('boss', { dir: 'products', file: 'https://10.0.0.1:8443/internal/admin' }), /只支持/);
  } finally { media.fetchRemote = orig; }
  assert.deepEqual(seen, ['https://10.0.0.1:8443/internal/admin'], '任意主机都会被服务端请求');
});

test('P3：全店邀请码失败计数可被顾客刷满：4 个微信号各输错 5 次，全店暂停加入 1 小时', async () => {
  await put('settings', 'secret', { inviteCode: 'Ab3xY7kQ9z', inviteExpiresAt: Date.now() + 3600e3 });
  for (let u = 0; u < 4; u++) for (let i = 0; i < 5; i++) { as('atk' + u); await api.main({ action: 'joinAdmin', code: 'wrongWrong' + i }, {}); }
  as('newStaff');
  const r = await api.main({ action: 'joinAdmin', code: 'Ab3xY7kQ9z', nickname: '新店员' }, {});
  assert.equal(r.ok, false); assert.match(r.msg, /暂停/);
});

test('P3：快递100验签不拒绝空盐，运单缺 callbackSalt 时 md5(param+"undefined") 即可通过', () => {
  const kuaidi = require(path.join(F, 'lib/integrations/kuaidi100'));
  const param = JSON.stringify({ lastResult: { nu: 'SF1', state: '3' } });
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + 'undefined'), undefined), true);
});
