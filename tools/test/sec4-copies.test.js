// 评审3 P3-9：云函数分开打包，内部密钥读取与定时诊断只能各留一份副本；这里断言几份文本一致，改一处忘了改别处会失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '../../cloudfunctions');
const src = (fn) => fs.readFileSync(path.join(root, fn, 'index.js'), 'utf8');
/** 从源码里取出从 start 开头、到同缩进的第一个 '}' 行（含）为止的一段。 */
function block(text, start) {
  const i = text.indexOf(start);
  assert.ok(i >= 0, '找不到：' + start);
  const end = text.indexOf('\n}', i);
  return text.slice(i, end + 2).replace(/\r/g, '');
}

test('四个内部调用方的 internalKey() 读取逻辑完全一致', () => {
  const copies = ['payNotify', 'logisticsNotify', 'fulfillmentWorker', 'printBridge'].map((fn) => [fn, block(src(fn), 'const internalKey = () => {')]);
  for (const [fn, text] of copies.slice(1)) assert.equal(text, copies[0][1], fn + ' 的 internalKey 与 payNotify 不一致');
});

const code = (text) => text.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n'); // 只比代码，不比注释
test('api 与 fulfillmentWorker 的定时事件判断 looksLikeTimer 一致（recordTimerDiagnostic 各写各的诊断文档，不比）', () => {
  const start = 'function looksLikeTimer(';
  assert.equal(code(block(src('fulfillmentWorker'), start)), code(block(src('api'), start)));
});
