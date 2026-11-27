// 商业交付加固的回归测试：事务内状态复核、入口防护等。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const mock = require('./mock-sdk');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  if (req === 'wx-server-sdk') return require.resolve('./mock-sdk');
  return origResolve.call(this, req, ...rest);
};
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const orders = require(path.join(API_DIR, 'lib/orders.js'));

test('超10天自动确认收货：有财务锁/改单/退款的已发货单不被改成已完成', async () => {
  mock.__reset();
  const old = Date.now() - 11 * 24 * 3600e3;
  const base = { status: 'shipped', shippedAt: old, openid: 'c', items: [] };
  mock.__store().orders = {
    a: { _id: 'a', ...base },
    b: { _id: 'b', ...base, financialLock: true },
    c: { _id: 'c', ...base, pendingRefundId: 'R1' },
    d: { _id: 'd', ...base, pendingChangeId: 'X1' },
  };
  const r = await orders.expireJob();
  assert.equal(r.autoCompleted, 1);
  const s = mock.__store().orders;
  assert.equal(s.a.status, 'completed');
  assert.equal(s.a.autoCompleted, true);
  for (const id of ['b', 'c', 'd']) assert.equal(s[id].status, 'shipped', id);
});
