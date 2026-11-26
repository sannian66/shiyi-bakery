// payNotify / logisticsNotify 云函数入口的各分支（补覆盖率）：只验证转发与返回格式，业务核对在 api 里。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const payNotify = require('../../cloudfunctions/payNotify');
const logisticsNotify = require('../../cloudfunctions/logisticsNotify');

const originalError = console.error;
const reply = (fn) => {
  mock.__state.functionHandler = fn;
};
test.beforeEach(() => {
  mock.__reset();
  mock.__state.openid = '';
  mock.__state.functionCalls = [];
  console.error = () => {};
  process.env.INTERNAL_KEY = 'k-1';
});
test.afterEach(() => {
  console.error = originalError;
  mock.__state.functionHandler = null;
  delete process.env.INTERNAL_KEY;
});

test('payNotify：带 OPENID 拒绝；没有单号直接应答；两种单号字段都转发；api 未成功或调用异常让微信重试', async () => {
  mock.__state.openid = 'someone';
  assert.equal((await payNotify.main({ outTradeNo: 'A' })).errcode, 403);
  mock.__state.openid = '';
  assert.deepEqual(await payNotify.main({}), { errcode: 0, errmsg: '' });
  assert.deepEqual(await payNotify.main(null), { errcode: 0, errmsg: '' });
  reply(() => ({ result: { ok: true } }));
  assert.equal((await payNotify.main({ outTradeNo: 'A' })).errcode, 0);
  assert.equal((await payNotify.main({ out_trade_no: 'B' })).errcode, 0);
  const sent = mock.__state.functionCalls.map((c) => c.data);
  assert.deepEqual(
    sent.map((d) => [d.action, d.orderNo, d.internalKey]),
    [
      ['__payNotify', 'A', 'k-1'],
      ['__payNotify', 'B', 'k-1'],
    ],
  );
  reply(() => ({}));
  assert.equal((await payNotify.main({ outTradeNo: 'C' })).errmsg, 'retry');
  reply(() => ({ result: { ok: false } }));
  assert.equal((await payNotify.main({ outTradeNo: 'C' })).errmsg, 'retry');
  reply(() => {
    throw new Error('down');
  });
  assert.equal((await payNotify.main({ outTradeNo: 'C' })).errmsg, 'retry');
  delete process.env.INTERNAL_KEY;
  reply(() => ({ result: { ok: true } }));
  await payNotify.main({ outTradeNo: 'D' });
  assert.equal(mock.__state.functionCalls.pop().data.internalKey, '', '没配密钥照样转发，由 api 拒绝并告警');
});

test('logisticsNotify：带 OPENID 403；原样转发 body；api 通过返回 200，未通过 403，异常 500', async () => {
  mock.__state.openid = 'someone';
  assert.equal((await logisticsNotify.main({ body: 'x' })).statusCode, 403);
  mock.__state.openid = '';
  reply(() => ({ result: { ok: true, data: { result: true, returnCode: '200' } } }));
  let r = await logisticsNotify.main({ body: 'param=1', isBase64Encoded: 1, headers: { a: 'b' } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(JSON.parse(r.body), { result: true, returnCode: '200' });
  const d = mock.__state.functionCalls.pop().data;
  assert.deepEqual(
    [d.action, d.body, d.isBase64Encoded, d.headers, d.internalKey],
    ['__logisticsNotify', 'param=1', true, { a: 'b' }, 'k-1'],
  );
  reply(() => ({ result: { result: true, message: '成功' } })); // 快递100 风格的直接结果
  r = await logisticsNotify.main({ body: '' });
  assert.equal(r.statusCode, 200);
  assert.equal(JSON.parse(r.body).message, '成功');
  assert.deepEqual(mock.__state.functionCalls.pop().data.headers, {});
  reply(() => ({ result: { ok: false } }));
  assert.equal((await logisticsNotify.main({ body: '' })).statusCode, 403);
  reply(() => ({}));
  assert.equal((await logisticsNotify.main({ body: '' })).statusCode, 403);
  reply(() => {
    throw new Error('down');
  });
  assert.equal((await logisticsNotify.main({ body: '' })).statusCode, 500);
});
