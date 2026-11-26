// getAll/getAllCapped 用 skip 分页：查询链里必须有 orderBy（最好以 _id 收尾），否则真实云数据库分页可能重复/漏读。
// 内存 SDK 按插入顺序稳定返回，测不出这个问题。本脚本用 AST 列出每个调用点的 orderBy 情况。
import { ESLint, Linter } from 'eslint';
import fs from 'fs';
import path from 'path';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const files = fs
  .readdirSync(path.join(ROOT, 'cloudfunctions/api/lib'), { recursive: true })
  .filter((f) => f.endsWith('.js'))
  .map((f) => path.join('cloudfunctions/api/lib', f));
const linter = new Linter({ configType: 'flat' });
for (const f of files) {
  const code = fs.readFileSync(path.join(ROOT, f), 'utf8');
  const out = [];
  linter.verify(code, [
    {
      languageOptions: { ecmaVersion: 2021, sourceType: 'commonjs' },
      plugins: {
        x: {
          rules: {
            r: {
              create: (ctx) => ({
                CallExpression(n) {
                  if (n.callee.type !== 'Identifier' || !/^getAll(Capped)?$/.test(n.callee.name) || !n.arguments[0])
                    return;
                  const chain = [];
                  let c = n.arguments[0];
                  while (c && c.type === 'CallExpression' && c.callee.type === 'MemberExpression') {
                    chain.unshift(
                      c.callee.property.name +
                        (c.callee.property.name === 'orderBy' ? '(' + (c.arguments[0].value || '?') + ')' : ''),
                    );
                    c = c.callee.object;
                  }
                  out.push(`${f}:${n.loc.start.line}\t${chain.join('.')}`);
                },
              }),
            },
          },
        },
      },
      rules: { 'x/r': 'error' },
    },
  ]);
  out.forEach((l) => console.log((/orderBy\(_id\)/.test(l) ? 'OK  ' : /orderBy/.test(l) ? 'WEAK' : 'NONE') + '  ' + l));
}
