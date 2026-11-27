// 评审4-code P3-1：结构约束交给 ESLint 规则而不是读源码正则；这里用固定片段验证规则确实会报（换个变量名也绕不过）。
// ESLint 9 需要 Node 18.18+：没装 ESLint（Node 16 CI 任务不 npm ci），或 Node 低于 18.18（装了也跑不起来，
// 构造配置即抛 structuredClone is not defined）时跳过，免得 deploy.sh 把它报成“业务测试未通过”（评审6-code P3-1）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const [major, minor] = process.versions.node.split('.').map(Number);
const nodeOk = major > 18 || (major === 18 && minor >= 18);
let ESLint = null;
if (nodeOk) {
  try {
    ({ ESLint } = require(require.resolve('eslint', { paths: [ROOT] })));
  } catch (e) {
    ESLint = null; // 未安装 ESLint：跳过
  }
}
const skip = !nodeOk ? 'Node ' + process.versions.node + ' 低于 18.18，ESLint 不可用' : ESLint ? false : '未安装 ESLint';

async function rulesHit(code, file = 'cloudfunctions/api/lib/__probe__.js') {
  const eslint = new ESLint({ cwd: ROOT });
  const [r] = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
  return r.messages.map((m) => m.ruleId + ':' + m.message);
}

test('云函数里 catch 一律 return null 会被拦，异常变量叫什么都一样', { skip }, async () => {
  for (const v of ['_', 'e', 'err']) {
    const hits = await rulesHit(
      `async function f(x) { try { return await x(); } catch (${v}) { return null; } }\nmodule.exports = f;\n`,
    );
    assert.ok(
      hits.some((h) => h.includes('不要把所有异常都当成')),
      v + ' ' + JSON.stringify(hits),
    );
  }
  const ok = await rulesHit(
    'const { isNotFound } = require("./common");\n' +
      'async function f(x) { try { return await x(); } catch (e) { if (isNotFound(e)) return null; throw e; } }\n' +
      'module.exports = f;\n',
  );
  assert.ok(!ok.some((h) => h.includes('不要把所有异常都当成')), JSON.stringify(ok));
});

test('.get().catch(() => ({})) 与 .catch(() => {}) 吞错会被拦', { skip }, async () => {
  const a = await rulesHit('async function f(q) { return q.get().catch(() => ({})); }\nmodule.exports = f;\n');
  assert.ok(
    a.some((h) => h.includes('静默吞错')),
    JSON.stringify(a),
  );
  const b = await rulesHit('function f(p) { p.catch(() => {}); }\nmodule.exports = f;\n');
  assert.ok(
    b.some((h) => h.includes('吞掉错误')),
    JSON.stringify(b),
  );
});
