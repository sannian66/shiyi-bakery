// 文档与代码约定一致：开发说明、上线指南里的关键配置与当前实现对得上。只读文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('CLAUDE.md 记载审计修复后的关键约定', () => {
  const doc = read('CLAUDE.md');
  for (const word of [
    'bootstrapCode',
    'MOCK_ENVS',
    'quoteToken',
    'QUOTE_CHANGED',
    'tableList',
    'hero-logo.png',
    'STAFF_REFUND_LIMIT',
    'NEED_OWNER',
    'adjustProductStock',
    'common.txGet',
    'statusAfterUnlock',
    'mock-banner',
    'tools/indexes.json',
    'timeout: 60',
  ])
    assert.ok(doc.includes(word), 'CLAUDE.md 缺少 ' + word);
  assert.ok(!doc.includes('使用原 `/images/hero.png` 手绘图作小logo'), '小 logo 已改用派生图');
  assert.ok(!doc.includes('四个云函数均已保存为60秒'));
  // 读源码而不是 require：其他测试会在运行时改 shop.config 的值
  const shop = read('cloudfunctions/api/shop.config.js');
  const limit = /STAFF_REFUND_LIMIT:\s*(\d+)/.exec(shop)[1];
  assert.ok(doc.includes('默认' + limit), '退款上限默认值与 shop.config.js 一致');
  assert.ok(/MOCK_ENVS:\s*\[\s*\]/.test(shop), '代码默认不允许任何环境模拟支付');
});

test('上线指南：首位店主用一次性开店码 bootstrapCode，与 admin.joinAdmin 实现一致', () => {
  const guide = read('docs/上线指南.md');
  const section = guide.slice(guide.indexOf('**第一次成为店主'), guide.indexOf('**检查有没有陌生管理员'));
  assert.ok(section.includes('`bootstrapCode`'));
  assert.ok(!/添加字段 `inviteCode`/.test(section), '首位店主不能再用 inviteCode');
  assert.ok(read('cloudfunctions/api/lib/admin.js').includes('bootstrapCode'));
});
