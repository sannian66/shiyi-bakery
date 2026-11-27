// 工程化门禁的回归测试：测试入口、CI 与文档约定（审计 code.md RC3、RC12、RC18）。只读文件，不连任何外部服务。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '../..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const RUNNER = path.join(__dirname, 'run-tests.cjs');
const DOCS = ['CLAUDE.md', 'README.md', 'docs/上线指南.md'];

test('run-tests：按完整文件名精确匹配，fulfillment 不会连带 orders-fulfillment', () => {
  const out = path.join(os.tmpdir(), `shiyi-count-${process.pid}-${Date.now()}.json`);
  const env = { ...process.env, SHIYI_TEST_SHIM: '1', SHIYI_TEST_COUNT_FILE: out };
  delete env.SHIYI_TEST_SHIM_CHILD;
  const r = cp.spawnSync(process.execPath, [RUNNER, 'fulfillment'], { encoding: 'utf8', env });
  try {
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const count = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(count.files, 1);
    assert.ok(count.tests > 0);
    assert.equal(count.fail, 0);
  } finally {
    fs.rmSync(out, { force: true });
  }
});

test('run-tests：不完整的文件名直接报错，不做子串匹配', () => {
  const env = { ...process.env, SHIYI_TEST_SHIM: '1' };
  delete env.SHIYI_TEST_SHIM_CHILD;
  delete env.SHIYI_TEST_COUNT_FILE;
  const r = cp.spawnSync(process.execPath, [RUNNER, 'fulfil'], { encoding: 'utf8', env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /需写完整文件名/);
});

test('CI：核对 Node16 与 Node22 用例数，lint 走基线，检查循环依赖', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.ok(ci.includes('compare-counts.cjs'), 'CI 缺少用例数核对');
  assert.ok(/node-version: '16\.13'/.test(ci) && ci.includes('SHIYI_TEST_COUNT_FILE'));
  assert.ok(ci.includes('npm run check:cycles'), 'CI 缺少循环依赖检查');
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts.lint, 'node tools/check-lint.cjs');
  assert.equal(pkg.scripts['check:cycles'], 'node tools/check-cycles.cjs');
  assert.ok(pkg.scripts.verify.includes('check:cycles'));
  const base = JSON.parse(read('tools/lint-baseline.json'));
  const sum = Object.values(base.rules).reduce((a, b) => a + b, 0);
  assert.equal(sum, base.total, 'lint 基线的总数与各规则之和一致');
});

