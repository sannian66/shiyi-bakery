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
      for (let i = 0; i < 3; i++) await C('errors').add({ data: { scope: 'maintenance', msg: 'm' + i, at: t - i * 1000 } });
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
