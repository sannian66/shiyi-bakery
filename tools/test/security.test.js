// 评审2（代码与权限）安全修复的回归测试：内存SDK，不连接任何云端、支付或物流平台。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) { return request === 'wx-server-sdk' ? require.resolve('./mock-sdk') : originalResolve.call(this, request, ...args); };
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const payNotify = require('../../cloudfunctions/payNotify');
const logisticsNotify = require('../../cloudfunctions/logisticsNotify');
const printBridge = require('../../cloudfunctions/printBridge');
const worker = require('../../cloudfunctions/fulfillmentWorker');

const KEY = 'test-internal-key-0123456789';
const as = (openid) => { mock.__state.openid = openid; };
const call = (action, p = {}) => api.main({ action, ...p }, {});
const originalError = console.error;
let errors;
test.beforeEach(() => {
  mock.__reset(); shop.MOCK_PAY = true; shop.MCH_ID = '';
  delete process.env.INTERNAL_KEY; errors = []; console.error = (...a) => errors.push(a.join(' '));
});
test.afterEach(() => { console.error = originalError; delete process.env.INTERNAL_KEY; shop.MOCK_PAY = true; shop.MCH_ID = ''; });

const INTERNAL = ['__payNotify', '__logisticsNotify', '__fulfillmentWorker', '__labelPrinterBridge'];

test('P2-1：配置 INTERNAL_KEY 后，内部入口不带密钥、密钥错误或带 OPENID 都是 403', async () => {
  process.env.INTERNAL_KEY = KEY;
  for (const action of INTERNAL) {
    as('');
    assert.equal((await call(action)).code, 403, action + ' 无密钥');
    assert.equal((await call(action, { internalKey: KEY + 'x' })).code, 403, action + ' 错误密钥');
    assert.equal((await call(action, { internalKey: 123 })).code, 403, action + ' 非字符串密钥');
    as('customer');
    assert.equal((await call(action, { internalKey: KEY })).code, 403, action + ' 带 OPENID');
  }
  as('');
  const w = await call('__fulfillmentWorker', { internalKey: KEY });
  assert.equal(w.ok, true);
});

test('P2-1：正式环境（非模拟）没配 INTERNAL_KEY 时拒绝内部调用，写清楚日志并在后台首页提醒', async () => {
  shop.MOCK_PAY = false; shop.MCH_ID = '1900000109';
  as('');
  const r = await call('__fulfillmentWorker');
  assert.equal(r.code, 403);
  assert.ok(errors.some((e) => /INTERNAL_KEY 未配置/.test(e)), '日志说明未配置');
  assert.equal(mock.__store().counters['internal-auth-alert'].reason, 'unconfigured');
  // 后台首页提醒
  as('boss'); await call('login'); await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE });
  assert.equal((await call('dashboard')).data.internalKeyMissing, true);
  process.env.INTERNAL_KEY = KEY;
  assert.equal((await call('dashboard')).data.internalKeyMissing, false);
});

test('P2-1：模拟测试环境没配密钥时放行，但不信任外部传入的 clientIp', async () => {
  as('');
  const results = [];
  for (let i = 0; i < 6; i++) {
    results.push(await call('__labelPrinterBridge', { request: { action: 'pair', code: 'BADCODE' + i }, clientIp: '10.0.0.' + i }));
  }
  // 每次换伪造 IP 也共用同一个限流桶：第 6 次被锁
  assert.match(results[5].msg, /过多/);
  const ids = Object.keys(mock.__store().counters || {}).filter((id) => id.startsWith('label-pair-ip-'));
  assert.equal(ids.length, 1, '伪造 IP 不再各建一个计数');
});

test('P2-1：带密钥时 clientIp 才按 printBridge 信封里的平台 IP 计数', async () => {
  process.env.INTERNAL_KEY = KEY;
  as('');
  await call('__labelPrinterBridge', { internalKey: KEY, request: { action: 'pair', code: 'BADCODE1' }, clientIp: '10.0.0.1' });
  await call('__labelPrinterBridge', { internalKey: KEY, request: { action: 'pair', code: 'BADCODE2' }, clientIp: '10.0.0.2' });
  const ids = Object.keys(mock.__store().counters || {}).filter((id) => id.startsWith('label-pair-ip-'));
  assert.equal(ids.length, 2);
});

test('P2-1：四个转发云函数都从环境变量带上共享密钥；未配置时打出清晰日志', async () => {
  process.env.INTERNAL_KEY = KEY;
  mock.__state.functionHandler = async () => ({ result: { ok: true, data: {} } });
  const ctx = mock.getWXContext;
  try {
    mock.getWXContext = () => ({ OPENID: '', SOURCE: 'wx_trigger', CLIENTIP: '9.9.9.9' });
    await payNotify.main({ outTradeNo: 'O1' });
    await logisticsNotify.main({ body: '{}' });
    await printBridge.main({ httpMethod: 'POST', body: JSON.stringify({ action: 'claim' }) });
    await worker.main({ Type: 'Timer' });
    const calls = mock.__state.functionCalls.filter((c) => c.name === 'api');
    assert.deepEqual(calls.map((c) => c.data.action), ['__payNotify', '__logisticsNotify', '__labelPrinterBridge', '__fulfillmentWorker']);
    for (const c of calls) assert.equal(c.data.internalKey, KEY, c.data.action);
    assert.equal(calls[2].data.clientIp, '9.9.9.9');
    delete process.env.INTERNAL_KEY; errors = [];
    await payNotify.main({ outTradeNo: 'O2' });
    assert.ok(errors.some((e) => /INTERNAL_KEY 未配置/.test(e) && e.includes('payNotify')));
  } finally { mock.getWXContext = ctx; }
});
