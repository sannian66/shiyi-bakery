// 列出 cloudfunctions/api/lib 各模块 module.exports 里、在本文件之外（生产代码与测试）都找不到 `.名字` / `{ 名字 }` 引用的导出。
// 纯文本启发式（名字作为单词出现在别的文件里就算有引用），结果偏保守：列出的基本可以确定无人使用。
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '../../..');
const walk = (d) =>
  fs
    .readdirSync(d, { withFileTypes: true })
    .flatMap((e) =>
      e.name === 'node_modules'
        ? []
        : e.isDirectory()
          ? walk(path.join(d, e.name))
          : /\.c?js$/.test(e.name)
            ? [path.join(d, e.name)]
            : [],
    );
const all = [...walk(path.join(ROOT, 'cloudfunctions')), ...walk(path.join(ROOT, 'tools/test'))];
const text = new Map(all.map((f) => [f, fs.readFileSync(f, 'utf8')]));
const lib = all.filter((f) => f.includes(path.join('cloudfunctions', 'api', 'lib')));
let total = 0;
for (const f of lib) {
  const s = text.get(f);
  const i = s.lastIndexOf('module.exports');
  if (i < 0) continue;
  const body = s.slice(i, s.indexOf('}', i) + 1);
  const names = [...body.matchAll(/(?:^|[{,\s])(\w+)(?=\s*[,:}\n])/g)]
    .map((m) => m[1])
    .filter((n) => n !== 'module' && n !== 'exports');
  const dead = [...new Set(names)].filter(
    (n) => ![...text].some(([g, t]) => g !== f && new RegExp('\\b' + n + '\\b').test(t)),
  );
  if (dead.length) {
    total += dead.length;
    console.log(path.relative(ROOT, f) + '：' + dead.join('，'));
  }
}
console.log('合计 ' + total + ' 个导出在本文件之外没有任何引用');
