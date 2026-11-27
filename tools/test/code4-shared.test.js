// 评审4-code P3-2：内部密钥读取、定时诊断、转发失败落库由 tools/cloud-shared/ 唯一源文件复制到 5 个云函数（各自独立部署）。
// 取代原 sec4-copies 的“比较源码文本”：这里校验副本与源文件同源，并按行为测试各入口确实用的是这份实现。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { mock, fn, FUNCTIONS, captureConsoleError } = require('./helpers');
const sync = require('../sync-shared.cjs');

test('每个云函数的 shared/ 副本与 tools/cloud-shared 源文件逐字一致（不一致请运行 node tools/sync-shared.cjs）', () => {
  assert.deepEqual(
    sync.FUNCTIONS.slice().sort(),
    fs
      .readdirSync(FUNCTIONS)
      .filter((d) => fs.existsSync(path.join(FUNCTIONS, d, 'index.js')))
      .sort(),
  );
  assert.deepEqual(
    sync.stale().map((x) => path.relative(FUNCTIONS, x.target)),
    [],
  );
  for (const { target } of sync.expected()) assert.match(fs.readFileSync(target, 'utf8'), /^\/\/ 自动生成，请勿手改/);
});

test('sync-shared --check：副本被手改时退出码 1 并列出文件；不带参数运行即修复（在临时目录里跑，不动仓库）', () => {
  const cp = require('child_process');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiyi-shared-'));
  try {
    fs.mkdirSync(path.join(tmp, 'tools'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '../sync-shared.cjs'), path.join(tmp, 'tools/sync-shared.cjs'));
    fs.cpSync(path.join(__dirname, '../cloud-shared'), path.join(tmp, 'tools/cloud-shared'), { recursive: true });
    for (const name of sync.FUNCTIONS)
      fs.cpSync(path.join(FUNCTIONS, name, 'shared'), path.join(tmp, 'cloudfunctions', name, 'shared'), {
        recursive: true,
      });
    const run = (...args) =>
      cp.spawnSync(process.execPath, [path.join(tmp, 'tools/sync-shared.cjs'), ...args], { encoding: 'utf8' });
    assert.equal(run('--check').status, 0);
    fs.appendFileSync(path.join(tmp, 'cloudfunctions/printBridge/shared/runtime.js'), '\n// 手改\n');
    const bad = run('--check');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /printBridge[\\/]shared[\\/]runtime\.js/);
    assert.equal(run().status, 0);
    assert.equal(run('--check').status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('四个转发云函数加载的是同一份共用模块实现（同源副本，各自目录）', () => {
  const impls = sync.FUNCTIONS.map((name) => require(path.join(FUNCTIONS, name, 'shared', 'runtime.js')));
  for (const m of impls)
    assert.deepEqual(Object.keys(m).sort(), [
      'errorLogger',
      'internalKeyReader',
      'looksLikeTimer',
      'timerDiagnosticRecorder',
    ]);
  for (const m of impls) assert.equal(String(m.looksLikeTimer), String(impls[0].looksLikeTimer));
});

// 行为测试逐份跑（每个云函数的副本都真正执行一遍，覆盖率也按各自副本统计）。
for (const copy of sync.FUNCTIONS) {
  const rt = require(path.join(FUNCTIONS, copy, 'shared', 'runtime.js'));
  test(copy + '：timerDiagnosticRecorder 只记有限字段，带 OPENID 的非平台来源不写', async () => {
    const writes = [];
    const rec = rt.timerDiagnosticRecorder({
      label: copy,
      docId: 'd',
      write: async (id, data) => writes.push([id, data]),
    });
    await rec({ Type: 'Timer', Message: 'secret-v' }, { SOURCE: 'wx_trigger', OPENID: '' });
    await rec({ Type: 'Timer' }, { SOURCE: 'wx_client', OPENID: 'u' });
    await rec([], { SOURCE: 'wx_trigger' });
    await rec({ Type: 5 }, { SOURCE: 'wx_trigger' });
    assert.equal(writes.length, 3);
    assert.deepEqual(writes[0][1].eventKeys, ['Type', 'Message']);
    assert.equal(writes[1][1].eventKind, 'array');
    assert.equal(writes[2][1].eventType, 'number');
    assert.ok(!JSON.stringify(writes).includes('secret-v'));
    const logged = captureConsoleError();
    try {
      await rt.timerDiagnosticRecorder({
        label: copy,
        docId: 'd',
        write: async () => {
          throw new Error('secret-err');
        },
      })({}, { SOURCE: 'wx_trigger' });
      assert.deepEqual(logged.slice(), ['timer diagnostic ' + copy + ' write failed']);
    } finally {
      logged.restore();
    }
  });
  test(copy + '：looksLikeTimer：平台来源 wx_trigger 或 Type/type 含 timer（大小写不限）', () => {
    assert.equal(rt.looksLikeTimer({}, 'wx_trigger,scf'), true);
    assert.equal(rt.looksLikeTimer({ type: 'TIMER' }, ''), true);
    assert.equal(rt.looksLikeTimer({ Type: 'Timer' }, 'wx_client'), true);
    assert.equal(rt.looksLikeTimer({ Type: 1 }, ''), false);
    assert.equal(rt.looksLikeTimer(null, ''), false);
    assert.equal(rt.looksLikeTimer('Timer', ''), false);
  });

  test(copy + '：internalKeyReader：读环境变量；未配置时日志带云函数名、不含密钥', () => {
    const logged = captureConsoleError();
    try {
      process.env.INTERNAL_KEY = 'k-shared-1';
      assert.equal(rt.internalKeyReader('payNotify')(), 'k-shared-1');
      assert.equal(logged.length, 0);
      delete process.env.INTERNAL_KEY;
      assert.equal(rt.internalKeyReader('printBridge')(), '');
      assert.ok(logged.some((l) => l.includes('printBridge') && /INTERNAL_KEY 未配置/.test(l)));
    } finally {
      logged.restore();
      delete process.env.INTERNAL_KEY;
    }
  });

  test(copy + '：errorLogger：与 common.logError 同一行格式，敏感字段不落库；写入失败不抛出', async () => {
    mock.__reset();
    const logged = captureConsoleError();
    try {
      const log = rt.errorLogger(mock, 'payNotify');
      const row = await log('O-9', Object.assign(new Error('x'.repeat(400)), { errCode: -1 }), {
        action: 'payNotify:forward',
        internalKey: 'k',
        openid: 'o',
      });
      assert.equal(row.msg.length, 300);
      const saved = Object.values(mock.__store().errors)[0];
      assert.deepEqual(Object.keys(saved).sort(), ['_id', 'action', 'at', 'code', 'extra', 'msg', 'refId', 'scope']);
      assert.equal(saved.scope, 'payNotify');
      assert.equal(saved.code, '-1');
      assert.ok(!saved.extra.includes('internalKey') && !saved.extra.includes('openid'));
      const broken = {
        database: () => ({
          collection: () => ({
            add: async () => {
              throw new Error('db down');
            },
          }),
        }),
      };
      await rt.errorLogger(broken, 's')('', 'plain string');
      assert.ok(logged.some((l) => /logError write failed/.test(l)));
    } finally {
      logged.restore();
    }
  });
}

// ---------- P3-6：转发云函数调用 api 失败落库 ----------
const KEY = 'k-forward-0123456789';
for (const [name, event, expectedResp] of [
  // 评审5 P3-2：非 wx_paycallback 来源的旧形态须带内部密钥才转发
  ['payNotify', { outTradeNo: 'O-F1', internalKey: KEY }, { errcode: 1, errmsg: 'retry' }],
  ['logisticsNotify', { body: '{}' }, null],
  ['printBridge', { httpMethod: 'POST', body: JSON.stringify({ action: 'claim' }) }, null],
  ['fulfillmentWorker', { Type: 'Timer' }, 'throws'],
]) {
  test(name + '：调用 api 抛错时写 errors（scope=' + name + '）且不含 internalKey', async () => {
    mock.__reset();
    mock.__state.openid = '';
    mock.__state.source = 'wx_trigger';
    process.env.INTERNAL_KEY = KEY;
    mock.__state.functionHandler = async () => {
      throw new Error('api-down-' + name);
    };
    const logged = captureConsoleError();
    try {
      if (expectedResp === 'throws') await assert.rejects(fn(name).main(event), /api-down/);
      else if (expectedResp) assert.deepEqual(await fn(name).main(event), expectedResp);
      else assert.ok([500, 503].includes((await fn(name).main(event)).statusCode));
      const rows = Object.values(mock.__store().errors || {});
      assert.equal(rows.length, 1);
      assert.equal(rows[0].scope, name);
      assert.equal(rows[0].action, name + ':forward');
      assert.match(rows[0].msg, new RegExp('api-down-' + name));
      if (name === 'payNotify') assert.equal(rows[0].refId, 'O-F1');
      assert.ok(!JSON.stringify(rows).includes(KEY));
      assert.ok(!logged.some((l) => l.includes(KEY)));
    } finally {
      logged.restore();
      delete process.env.INTERNAL_KEY;
    }
  });
}
