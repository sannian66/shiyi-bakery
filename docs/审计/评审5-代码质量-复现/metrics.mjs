// 评审5 代码度量：圈复杂度、函数长度、嵌套深度、参数个数、文件行数。只读，不改代码。
// 运行：node docs/审计/评审5-代码质量-复现/metrics.mjs [--json out.json]
import { ESLint } from 'eslint';
import fs from 'fs';
import path from 'path';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const eslint = new ESLint({
  cwd: ROOT,
  overrideConfig: {
    rules: {
      complexity: ['warn', 0],
      'max-lines-per-function': ['warn', { max: 0, skipBlankLines: true, skipComments: true }],
      'max-depth': ['warn', 0],
      'max-params': ['warn', 0],
      'max-statements': ['warn', 0],
    },
  },
});
const results = await eslint.lintFiles(['cloudfunctions/**/*.js', 'miniprogram/**/*.js']);
const fns = [];
const files = [];
for (const r of results) {
  const rel = path.relative(ROOT, r.filePath);
  if (/node_modules|miniprogram_npm|hand-font\.js/.test(rel)) continue;
  const lines = fs.readFileSync(r.filePath, 'utf8').split('\n').length;
  files.push({ file: rel, lines });
  const byLine = new Map();
  for (const m of r.messages) {
    const key = m.line + ':' + m.column;
    const f = byLine.get(key) || { file: rel, line: m.line };
    let x;
    if (m.ruleId === 'complexity' && (x = m.message.match(/'?(.*?)'? has a complexity of (\d+)/))) {
      f.name = x[1];
      f.cc = +x[2];
    }
    if (m.ruleId === 'max-lines-per-function' && (x = m.message.match(/too many lines \((\d+)\)/))) f.len = +x[1];
    if (m.ruleId === 'max-params' && (x = m.message.match(/too many parameters \((\d+)\)/))) f.params = +x[1];
    if (m.ruleId === 'max-statements' && (x = m.message.match(/too many statements \((\d+)\)/))) f.stmts = +x[1];
    byLine.set(key, f);
  }
  for (const f of byLine.values()) if (f.cc || f.len) fns.push(f);
  const depths = r.messages
    .filter((m) => m.ruleId === 'max-depth')
    .map((m) => +(m.message.match(/\((\d+)\)/) || [])[1] || 0);
  files[files.length - 1].maxDepth = depths.length ? Math.max(...depths) : 0;
}
const cloud = (f) => f.file.startsWith('cloudfunctions/');
const pct = (arr, p) => arr.sort((a, b) => a - b)[Math.floor((arr.length - 1) * p)];
for (const scope of ['cloudfunctions', 'miniprogram']) {
  const F = fns.filter((f) => f.file.startsWith(scope + '/'));
  const ccs = F.map((f) => f.cc || 1);
  const lens = F.map((f) => f.len || 0);
  console.log(
    `\n## ${scope}: 函数 ${F.length} 个；圈复杂度 中位 ${pct([...ccs], 0.5)} / P90 ${pct([...ccs], 0.9)} / 最高 ${Math.max(...ccs)}；` +
      `CC>15 ${ccs.filter((c) => c > 15).length} 个，CC>20 ${ccs.filter((c) => c > 20).length} 个；函数行数 P90 ${pct([...lens], 0.9)} / 最长 ${Math.max(...lens)}；>80行 ${lens.filter((l) => l > 80).length} 个，>120行 ${lens.filter((l) => l > 120).length} 个`,
  );
  console.log('Top 12 圈复杂度：');
  for (const f of [...F].sort((a, b) => (b.cc || 0) - (a.cc || 0)).slice(0, 12))
    console.log(`  ${f.cc}\t${f.len || '?'}行\t${f.file}:${f.line}\t${f.name || ''}`);
  console.log('Top 10 函数长度：');
  for (const f of [...F].sort((a, b) => (b.len || 0) - (a.len || 0)).slice(0, 10))
    console.log(`  ${f.len}行\tCC${f.cc || '?'}\t${f.file}:${f.line}\t${f.name || ''}`);
  const big = files.filter((f) => f.file.startsWith(scope + '/') && f.lines > 300).sort((a, b) => b.lines - a.lines);
  console.log(`>300 行文件 ${big.length} 个：` + big.map((f) => `${f.file}(${f.lines})`).join('，'));
  const deep = files
    .filter((f) => f.file.startsWith(scope + '/'))
    .sort((a, b) => b.maxDepth - a.maxDepth)
    .slice(0, 5);
  console.log('最深嵌套：' + deep.map((f) => `${f.file}(${f.maxDepth})`).join('，'));
}
const pmax = fns
  .filter((f) => f.params >= 5)
  .sort((a, b) => b.params - a.params)
  .slice(0, 8);
console.log('\n参数≥5 的函数：' + pmax.map((f) => `${f.file}:${f.line} ${f.name}(${f.params})`).join('；'));
const out = process.argv.indexOf('--json');
if (out > 0) fs.writeFileSync(process.argv[out + 1], JSON.stringify({ fns, files }, null, 1));
