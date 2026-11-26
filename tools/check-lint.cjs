#!/usr/bin/env node
// ESLint 门禁：npm run lint 调用。
// - 任何 error 直接失败。
// - warning 按规则计数，与 tools/lint-baseline.json 比较：总数或任一规则的数量比基线多即失败（只许减少）。
//   complexity / max-len 等是趋势指标，存量很多，先记基线、逐步压低。
// - 数量比基线少时提示运行 `node tools/check-lint.cjs --update` 收紧基线（顺手提交）。
// 参数：--update 按当前结果重写基线（只应在警告减少时使用）；--verbose 列出全部 warning 明细。
// 需要先在根目录 npm ci（Node 18.18+）。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BASELINE_FILE = path.join(__dirname, 'lint-baseline.json');

/** 按规则统计 warning 数。 */
function countWarnings(results) {
  const counts = {};
  let warnings = 0;
  for (const r of results) {
    for (const m of r.messages) {
      if (m.severity !== 1) continue;
      const rule = m.ruleId || '(未知)';
      counts[rule] = (counts[rule] || 0) + 1;
      warnings++;
    }
  }
  return { counts, warnings };
}
/** 逐条规则与基线比较并打印，返回变多/变少的规则。 */
function compareBaseline(counts, baseRules) {
  const rules = [...new Set([...Object.keys(baseRules), ...Object.keys(counts)])].sort();
  const worse = [];
  const better = [];
  for (const rule of rules) {
    const now = counts[rule] || 0;
    const was = baseRules[rule] || 0;
    const mark = now > was ? '✗' : now < was ? '↓' : '·';
    console.log(`  ${mark} ${rule}: ${now}${now !== was ? `（基线 ${was}）` : ''}`);
    if (now > was) worse.push(rule);
    if (now < was) better.push(rule);
  }
  return { worse, better };
}
/** 只保留 error 与指定规则的 warning（给 formatter 输出用）。 */
function onlyRules(results, rules) {
  return results
    .map((r) => {
      const messages = r.messages.filter((m) => m.severity === 2 || rules.includes(m.ruleId));
      const errorCount = messages.filter((m) => m.severity === 2).length;
      return {
        ...r,
        messages,
        errorCount,
        warningCount: messages.length - errorCount,
        fixableErrorCount: 0,
        fixableWarningCount: 0,
      };
    })
    .filter((r) => r.messages.length);
}

async function main() {
  let ESLint;
  try {
    ({ ESLint } = require('eslint'));
  } catch (e) {
    console.error('✗ 没有安装 ESLint：请先在仓库根目录运行 npm ci');
    process.exit(2);
  }
  const args = process.argv.slice(2);
  const update = args.includes('--update');
  const verbose = args.includes('--verbose');

  const eslint = new ESLint({ cwd: ROOT });
  const results = await eslint.lintFiles(['.']);
  const errorsOnly = ESLint.getErrorResults(results);
  const formatter = await eslint.loadFormatter('stylish');

  const { counts, warnings } = countWarnings(results);
  const errors = results.reduce((n, r) => n + r.errorCount, 0);

  if (verbose) process.stdout.write(await formatter.format(results));
  else if (errors) process.stdout.write(await formatter.format(errorsOnly));

  const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  if (update) {
    const doc = {
      说明: '由 node tools/check-lint.cjs --update 生成：各规则 warning 数上限，只许减少。',
      total: warnings,
      rules: sorted,
    };
    fs.writeFileSync(BASELINE_FILE, JSON.stringify(doc, null, 2) + '\n');
    console.log(`已写入 ${path.relative(ROOT, BASELINE_FILE)}：warning 共 ${warnings}`);
  }

  const base = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  const baseRules = base.rules || {};
  console.log(`ESLint：${errors} error，${warnings} warning（基线 ${base.total}）`);
  const { worse, better } = compareBaseline(counts, baseRules);
  let fail = false;
  if (errors) {
    console.error(`\n✗ 有 ${errors} 个 error，必须修复。`);
    fail = true;
  }
  if (warnings > base.total || worse.length) {
    if (!verbose) {
      console.log('\n以下为超出基线的规则的全部 warning（新增的那几条在其中）：');
      process.stdout.write(await formatter.format(onlyRules(results, worse)));
    }
    console.error(`\n✗ warning 比基线多（${worse.join('、') || '总数'}）。请修掉新增的 warning，不要提高基线。`);
    fail = true;
  }
  if (!fail && (better.length || warnings < base.total)) {
    console.log('\n↓ warning 比基线少：运行 node tools/check-lint.cjs --update 收紧基线并一起提交。');
  }
  if (fail) process.exit(1);
  console.log('\n✓ lint 通过（无 error，warning 未超过基线）');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
