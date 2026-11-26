// 统计 lib/finance.js 门面每个导出名在生产代码（云函数，排除 finance 自身）与测试中的引用次数，找出只被测试用或无人用的导出。
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '../../..');
const finSrc = fs.readFileSync(path.join(ROOT, 'cloudfunctions/api/lib/finance.js'), 'utf8');
const fin = Object.fromEntries(
  [...finSrc.slice(finSrc.indexOf('module.exports')).matchAll(/^\s+(\w+)[,:]/gm)].map((m) => [m[1], 1]),
);
function walk(d, out = []) {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    if (/node_modules/.test(p)) continue;
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (/\.(c?js)$/.test(f)) out.push(p);
  }
  return out;
}
const prod = walk(path.join(ROOT, 'cloudfunctions/api')).filter((p) => !/lib[\/]finance(\.js|[\/])/.test(p));
const tests = walk(path.join(ROOT, 'tools/test'));
const src = (fs_) => fs_.map((p) => fs.readFileSync(p, 'utf8')).join('\n');
const P = src(prod),
  T = src(tests);
const rows = [];
for (const k of Object.keys(fin)) {
  const re = new RegExp(
    `(finance(?:\\(\\))?|fin)\\.${k}\\b|\\b${k}\\b[^\\n]*=\\s*require\\([^)]*finance'\\)|\\{[^}]*\\b${k}\\b[^}]*\\}\\s*=\\s*require\\([^)]*finance'\\)`,
    'g',
  );
  rows.push({ k, prod: (P.match(re) || []).length, test: (T.match(re) || []).length });
}
console.log(`finance 门面导出 ${rows.length} 个`);
const none = rows.filter((r) => !r.prod && !r.test),
  testOnly = rows.filter((r) => !r.prod && r.test);
console.log(`生产代码不用、只有测试用 ${testOnly.length} 个：` + testOnly.map((r) => `${r.k}(${r.test})`).join('，'));
console.log(`生产与测试都不用 ${none.length} 个：` + none.map((r) => r.k).join('，'));
