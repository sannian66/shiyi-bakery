// 找出 common.getDoc / txGet 之外直接调用 .doc(id).get() 的地方（CLAUDE.md：事务内 txGet、事务外 getDoc），
// 以及 try/catch 里把所有异常吞成默认值的读取。运行：node docs/审计/评审5-代码质量-复现/raw-reads.mjs
import { ESLint } from 'eslint';
import path from 'path';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const eslint = new ESLint({
  cwd: ROOT,
  overrideConfig: {
    rules: {
      'no-restricted-syntax': [
        'warn',
        {
          selector:
            "CallExpression[callee.property.name='get'][callee.object.type='CallExpression'][callee.object.callee.property.name='doc']",
          message: 'RAW_DOC_GET',
        },
        {
          selector:
            "CallExpression[callee.property.name='get'][callee.object.type='CallExpression'][callee.object.callee.property.name=/^(where|orderBy|limit|skip|field)$/]",
          message: 'QUERY_GET',
        },
        {
          selector: "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression[params.length=0]",
          message: 'CATCH_NO_PARAM',
        },
        {
          selector:
            "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression[params.length=1][body.type!='BlockStatement']",
          message: 'CATCH_EXPR',
        },
      ],
    },
  },
});
const res = await eslint.lintFiles(['cloudfunctions/**/*.js']);
const by = {};
for (const r of res) {
  const rel = path.relative(ROOT, r.filePath);
  if (/node_modules/.test(rel)) continue;
  for (const m of r.messages)
    if (m.ruleId === 'no-restricted-syntax' && /^[A-Z_]+$/.test(m.message))
      (by[m.message] ||= []).push(`${rel}:${m.line}`);
}
for (const [k, v] of Object.entries(by)) {
  console.log(`\n${k}: ${v.length}`);
  const files = {};
  v.forEach((x) => (files[x.split(':')[0]] = (files[x.split(':')[0]] || 0) + 1));
  console.log(
    Object.entries(files)
      .map(([f, n]) => `${f}(${n})`)
      .join('，'),
  );
  if (k !== 'QUERY_GET') console.log(v.join('\n'));
}
