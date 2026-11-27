// 评审6-代码质量回归（复现脚本见 docs/审计/评审6-代码质量-复现/，这里改成正向断言）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { mock } = require('./helpers');
const api = require('../../cloudfunctions/api');
const sysErr = require('../../cloudfunctions/api/lib/system-errors');
const { C } = require('../../cloudfunctions/api/lib/common');

const ROOT = path.join(__dirname, '../..');
const DAY = 864e5;
const store = () => mock.__store();
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (action, p = {}) => api.main({ action, ...p }, {});
const put = (c, id, data) => C(c).doc(id).set({ data });
const quiet = async (fn) => {
  const real = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = real;
  }
};

// ---------- P2-1 errors 只写不读 ----------

test('P2-1 意外500与越权写入告警出现在店主首页“系统异常”，client-write 置顶；店员看不到', () =>
  quiet(async () => {
    mock.__reset();
    await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
    await put('users', 'staff', { role: 'admin', createdAt: 2 });
    await put('users', 'attacker', { _openid: 'attacker', role: 'admin', owner: true, createdAt: 0 });
    as('attacker');
    assert.equal((await call('adminOrders', { tab: 'dinein' })).code, 403);
    as('cust');
    mock.__state.getHook = (coll) => (coll === 'settings' ? new Error('boom') : null);
    try {
      assert.equal((await call('settings')).code, 500);
    } finally {
      mock.__state.getHook = null;
    }

    as('boss');
    const dash = await call('dashboard');
    assert.equal(dash.ok, true, JSON.stringify(dash));
    const list = dash.data.systemErrors;
    assert.ok(Array.isArray(list) && list.length >= 2, JSON.stringify(list));
    assert.equal(list[0].scope, 'client-write', '越权写入置顶');
    assert.equal(list[0].top, true);
    assert.equal(list[0].refId, 'users/attacker');
    assert.match(list[0].text, /数据库权限没关/);
    const apiRow = list.find((x) => x.scope === 'api');
    assert.ok(apiRow, '意外500计入');
    assert.equal(apiRow.count, 1);
    assert.equal(apiRow.top, false);
    assert.match(apiRow.text, /接口意外出错：1 次.*boom/);

    as('staff');
    assert.deepEqual((await call('dashboard')).data.systemErrors, [], '店员不返回');
  }));

test('P2-1 只汇总近24小时；schema 也置顶；按次数累计，最近一条取最新消息', () =>
  quiet(async () => {
    mock.__reset();
    const t = Date.now();
    await C('errors').add({ data: { scope: 'api', msg: 'old', at: t - DAY - 60e3 } });
    await C('errors').add({ data: { scope: 'api', msg: 'a1', at: t - 3600e3 } });
    await C('errors').add({ data: { scope: 'api', msg: 'a2', at: t - 60e3 } });
    await C('errors').add({ data: { scope: 'notify', msg: 'n', at: t - 30e3 } });
    await C('errors').add({ data: { scope: 'schema', msg: 's', at: t - 7200e3 } });
    const list = await sysErr.systemErrorAlert();
    assert.deepEqual(
      list.map((x) => [x.scope, x.count, x.top]),
      [
        ['schema', 1, true],
        ['notify', 1, false],
        ['api', 2, false],
      ],
    );
    assert.equal(list[2].msg, 'a2');
  }));

test('P2-1 没有聚合的 SDK 走分页汇总，结果一致', () =>
  quiet(async () => {
    mock.__reset();
    mock.__state.noAggregate = true;
    try {
      const t = Date.now();
      for (let i = 0; i < 3; i++)
        await C('errors').add({ data: { scope: 'maintenance', msg: 'm' + i, at: t - i * 1000 } });
      await C('errors').add({ data: { scope: 'client-write', refId: 'admins/x', msg: 'cw', at: t - 5000 } });
      const list = await sysErr.systemErrorAlert();
      assert.deepEqual(
        list.map((x) => [x.scope, x.count]),
        [
          ['client-write', 1],
          ['maintenance', 3],
        ],
      );
      assert.equal(list[1].msg, 'm0');
    } finally {
      mock.__state.noAggregate = false;
    }
  }));

test('P2-1 超过10类时其余合并为一行；读失败返回提示而不是让首页失败', () =>
  quiet(async () => {
    mock.__reset();
    const t = Date.now();
    for (let i = 0; i < 12; i++) await C('errors').add({ data: { scope: 'x' + i, msg: 'm', at: t - i * 1000 } });
    const list = await sysErr.systemErrorAlert();
    assert.equal(list.length, 11);
    assert.match(list[10].text, /另有 2 类共 2 次/);

    const db = mock.database();
    const realCollection = db.collection;
    db.collection = (name) => {
      const c = realCollection.call(db, name);
      if (name !== 'errors') return c;
      return {
        ...c,
        aggregate: () => {
          throw new Error('db down');
        },
      };
    };
    try {
      const bad = await sysErr.systemErrorAlert();
      assert.equal(bad.length, 1);
      assert.equal(bad[0].scope, 'errors-read');
      assert.match(bad[0].text, /读取失败（db down）/);
    } finally {
      db.collection = realCollection;
    }
  }));

