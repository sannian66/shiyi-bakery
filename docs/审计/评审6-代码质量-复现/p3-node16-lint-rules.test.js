// P3-1 复现：engines 写 >=16.13、CLAUDE.md 说 npm test 在 Node 16 自动走兼容层；但在 Node 16.13 上按文档先 npm ci 再 npm test，
// lint-rules.test.js 只按“ESLint 能不能 require”决定跳过，ESLint 9 在 Node 16 上构造配置即抛 structuredClone is not defined，
// 2 条用例失败，deploy.sh 第3步“业务测试未通过”拒绝部署（不 npm ci 又会因缺 ESLint/madge 拒绝，只能 --force）。
// 评审员在真实 Node v16.13.0 上已复现（files 70 tests 707 pass 705 fail 2）；这里用去掉 structuredClone 的预加载模拟 16.13。
// 用例通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('child_process');
const path = require('path');
const { ROOT } = require('./env');

test(
  'P3-1 Node16 环境（无 structuredClone）装了开发依赖时 lint-rules 用例失败而不是跳过',
  { skip: !require('fs').existsSync(path.join(ROOT, 'node_modules/eslint')) && '未 npm ci' },
  () => {
    const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'tools/test/lint-rules.test.js')], {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_TEST_CONTEXT: '',
        NODE_OPTIONS: '--require ' + path.join(__dirname, 'no-structured-clone.cjs'),
      },
    });
    const out = r.stdout + r.stderr;
    assert.notEqual(r.status, 0, out.slice(-500));
    assert.match(out, /structuredClone is not defined/);
    assert.match(out, /# skipped 0/);
  },
);

test('P3-1 ESLint 声明的 engines 不含 16.13，而根 package.json engines 仍写 >=16.13', () => {
  const eslintPkg = require(path.join(ROOT, 'node_modules/eslint/package.json'));
  const rootPkg = require(path.join(ROOT, 'package.json'));
  assert.equal(rootPkg.engines.node, '>=16.13');
  assert.match(eslintPkg.engines.node, /\^18\.18/);
});
