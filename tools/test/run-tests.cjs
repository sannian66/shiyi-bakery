#!/usr/bin/env node
// 统一的业务测试入口：npm test 调用。
// - Node 18+：交给内置 `node --test`，逐个列出 tools/test/*.test.js（不依赖 shell 通配符，Windows 也能用）。
// - Node 16.13（云函数线上运行时）没有 node:test：用下面的最小兼容层执行同一批测试，每个文件一个子进程，
//   支持 test / test.beforeEach / test.afterEach / describe / skip，足够覆盖本仓库的写法。
// 参数：可传若干测试文件名（如 fulfillment.test.js 或 fulfillment），按**完整文件名**精确匹配，
//   不做子串匹配（否则 fulfillment 会连带 orders-fulfillment.test.js）。
// 环境变量 SHIYI_TEST_COUNT_FILE=<路径>：结束时把 { node, files, tests, pass, fail, skipped } 写成 JSON，
//   供 CI 核对 Node16 兼容层与 node --test 的用例总数一致（tools/test/compare-counts.cjs）。
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const dir = __dirname;
const all = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.test.js'))
  .sort();

/** 把命令行参数解析成测试文件名：只接受完整文件名（可带路径）或去掉 .test.js 的完整名字。 */
function selectFiles(args, available) {
  if (!args.length) return available.slice();
  const picked = [];
  const unknown = [];
  for (const arg of args) {
    const base = path.basename(arg);
    const name = base.endsWith('.test.js') ? base : base + '.test.js';
    if (available.includes(name)) {
      if (!picked.includes(name)) picked.push(name);
    } else unknown.push(arg);
  }
  if (unknown.length) {
    console.error('没有这些测试文件（需写完整文件名）：' + unknown.join('、'));
    process.exit(1);
  }
  return picked;
}

function writeCount(summary) {
  const out = process.env.SHIYI_TEST_COUNT_FILE;
  if (!out || process.env.SHIYI_TEST_SHIM_CHILD) return;
  fs.writeFileSync(out, JSON.stringify({ node: process.version, ...summary }, null, 2) + '\n');
}

const names = selectFiles(process.argv.slice(2), all);
const files = names.map((f) => path.join(dir, f));
if (!files.length) {
  console.error('没有找到测试文件：tools/test/*.test.js');
  process.exit(1);
}

const major = Number(process.versions.node.split('.')[0]);
const forceShim = process.env.SHIYI_TEST_SHIM === '1';
if (major >= 18 && !forceShim) {
  if (!process.env.SHIYI_TEST_COUNT_FILE) {
    const result = cp.spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
    process.exit(result.status === null ? 1 : result.status);
  }
  // 需要计数：固定 TAP 输出（各版本格式一致），转发给终端的同时解析汇总行。
  const result = cp.spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  const num = (key) => {
    const m = new RegExp('^# ' + key + ' (\\d+)$', 'm').exec(result.stdout || '');
    return m ? Number(m[1]) : null;
  };
  writeCount({
    files: files.length,
    tests: num('tests'),
    pass: num('pass'),
    fail: num('fail'),
    skipped: num('skipped'),
  });
  process.exit(result.status === null ? 1 : result.status);
}

// ---- Node 16 兼容层 ----
// 与 node --test 一样每个测试文件单独一个进程：各文件会替换 shop.config、mock 状态或包装模块函数，
// 放在同一进程里会互相污染（例如别的文件给 createOrder 自动补 quoteToken）。
if (!process.env.SHIYI_TEST_SHIM_CHILD && files.length > 1) {
  let total = 0,
    pass = 0,
    fail = 0,
    skipped = 0;
  const started = Date.now();
  for (const file of files) {
    // 传完整文件名，子进程只加载这一个文件。
    const r = cp.spawnSync(process.execPath, [__filename, path.basename(file)], {
      encoding: 'utf8',
      env: { ...process.env, SHIYI_TEST_SHIM_CHILD: '1' },
    });
    process.stdout.write(r.stdout || '');
    process.stderr.write(r.stderr || '');
    const m = /tests (\d+) pass (\d+) fail (\d+) skipped (\d+)/.exec(r.stdout || '');
    if (!m || (r.status !== 0 && !Number(m[3]))) {
      fail++;
      console.log(`not ok - ${path.relative(process.cwd(), file)} 进程异常退出（${r.status}）`);
      if (!m) continue;
    }
    total += Number(m[1]);
    pass += Number(m[2]);
    fail += Number(m[3]);
    skipped += Number(m[4]);
  }
  writeCount({ files: files.length, tests: total, pass, fail, skipped });
  console.log(
    `# node ${process.version}（兼容层，逐文件隔离）files ${files.length} tests ${total} pass ${pass} fail ${fail} skipped ${skipped} duration_ms ${Date.now() - started}`,
  );
  process.exit(fail ? 1 : 0);
}
const Module = require('module');
const tests = [];
let beforeEach = [];
let afterEach = [];
let currentFile = '';
const register = (name, opts, fn) => {
  if (typeof opts === 'function') {
    fn = opts;
    opts = {};
  }
  tests.push({
    name,
    fn,
    skip: Boolean(opts && (opts.skip || opts.todo)),
    before: beforeEach.slice(),
    after: afterEach.slice(),
    file: currentFile,
  });
};
const shim = register;
shim.test = register;
shim.it = register;
shim.skip = (name) => tests.push({ name, skip: true, file: currentFile });
shim.todo = shim.skip;
shim.beforeEach = (f) => {
  beforeEach.push(f);
};
shim.afterEach = (f) => {
  afterEach.push(f);
};
shim.describe = (name, fn) => fn();
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'node:test') return shim;
  if (typeof request === 'string' && request.startsWith('node:')) request = request.slice(5);
  return originalLoad.call(this, request, ...rest);
};

(async () => {
  for (const file of files) {
    currentFile = path.relative(process.cwd(), file);
    beforeEach = [];
    afterEach = [];
    require(file);
  }
  let pass = 0,
    fail = 0,
    skipped = 0;
  const started = Date.now();
  for (const t of tests) {
    if (t.skip) {
      skipped++;
      console.log(`# SKIP ${t.file} ${t.name}`);
      continue;
    }
    try {
      for (const hook of t.before) await hook();
      try {
        await t.fn({ test: shim, skip() {}, todo() {} });
      } finally {
        for (const hook of t.after) await hook();
      }
      pass++;
      console.log(`ok - ${t.name}`);
    } catch (error) {
      fail++;
      console.log(`not ok - ${t.file} ${t.name}`);
      console.log(
        String((error && error.stack) || error)
          .split('\n')
          .map((line) => '    ' + line)
          .join('\n'),
      );
    }
  }
  writeCount({ files: files.length, tests: tests.length, pass, fail, skipped });
  console.log(
    `# node ${process.version}（兼容层）tests ${tests.length} pass ${pass} fail ${fail} skipped ${skipped} duration_ms ${Date.now() - started}`,
  );
  process.exit(fail ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