test('P2-1 维护任务每天清理一次 30 天前的 errors，当天再跑跳过', () =>
  quiet(async () => {
    mock.__reset();
    const t = Date.now();
    await C('errors').add({ data: { scope: 'api', msg: 'old', at: t - 31 * DAY } });
    await C('errors').add({ data: { scope: 'api', msg: 'keep', at: t - 29 * DAY } });
    as('');
    mock.__state.source = 'wx_trigger';
    try {
      const r = await api.main({ Type: 'Timer' });
      assert.equal(r.tasks.errors.ok, true, JSON.stringify(r.tasks));
      assert.deepEqual(
        Object.values(store().errors).map((e) => e.msg),
        ['keep'],
      );
      assert.equal(store().counters['errors-prune'].removed, 1);
      await C('errors').add({ data: { scope: 'api', msg: 'old2', at: t - 40 * DAY } });
      assert.deepEqual(await sysErr.pruneErrors(), { skipped: true }, '同一天只清一次');
    } finally {
      mock.__state.source = undefined;
    }
  }));

test('P2-1 服务端读取并清理 errors（不再只有 add）；errors 有 at 索引', () => {
  const src = fs.readFileSync(path.join(ROOT, 'cloudfunctions/api/lib/system-errors.js'), 'utf8');
  assert.match(src, /\.aggregate\(\)\s*\.match\(\{ at: _\.gte\(since\) \}\)/);
  assert.match(src, /C\('errors'\)\s*\.where\(\{ at: _\.lt\(cutoff\) \}\)\s*\.remove\(\)/);
  const { indexes } = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/indexes.json'), 'utf8'));
  const keys = indexes.filter((i) => i.collection === 'errors').map((i) => i.fields.map((f) => f.name).join('+'));
  assert.deepEqual(keys.sort(), ['at', 'scope+at']);
  const guide = fs.readFileSync(path.join(ROOT, 'docs/上线指南.md'), 'utf8');
  assert.ok(!/云函数日志中的实际执行情况/.test(guide), '指南不再指向未开启的云函数日志');
  assert.match(guide, /近24小时系统异常/);
});

// ---------- P3-1 Node 16.13～18.17 的开发环境 ----------

/** 在临时目录写一个预加载脚本，把 process.versions.node 伪装成 16.13.0 并去掉 structuredClone（与真实 Node 16 一致）。 */
function fakeNode16() {
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiyi-node16-'));
  const pre = path.join(dir, 'node16.cjs');
  fs.writeFileSync(
    pre,
    "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '16.13.0' } });\n" +
      'delete globalThis.structuredClone;\n',
  );
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'node'),
    '#!/bin/sh\nexec "' + process.execPath + '" --require "' + pre + '" "$@"\n',
    {
      mode: 0o755,
    },
  );
  return { dir, pre, bin };
}

