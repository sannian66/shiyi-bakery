#!/usr/bin/env node
// 循环依赖门禁（madge）：扫描云函数、小程序和工具脚本的 require/import，
// 只允许下面 BASELINE 里登记的存量循环；出现任何新循环即失败（退出 1）。
//
// 运行：npm run check:cycles（需先在根目录 npm ci，Node 18.18+）。
//
// 存量循环来自审计 code.md RC4（2026-11-25 基线 5 个），都由 orders/finance/changes/fulfillment/admin
// 之间的函数内 require 造成。消除某个循环后，把它从 BASELINE 删掉（脚本会提示哪几条已不存在）；
// 加 --strict 时，基线里已经不存在的循环也算失败，用来确认白名单已收紧。
// 不要为了让 CI 通过而往 BASELINE 里加新循环：改为把共享逻辑下沉到无依赖的模块（如 common.js）。
'use strict';
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SCAN = ['cloudfunctions', 'miniprogram', 'tools'];
const EXCLUDE = /node_modules|miniprogram_npm|fonts-src|label-printer/;

const BASELINE = [
  ['cloudfunctions/api/lib/admin.js', 'cloudfunctions/api/lib/finance.js'],
  ['cloudfunctions/api/lib/finance.js', 'cloudfunctions/api/lib/changes.js'],
  ['cloudfunctions/api/lib/finance.js', 'cloudfunctions/api/lib/changes.js', 'cloudfunctions/api/lib/orders.js'],
  [
    'cloudfunctions/api/lib/admin.js',
    'cloudfunctions/api/lib/finance.js',
    'cloudfunctions/api/lib/changes.js',
    'cloudfunctions/api/lib/orders.js',
    'cloudfunctions/api/lib/fulfillment.js',
  ],
  ['cloudfunctions/api/lib/orders.js', 'cloudfunctions/api/lib/fulfillment.js'],
];

/** 环的规范形式：从字典序最小的文件开始转一圈，方便与基线比较（与 madge 报告的起点无关）。 */
function canonical(cycle) {
  const norm = cycle.map((f) => f.split(path.sep).join('/'));
  let start = 0;
  norm.forEach((f, i) => {
    if (f < norm[start]) start = i;
  });
  return norm.slice(start).concat(norm.slice(0, start)).join(' > ');
}

async function main() {
  let madge;
  try {
    madge = require('madge');
  } catch (e) {
    console.error('✗ 没有安装 madge：请先在仓库根目录运行 npm ci');
    process.exit(2);
  }
  const strict = process.argv.includes('--strict');
  const result = await madge(
    SCAN.map((d) => path.join(ROOT, d)),
    {
      baseDir: ROOT,
      fileExtensions: ['js', 'cjs', 'mjs'],
      excludeRegExp: [EXCLUDE],
    },
  );
  const found = result.circular().map(canonical);
  const allowed = new Set(BASELINE.map(canonical));
  const added = found.filter((c) => !allowed.has(c));
  const gone = [...allowed].filter((c) => !found.includes(c));

  console.log(`循环依赖：发现 ${found.length} 个，基线 ${allowed.size} 个`);
  for (const c of found) console.log(`  ${allowed.has(c) ? '·（存量）' : '✗（新增）'} ${c}`);
  if (gone.length) {
    console.log('\n以下基线循环已不存在，请从 tools/check-cycles.cjs 的 BASELINE 删除：');
    for (const c of gone) console.log('  ✓ ' + c);
  }
  if (added.length) {
    console.error(
      `\n✗ 新增 ${added.length} 个循环依赖。请把共享逻辑下沉到不反向依赖的模块（如 common.js），不要用函数内 require 绕开。`,
    );
    process.exit(1);
  }
  if (strict && gone.length) {
    console.error('\n✗ --strict：基线里有已消除的循环，请收紧 BASELINE。');
    process.exit(1);
  }
  console.log('\n✓ 没有新增循环依赖');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
