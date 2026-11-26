// 评审4 · 权限安全 P3 加固回归（由 docs/审计/评审4-sec-复现/sec4-repro.test.js 转成，断言改为“已修复”）。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest); };
const kuaidi = require('../../cloudfunctions/api/lib/integrations/kuaidi100');

test('评审4 P3-3：快递100验签拒绝空盐、缺失盐、过短盐', () => {
  const param = JSON.stringify({ lastResult: { nu: 'SF1', state: '3' } });
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + 'undefined'), undefined), false, '缺盐不能用 md5(param+"undefined") 伪造');
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + ''), ''), false, '空盐');
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + 'null'), null), false, 'null 盐');
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + 'short'), 'short'), false, '过短盐');
  const salt = 'a'.repeat(40);
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + salt), salt), true, '正常 40 位盐照常通过');
});
