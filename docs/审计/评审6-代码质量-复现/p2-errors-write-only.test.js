// P2-1 复现：errors 集合只写不读。意外 500（scope=api）与“小程序端伪造身份文档”（scope=client-write）
// 只落在 errors，店主后台首页 dashboard、资金告警 fundsAlerts 都不提示；服务端没有任何代码读 errors。
// 用例通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { mock, put, as, errorsOf, ROOT } = require('./env');
const api = require(path.join(ROOT, 'cloudfunctions/api'));

test('P2-1 意外500与越权写入告警只进 errors，店主首页与资金告警看不到', async () => {
  mock.__reset();
  const quiet = console.error;
  console.error = () => {};
  try {
    await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
    // 1) 有人从小程序端直写了一份“店员”身份（集合权限没关时可能发生）
    await put('users', 'attacker', { _openid: 'attacker', role: 'admin', owner: true, createdAt: 0 });
    as('attacker');
    assert.equal((await api.main({ action: 'adminOrders', tab: 'dinein' }, {})).code, 403);
    // 2) 顾客入口意外异常（这里注入读库失败），顾客看到“服务开小差”
    as('cust');
    mock.__state.getHook = (coll) => (coll === 'settings' ? new Error('boom') : null);
    const r = await api.main({ action: 'settings' }, {});
    mock.__state.getHook = null;
    assert.equal(r.code, 500);
    assert.ok(errorsOf('client-write').length >= 1, '越权写入已写 errors');
    assert.ok(errorsOf('api').length >= 1, '意外500已写 errors');

    as('boss');
    const dash = await api.main({ action: 'dashboard' }, {});
    assert.equal(dash.ok, true, JSON.stringify(dash));
    const alerts = await api.main({ action: 'fundsAlerts' }, {});
    assert.equal(alerts.ok, true, JSON.stringify(alerts));
    const seen = JSON.stringify([dash.data, alerts.data]);
    for (const needle of ['client-write', 'attacker', 'users/attacker', 'boom', '"api"']) {
      assert.ok(!seen.includes(needle), '店主侧出现了 ' + needle + '（问题已修复）');
    }
  } finally {
    console.error = quiet;
    mock.__state.getHook = null;
  }
});

test('P2-1 服务端没有任何代码读取 errors 集合（只在 common.logError 里 add）', () => {
  const walk = (d) =>
    fs
      .readdirSync(d, { withFileTypes: true })
      .flatMap((e) =>
        e.name === 'node_modules'
          ? []
          : e.isDirectory()
            ? walk(path.join(d, e.name))
            : e.name.endsWith('.js')
              ? [path.join(d, e.name)]
              : [],
      );
  const ops = [];
  for (const f of walk(path.join(ROOT, 'cloudfunctions'))) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/(?:C|collection)\(\s*['"]errors['"]\s*\)\s*\.(\w+)/g))
      ops.push(path.relative(ROOT, f) + ':' + m[1]);
  }
  assert.ok(ops.length > 0);
  assert.deepEqual(
    ops.filter((o) => !o.endsWith(':add')),
    [],
    '出现了 add 以外的 errors 访问（可能已有读取/清理）',
  );
});
