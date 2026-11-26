// 测试公用样板（评审4-code P3-2）：把 wx-server-sdk 重定向到内存 SDK，并给出云函数目录路径。
// 用法：const { mock } = require('./helpers');  —— 必须在 require 任何云函数代码之前。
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
module.exports = { mock, MOCK_PATH, ROOT, FUNCTIONS, API, fn, lib, captureConsoleError };
