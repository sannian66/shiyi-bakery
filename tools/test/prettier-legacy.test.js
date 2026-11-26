// 评审4-code P2-4：Prettier 存量清单只许减。新增文件默认纳入 format:check；存量清单里只能是逐个列出、仍然存在、
// 而且确实还没格式化的文件（格式化以后必须从清单删掉，否则它会悄悄退出检查）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const text = fs.readFileSync(path.join(ROOT, '.prettierignore'), 'utf8');
const section = (from, to) => {
  const lines = text.split('\n');
  const a = lines.findIndex((l) => l.includes(from));
  const b = lines.findIndex((l, i) => i > a && l.includes(to));
  return lines.slice(a + 1, b < 0 ? undefined : b).filter((l) => l.trim() && !l.startsWith('#'));
};
const legacy = section('—— 存量 ——', '—— 始终忽略 ——');
let prettier = null;
try {
  prettier = require(require.resolve('prettier', { paths: [ROOT] }));
} catch (_) {
  prettier = null; // Node 16 兼容层只跑业务测试、不装开发依赖：只做清单结构检查
}

test('存量清单逐个列文件、不用目录或通配，且文件都还在', () => {
  // 2026-11-26 fix/eng4 全仓格式化后存量清单已清空，只许保持为空（新文件、旧文件都纳入 format:check）。
  assert.equal(legacy.length, 0, '存量清单已清空，不许再往里加文件');
  for (const f of legacy) {
    assert.ok(!/[*?[\]]|\/$/.test(f), f + '：存量清单不许用目录或通配，新文件必须纳入格式检查');
    assert.ok(fs.statSync(path.join(ROOT, f)).isFile(), f + ' 已不存在，请从 .prettierignore 删掉');
  }
  assert.equal(new Set(legacy).size, legacy.length, '没有重复条目');
});

test(
  '存量清单里的文件确实还没格式化（格式化后要删掉条目）',
  { skip: prettier ? false : '未安装 prettier' },
  async () => {
    const config = await prettier.resolveConfig(path.join(ROOT, 'package.json'));
    const formatted = [];
    for (const f of legacy) {
      const file = path.join(ROOT, f);
      const info = await prettier.getFileInfo(file);
      if (!info.inferredParser) continue;
      if (await prettier.check(fs.readFileSync(file, 'utf8'), { ...config, filepath: file })) formatted.push(f);
    }
    assert.deepEqual(formatted, [], '这些文件已经是 Prettier 格式，请从 .prettierignore 的存量清单删掉');
  },
);