test('文档：测试命令写法统一，不写死测试数量', () => {
  for (const f of DOCS) {
    const doc = read(f);
    // 只写目录的写法在 Node 22 上报 Cannot find module
    assert.ok(!/node --test tools\/test\/?(?=[\s`'"，。）)]|$)/m.test(doc), `${f} 里有只写目录的 node --test 命令`);
  }
  // 评审2 P3-10：说明性文档都不写死测试/检查数量（历史快照只放 docs/部署记录.md）。
  for (const f of ['CLAUDE.md', 'README.md', 'docs/上线指南.md', 'docs/功能规划.md', 'docs/公司账号上线计划.md']) {
    const doc = read(f);
    assert.ok(!/\d+\s*\/\s*\d+\s*(项)?\s*通过/.test(doc), `${f} 写死了测试数量，应写“以 npm test 输出为准”`);
    assert.ok(!/(测试|检查|前端)[^。\n，；]{0,8}\d+\s*\/\s*\d+/.test(doc), `${f} 写死了 x/y 形式的测试数量`);
    assert.ok(!/\d+\s*项(检查|用例)?\s*通过/.test(doc), `${f} 写死了“N 项通过”`);
  }
  for (const f of ['CLAUDE.md', 'README.md']) {
    const doc = read(f);
    assert.ok(!/Node(\.js)?\s*18\s*或更高/.test(doc), `${f} 的 Node 版本说法应写 18.18+（开发部署）与 Nodejs16.13（云函数运行时）`);
  }
});

test('CLAUDE.md 只保留规则：部署流水账在 docs/部署记录.md；quoteToken 如实写为 HMAC 报价指纹', () => {
  const doc = read('CLAUDE.md');
  assert.ok(!doc.includes('部署与验证状态'), '部署记录应放在 docs/部署记录.md');
  assert.ok(!doc.includes('success=true'), '部署结果应放在 docs/部署记录.md');
  assert.ok(doc.includes('docs/部署记录.md'));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/部署记录.md')));
  assert.ok(
    doc.includes('报价指纹') && doc.includes('HMAC-SHA256') && doc.includes('QUOTE_SECRET'),
    'quoteToken 用服务端密钥 HMAC（评审2 P3-2）',
  );
  assert.ok(!doc.includes('没有密钥'), '不再写“没有密钥”的旧说法');
  const ordersSrc = read('cloudfunctions/api/lib/orders.js');
  assert.ok(!/typeof common\.quoteSign/.test(ordersSrc), 'orders.js 不再保留 sha256 回退死分支');
  assert.ok(doc.includes('Nodejs16.13') && doc.includes('建议 Node 22'));
});

test('P3-11/P3-12：云函数依赖锁定版本并提交 lock；CI 第三方 action 固定 SHA，并有 npm audit', () => {
  for (const name of ['api', 'payNotify', 'fulfillmentWorker', 'logisticsNotify', 'printBridge']) {
    const pkg = JSON.parse(read(`cloudfunctions/${name}/package.json`));
    const lockFile = `cloudfunctions/${name}/package-lock.json`;
    assert.ok(fs.existsSync(path.join(ROOT, lockFile)), name + ' 缺少 package-lock.json');
    const lock = JSON.parse(read(lockFile));
    for (const [dep, range] of Object.entries(pkg.dependencies || {})) {
      assert.match(range, /^\d+\.\d+\.\d+$/, `${name} 的 ${dep} 写精确版本`);
      assert.equal(
        lock.packages[''].dependencies[dep],
        range,
        `${name} lock 与 package.json 一致（改依赖后在该目录运行 npm install --package-lock-only）`,
      );
      assert.equal(lock.packages['node_modules/' + dep].version, range);
    }
  }
  const ci = read('.github/workflows/ci.yml');
  const uses = [...ci.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length > 0);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, u + ' 应固定到提交 SHA');
  assert.match(ci, /npm audit --omit=dev --audit-level=high/);
});

test('P3-13：deploy.sh 默认拒绝非 main 或有未提交改动，--force 才放行；--force 不能配 --yes；部署前跑循环依赖与覆盖率', () => {
  const { spawnSync } = require('child_process');
  const os = require('os');
  const src = read('tools/deploy.sh');
  assert.match(src, /check-cycles\.cjs/);
  assert.match(src, /test:coverage/);
  assert.match(src, /--force/);
  assert.doesNotMatch(src, /跳过 lint"\s*\nfi/, '没装 ESLint 不再静默跳过');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiyi-deploy-'));
  fs.mkdirSync(path.join(dir, 'tools'));
  fs.copyFileSync(path.join(ROOT, 'tools/deploy.sh'), path.join(dir, 'tools/deploy.sh'));
  const git = (...a) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'feature');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const run = (...args) =>
    spawnSync('sh', ['tools/deploy.sh', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, WX_CLI: '/bin/true', ENV_ID: 'x', SHIYI_DEPLOY_ALLOW_DIRTY: '' },
    });
  let r = run('api');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /不在 main 分支.*已拒绝部署/);
  git('checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'dirty.txt'), 'x');
  r = run('api');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /未提交的改动.*已拒绝部署/);
  r = run('--force', '--yes', 'api');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--force 时不能再用 --yes/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P2-7：覆盖率门槛不低于 行97/分支86/函数96，CLAUDE.md 与 package.json 一致', () => {
  const script = JSON.parse(read('package.json')).scripts['test:coverage'];
  const v = (k) => Number(new RegExp('--test-coverage-' + k + '=(\\d+)').exec(script)[1]);
  assert.ok(v('lines') >= 97 && v('branches') >= 86 && v('functions') >= 96);
  assert.ok(read('CLAUDE.md').includes(`行${v('lines')}/分支${v('branches')}/函数${v('functions')}`));
});
