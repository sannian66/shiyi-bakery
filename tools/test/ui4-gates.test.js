// 评审4-UI 静态门禁的回归：门禁本身能发现问题（用临时目录造反例），当前代码通过。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gates = require('../frontend-gates.cjs');

const tmp = (filesMap) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui4-gate-'));
  for (const [rel, body] of Object.entries(filesMap)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
};

test('P3-7 输入框读屏名称门禁：没有 aria-label/placeholder 的输入框被拦下，当前代码全部通过', () => {
  const dir = tmp({ 'a/a.wxml': '<view><text class="field-label">邮费</text><input value="{{x}}" bindinput="on" />\n<input aria-label="说明" />\n<textarea placeholder="备注"></textarea><!-- <input /> --></view>' });
  assert.deepEqual(gates.unlabeledInputs(dir), ['a/a.wxml:1']);
  assert.deepEqual(gates.unlabeledInputs(), []);
});
