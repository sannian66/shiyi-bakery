// P3-4 复现：上线指南「手写标题字体…（styles/hand-font.js，约 270KB）」与包内实际大小不符（当前约 356KB，偏差 >25%），
// 而且这是店主判断“要不要把字体搬到云存储”的依据。用例通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT } = require('./env');

test('P3-4 上线指南写的字体包大小与实际偏差超过 25%', () => {
  const guide = fs.readFileSync(path.join(ROOT, 'docs/上线指南.md'), 'utf8');
  const m = /hand-font\.js`，约 (\d+)KB/.exec(guide);
  assert.ok(m, '指南里已不再写死字体大小（问题已修复）');
  const claimed = Number(m[1]) * 1024;
  const actual = fs.statSync(path.join(ROOT, 'miniprogram/styles/hand-font.js')).size;
  assert.ok(Math.abs(actual - claimed) / actual > 0.25, `文档 ${m[1]}KB，实际 ${Math.round(actual / 1024)}KB`);
});
