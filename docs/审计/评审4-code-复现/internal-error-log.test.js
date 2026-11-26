// 评审4-code 复现：内部入口（物流回调、履约 worker、打印桥）意外异常只返回 500，不写 errors、也不 console.error。
// CLAUDE.md：“线上日志服务未开启，资金与履约失败要写入数据库记录，不要只 console.log 或吞掉错误”。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const T = path.resolve(__dirname, '../../../tools/test');
const mock = require(path.join(T, 'mock-sdk'));
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? path.join(T, 'mock-sdk.js') : resolve.call(this, req, ...rest);
};
const API = path.resolve(__dirname, '../../../cloudfunctions/api');
const shop = require(path.join(API, 'shop.config.js'));
const api = require(path.join(API, 'index.js'));
const fulfillment = require(path.join(API, 'lib/fulfillment.js'));

for (const [action, fn] of [
  ['__logisticsNotify', 'handleCallback'],
  ['__fulfillmentWorker', 'maintenance'],
]) {
  test(action + ' 意外异常：没有 errors 记录', async () => {
    mock.__reset();
    shop.MOCK_PAY = true;
    shop.MCH_ID = '';
    mock.__state.openid = '';
    mock.__state.source = 'wx_cloud';
    const orig = fulfillment[fn];
    fulfillment[fn] = async () => {
      throw new Error('boom-unexpected');
    };
    const logged = [];
    const ce = console.error;
    console.error = (...a) => logged.push(a.join(' '));
    try {
      const r = await api.main({ action, internalKey: process.env.INTERNAL_KEY || '' }, {});
      console.error = ce;
      console.log(
        action,
        JSON.stringify(r),
        'errors:',
        Object.keys(mock.__store().errors || {}).length,
        'console.error:',
        logged.filter((l) => /boom/.test(l)).length,
      );
      assert.equal(r.ok, false);
      assert.equal(r.code, 500);
      assert.equal(
        Object.values(mock.__store().errors || {}).filter((e) => /boom/.test(JSON.stringify(e))).length,
        0,
        '没写 errors',
      );
      assert.equal(logged.filter((l) => /boom/.test(l)).length, 0, '也没 console.error');
    } finally {
      console.error = ce;
      fulfillment[fn] = orig;
    }
  });
}
