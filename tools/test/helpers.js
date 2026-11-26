// 测试公用样板（评审4-code P3-2）：把 wx-server-sdk 重定向到内存 SDK，并给出云函数目录路径。
// 用法：const { mock } = require('./helpers');  —— 必须在 require 任何云函数代码之前。
// 全部用例文件都经这里接内存 SDK（fix/eng4 迁移完毕），不要再在用例里自己改 Module._resolveFilename。
'use strict';
const Module = require('module');
const path = require('path');

const MOCK_PATH = path.join(__dirname, 'mock-sdk.js');
if (!Module._resolveFilename.__shiyiMock) {
  const original = Module._resolveFilename;
  const redirected = function (request, ...rest) {
    return request === 'wx-server-sdk' ? MOCK_PATH : original.call(this, request, ...rest);
  };
  redirected.__shiyiMock = true;
  Module._resolveFilename = redirected;
}
const mock = require('./mock-sdk');
const ROOT = path.resolve(__dirname, '../..');
const FUNCTIONS = path.join(ROOT, 'cloudfunctions');
const API = path.join(FUNCTIONS, 'api');
/** 云函数入口：fn('payNotify') */
const fn = (name) => require(path.join(FUNCTIONS, name));
/** api 的 lib 模块：lib('finance') */
const lib = (name) => require(path.join(API, 'lib', name));
/** 临时拦截 console.error，返回收集到的行；restore() 复原。 */
function captureConsoleError() {
  const original = console.error;
  const lines = [];
  console.error = (...a) => lines.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' '));
  lines.restore = () => {
    console.error = original;
  };
  return lines;
}
/**
 * orders 下单要问 fulfillment.providerReady（跑腿/快递接口是否配置）：业务用例里一律视为已配置，
 * 只替换 orders.js 里的那一次 require('./fulfillment')，其他模块照常加载真实 fulfillment。重复调用只装一次。
 */
function stubProviderReady() {
  if (Module._load.__shiyiProviderStub) return;
  const load = Module._load;
  const stubbed = function (req, parent, ...rest) {
    if (req === './fulfillment' && parent && /lib[\\/]orders\.js$/.test(parent.filename))
      return { providerReady: async () => ({ ready: true }) };
    return load.call(this, req, parent, ...rest);
  };
  stubbed.__shiyiProviderStub = true;
  Module._load = stubbed;
}
module.exports = { mock, MOCK_PATH, ROOT, FUNCTIONS, API, fn, lib, captureConsoleError, stubProviderReady };
