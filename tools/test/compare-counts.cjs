#!/usr/bin/env node
// 核对多次测试运行的用例数一致：CI 先用 Node 22（node --test）和 Node 16.13（兼容层）各跑一次
// run-tests.cjs，并用 SHIYI_TEST_COUNT_FILE 写出汇总 JSON，再运行本脚本比较。
// 用法：node tools/test/compare-counts.cjs node22.json node16.json
// 任一运行缺少计数、有失败，或文件数/用例数/跳过数不一致即退出 1。
'use strict';
const fs = require('fs');

const paths = process.argv.slice(2);
if (paths.length < 2) {
  console.error('用法：node tools/test/compare-counts.cjs <计数1.json> <计数2.json> [...]');
  process.exit(2);
}
const runs = paths.map((p) => ({ path: p, ...JSON.parse(fs.readFileSync(p, 'utf8')) }));
const problems = [];
for (const r of runs) {
  console.log(
    `${r.node}：files ${r.files} tests ${r.tests} pass ${r.pass} fail ${r.fail} skipped ${r.skipped}（${r.path}）`,
  );
  if (!Number.isInteger(r.tests) || r.tests <= 0) problems.push(`${r.node} 没有解析到用例总数`);
  if (r.fail) problems.push(`${r.node} 有 ${r.fail} 个失败`);
}
const [first] = runs;
for (const r of runs.slice(1)) {
  for (const key of ['files', 'tests', 'skipped']) {
    if (r[key] !== first[key]) problems.push(`${key} 不一致：${first.node} 为 ${first[key]}，${r.node} 为 ${r[key]}`);
  }
}
if (problems.length) {
  console.error('✗ 用例数核对失败：\n  ' + problems.join('\n  '));
  console.error('  常见原因：兼容层过滤或加载了多余/遗漏的文件，或某个文件在 Node 16 进程里提前退出。');
  process.exit(1);
}
console.log(`✓ ${runs.length} 次运行用例数一致：${first.tests}`);