const hasNodeTest = (() => {
  try {
    require('node:test');
    return Number(process.versions.node.split('.')[0]) >= 18;
  } catch (e) {
    return false;
  }
})();
test(
  'P3-1 Node 低于 18.18 时 lint-rules 用例跳过而不是失败（即使装了 ESLint）',
  { skip: !hasNodeTest && '真实 Node 16 没有内置 node:test，单独起子进程跑不了（由 CI 16.13 任务直接覆盖）' },
  () => {
    const cp = require('child_process');
    const { dir, pre } = fakeNode16();
    try {
      const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'tools/test/lint-rules.test.js')], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, NODE_TEST_CONTEXT: '', NODE_OPTIONS: '--require ' + pre },
      });
      const out = r.stdout + r.stderr;
      assert.equal(r.status, 0, out.slice(-800));
      assert.doesNotMatch(out, /structuredClone is not defined/);
      assert.match(out, /# fail 0/);
      assert.doesNotMatch(out, /# skipped 0/);
      assert.match(out, /低于 18\.18/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('P3-1 deploy.sh 在 Node 低于 18.18 时直接说明要升级 Node，不冒充“业务测试未通过”', () => {
  const cp = require('child_process');
  const { dir, bin } = fakeNode16();
  try {
    const r = cp.spawnSync('sh', [path.join(ROOT, 'tools/deploy.sh'), 'api'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, WX_CLI: '/bin/true', ENV_ID: 'x' },
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Node 16\.13\.0 低于 18\.18.*升级到 Node 22/);
    assert.doesNotMatch(r.stdout + r.stderr, /业务测试|没有安装 ESLint/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3-1 根 engines 写开发部署所需的 18.18+，文档写清云函数运行时仍是 16.13', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.engines.node, '>=18.18');
  const eslintFile = path.join(ROOT, 'node_modules/eslint/package.json');
  if (fs.existsSync(eslintFile))
    assert.match(
      JSON.parse(fs.readFileSync(eslintFile, 'utf8')).engines.node,
      /\^18\.18/,
      'ESLint 要求与根 engines 一致',
    );
  for (const f of ['README.md', 'CLAUDE.md']) {
    const doc = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.match(doc, /开发和部署需要 Node 18\.18\+/, f);
    assert.match(doc, /Nodejs16\.13/, f);
  }
});

// ---------- P3-2 HTTP 适配器与图片下载的总时长上限（本机真实慢速 TCP 服务） ----------

test('P3-2 平台/图片源慢速吐数据时，总时长到 8 秒即按超时拒绝（不再只是空闲超时）', async () => {
  const httpMod = require('http');
  const https = require('https');
  const client = require('../../cloudfunctions/api/lib/integrations/http');
  const media = require('../../cloudfunctions/api/lib/media');
  // 每 1 秒吐一个字节，共 15 秒：空闲超时永远不触发，只有总时长计时器能截断
  const timers = new Set();
  const server = httpMod.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    let i = 0;
    const tick = () => {
      if (res.destroyed || res.writableEnded) return;
      if (i++ < 15) {
        res.write(' ');
        const t = setTimeout(tick, 1000);
        timers.add(t);
      } else res.end('{}');
    };
    tick();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'https://127.0.0.1:' + server.address().port;
  const realRequest = https.request;
  const realGet = https.get;
  https.request = (url, opts, cb) => httpMod.request(String(url).replace(/^https:/, 'http:'), opts, cb);
  https.get = (url, opts, cb) => httpMod.get(String(url).replace(/^https:/, 'http:'), opts, cb);
  const timed = async (p) => {
    const t0 = Date.now();
    try {
      await p;
      return { ok: true, ms: Date.now() - t0 };
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, e };
    }
  };
  try {
    const [a, b] = await Promise.all([
      timed(client.postJSON(base + '/x', {})),
      timed(media.fetchRemote(base + '/img')),
    ]);
    assert.equal(a.ok, false, '配送平台请求应超时');
    assert.equal(a.e.uncertain, true);
    assert.match(a.e.message, /请求超时，请查单确认/);
    assert.ok(a.ms >= client.TIMEOUT_MS - 50 && a.ms < client.TIMEOUT_MS + 1500, 'http 耗时 ' + a.ms);
    assert.equal(b.ok, false, '图片下载应超时');
    assert.match(b.e.message, /图片读取超时/);
    assert.ok(b.ms >= media.FETCH_TIMEOUT_MS - 50 && b.ms < media.FETCH_TIMEOUT_MS + 1500, 'media 耗时 ' + b.ms);
  } finally {
    https.request = realRequest;
    https.get = realGet;
    for (const t of timers) clearTimeout(t);
    server.closeAllConnections && server.closeAllConnections();
    server.close();
  }
});

test('P3-2 正常的快速响应不受总时长计时器影响，结束后计时器已清掉', async () => {
  const httpMod = require('http');
  const https = require('https');
  const client = require('../../cloudfunctions/api/lib/integrations/http');
  const server = httpMod.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"a":1}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const realRequest = https.request;
  https.request = (url, opts, cb) => httpMod.request(String(url).replace(/^https:/, 'http:'), opts, cb);
  try {
    const t0 = Date.now();
    assert.deepEqual(await client.postJSON('https://127.0.0.1:' + server.address().port + '/x', {}), { a: 1 });
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    https.request = realRequest;
    server.close();
  }
});

// ---------- P3-3 死导出 ----------

test('P3-3 删除死导出 auth.INTERNAL_ACTIONS 与 orders.verifyAndMarkPaid；INTERNAL_SOURCE 与路由表一致', () => {
  const auth = require('../../cloudfunctions/api/lib/auth');
  const orders = require('../../cloudfunctions/api/lib/orders');
  assert.equal(auth.INTERNAL_ACTIONS, undefined);
  assert.equal(orders.verifyAndMarkPaid, undefined);
  assert.deepEqual(Object.keys(auth.INTERNAL_SOURCE).sort(), [...api.__routes.INTERNAL].sort());
});
