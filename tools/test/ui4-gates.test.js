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

test('P3-8 资金页“查看订单”是 .op 链接（88rpx 热区），回首页书签保持不压卡片内容的取舍', () => {
  const read = (rel) => fs.readFileSync(path.join(gates.ROOT, rel), 'utf8');
  assert.equal((read('admin/finance/finance.wxml').match(/class="op" [^>]*bindtap="openOrder"[^>]*>查看订单 ›/g) || []).length, 2);
  assert.ok(/right: calc\(54rpx - var\(--gutter, 32rpx\) - var\(--sp-4, 32rpx\)\)/.test(read('components/home-btn/home-btn.wxss')));
});

test('P3-10 动态桌名印章不用手写字体：.stamp.dyn 改系统字体，所有显示 tableName 的印章都带 dyn', () => {
  const css = fs.readFileSync(path.join(gates.ROOT, 'app.wxss'), 'utf8');
  const dyn = (css.match(/\.stamp\.dyn \{([^}]*)\}/) || [])[1] || '';
  assert.ok(/PingFang SC/.test(dyn) && !/ShiyiHand/.test(dyn));
  let n = 0;
  for (const file of gates.files(gates.ROOT).filter((f) => f.endsWith('.wxml'))) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/<text[^>]*class="([^"]*)"[^>]*>\{\{[^}]*tableName/g)) {
      n++;
      if (/\bstamp\b/.test(m[1])) assert.ok(/\bdyn\b/.test(m[1]), path.relative(gates.ROOT, file) + ': 桌名印章缺 dyn');
    }
  }
  assert.ok(n >= 5);
});
