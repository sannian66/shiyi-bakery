// 评审4 · 权限安全 P3 加固回归（由 docs/审计/评审4-sec-复现/sec4-repro.test.js 转成，断言改为“已修复”）。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest); };
const kuaidi = require('../../cloudfunctions/api/lib/integrations/kuaidi100');
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const auth = require('../../cloudfunctions/api/lib/auth');
const admin = require('../../cloudfunctions/api/lib/admin');
const { C } = require('../../cloudfunctions/api/lib/common');

const put = (coll, id, data) => C(coll).doc(id).set({ data });
const as = (openid) => { mock.__state.openid = openid; };
const call = (action, p = {}) => api.main({ action, ...p }, {});
const origErr = console.error;
const saved = { mch: shop.MCH_ID, mock: shop.MOCK_PAY, key: process.env.INTERNAL_KEY };
test.beforeEach(() => { mock.__reset(); shop.MOCK_PAY = true; shop.MCH_ID = ''; console.error = () => {}; });
test.afterEach(() => {
  console.error = origErr; shop.MCH_ID = saved.mch; shop.MOCK_PAY = saved.mock;
  if (saved.key === undefined) delete process.env.INTERNAL_KEY; else process.env.INTERNAL_KEY = saved.key;
});
const realMode = () => { shop.MOCK_PAY = false; shop.MCH_ID = '1900000109'; };
const STRONG = 'f3a9c1d27e8b4605af19c2d3e4b5a6978c0d1e2f3a4b5c6d';

test('评审4 P3-3：快递100验签拒绝空盐、缺失盐、过短盐', () => {
  const param = JSON.stringify({ lastResult: { nu: 'SF1', state: '3' } });
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + 'undefined'), undefined), false, '缺盐不能用 md5(param+"undefined") 伪造');
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + ''), ''), false, '空盐');
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + 'null'), null), false, 'null 盐');
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + 'short'), 'short'), false, '过短盐');
  const salt = 'a'.repeat(40);
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + salt), salt), true, '正常 40 位盐照常通过');
});

test('评审4 P3-2：正式环境 INTERNAL_KEY 太短或太单调按未配置拒绝并告警，首页提示密钥太弱', async () => {
  realMode();
  for (const weak of ['1', 'test-internal-key', 'ab'.repeat(20), 'x'.repeat(64)]) {
    process.env.INTERNAL_KEY = weak;
    const r = await auth.checkInternalCall({ action: '__fulfillmentWorker', internalKey: weak }, '');
    assert.deepEqual(r, { ok: false, reason: 'weak-key' }, weak);
  }
  const alert = mock.__store().counters['internal-auth-alert'];
  assert.equal(alert.reason, 'weak'); assert.equal(alert.source, 'fulfillmentWorker');
  assert.ok(!JSON.stringify(alert).includes('ab'.repeat(20)), '告警不写密钥');
  assert.equal(await auth.internalKeyWeak(), true);
  const d = await admin.dashboard();
  assert.equal(d.internalKeyWeak, true); assert.equal(d.internalKeyMissing, false);
  assert.match(d.internalAuthAlerts[0].text, /太弱/);
  // 通过入口调用同样被拒（不执行业务）
  const viaApi = await api.main({ action: '__fulfillmentWorker', internalKey: 'x'.repeat(64) }, {});
  assert.equal(viaApi.ok, false);
  // 足够强的密钥照常可信
  process.env.INTERNAL_KEY = STRONG;
  assert.deepEqual(await auth.checkInternalCall({ action: '__fulfillmentWorker', internalKey: STRONG }, ''), { ok: true, trusted: true });
  assert.equal(await auth.internalKeyWeak(), false);
});

test('评审4 P3-2：通过二次确认的模拟测试环境里弱密钥仍按值比对（不影响测试环境），不提示太弱', async () => {
  process.env.INTERNAL_KEY = 'k-1';
  assert.deepEqual(await auth.checkInternalCall({ action: '__payNotify', internalKey: 'k-1' }, ''), { ok: true, trusted: true });
  assert.equal((await auth.checkInternalCall({ action: '__payNotify', internalKey: 'k-2' }, '')).ok, false);
  assert.equal(await auth.internalKeyWeak(), false);
});
