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

test('P3-14 文案统一门禁：旧写法被拦下，当前代码全部通过', () => {
  const dir = tmp({ 'a/a.wxml': '<view>再试一次</view>\n<view>订单没刷新成功 · 点这里再试</view>\n<text>{{n}} 人接龙</text>\n<text>{{n}} 人已接龙</text>\n<empty text="菜单没拿到，{{e}}"/>\n<text class="chip">还剩 {{item.cd}}</text>\n<text>余额没拿到 · 重试</text>' });
  assert.deepEqual(gates.copyIssues(dir).map((x) => x.split(' ')[0]), ['a/a.wxml:1', 'a/a.wxml:2', 'a/a.wxml:3', 'a/a.wxml:5', 'a/a.wxml:6', 'a/a.wxml:7']);
  assert.deepEqual(gates.copyIssues(), []);
});

test('P3-9 手写字体覆盖门禁：读 WOFF2 cmap，新增文案缺字被拦下；原字体没有的符号按文件头豁免；注释里的字不收', () => {
  const font = fs.readFileSync(path.join(gates.ROOT, 'styles/hand-font.js'), 'utf8');
  const cps = gates.woff2Codepoints(Buffer.from(font.match(/base64,([A-Za-z0-9+/=]+)/)[1], 'base64'));
  assert.ok(cps.has('私'.codePointAt(0)), '“隐私保护提示”的“私”已收进子集');
  assert.ok(cps.size > 500);
  assert.throws(() => gates.woff2Codepoints(Buffer.from('nope')), /WOFF2/);
  const dir = tmp({ 'styles/hand-font.js': font, 'a/a.wxml': '<view class="hand">隐私</view><!-- 注释里的字不收：鑫 -->', 'a/a.js': "const t = '饕'; // 注释：鬣\n/* 块注释：麤 */" });
  assert.deepEqual(gates.missingHandGlyphs(dir), ['饕']);
  assert.ok(!gates.handFontChars(dir).has('鑫') && !gates.handFontChars(dir).has('鬣') && !gates.handFontChars(dir).has('麤'));
  assert.deepEqual(gates.missingHandGlyphs(), []);
});
