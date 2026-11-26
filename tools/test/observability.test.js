// 评审3 P2-9：维护任务失败、意外 500 写入 errors 集合；维护子任务连续失败在后台首页提醒“维护任务异常”。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const finance = require('../../cloudfunctions/api/lib/finance');
const catalog = require('../../cloudfunctions/api/lib/catalog');
const { C } = require('../../cloudfunctions/api/lib/common');

const store = () => mock.__store();
const errorsOf = (scope) => Object.values(store().errors || {}).filter((e) => e.scope === scope);
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (action, p = {}) => api.main({ action, ...p }, {});
const timer = () => {
  as('');
  mock.__state.source = 'wx_trigger';
  return api.main({ Type: 'Timer' });
};
const originalError = console.error;
test.beforeEach(async () => {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  console.error = () => {};
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  await C('users')
    .doc('staff')
    .set({ data: { role: 'admin', createdAt: 2 } });
});
test.afterEach(() => {
  console.error = originalError;
  mock.__state.source = undefined;
});

test('维护子任务失败写 errors（scope=maintenance、action、消息、时间），连续失败跨轮累计，成功清零', async () => {
  const real = finance.maintenance;
  let boom = true;
  finance.maintenance = async () => {
    if (boom) throw new Error('refund query boom');
    return {};
  };
  try {
    for (let i = 1; i <= 3; i++) {
      const r = await timer();
      assert.equal(r.tasks.finance.ok, false);
      assert.equal(store().counters['maintenance-state'].fails.finance, i);
      assert.equal(store().counters['maintenance-state'].fails.restock, 0, '其他子任务照常成功');
    }
    const rows = errorsOf('maintenance');
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.equal(row.refId, 'finance');
      assert.equal(row.action, 'maintenance:finance');
      assert.match(row.msg, /refund query boom/);
      assert.ok(row.at > 0);
    }
    // 后台首页：心跳正常（timerOk）但维护任务异常，逐条提醒
    as('staff');
    const d = (await call('dashboard')).data;
    assert.equal(d.timerOk, true);
    assert.equal(d.maintenanceAlerts.length, 1);
    assert.equal(d.maintenanceAlerts[0].task, 'finance');
    assert.equal(d.maintenanceAlerts[0].fails, 3);
    assert.match(d.maintenanceAlerts[0].text, /退款核对与资金对账连续失败 3 轮：refund query boom/);
    // 恢复后清零、提醒消失
    boom = false;
    await timer();
    assert.equal(store().counters['maintenance-state'].fails.finance, 0);
    as('staff');
    assert.deepEqual((await call('dashboard')).data.maintenanceAlerts, []);
  } finally {
    finance.maintenance = real;
  }
});

test('连续失败不足 3 轮不提醒；没轮到（预算不足跳过）的子任务保持原计数', async () => {
  const real = catalog.autoRestock;
  catalog.autoRestock = async () => {
    throw new Error('restock boom');
  };
  try {
    await timer();
    await timer();
    as('boss');
    assert.deepEqual((await call('dashboard')).data.maintenanceAlerts, []);
    // 第三次失败才提醒
    await timer();
    as('boss');
    const alerts = (await call('dashboard')).data.maintenanceAlerts;
    assert.deepEqual(
      alerts.map((a) => a.task),
      ['restock'],
    );
    // 跳过的轮次不清零：模拟只剩不到 5 秒预算
    const state = store().counters['maintenance-state'];
    await C('counters')
      .doc('maintenance-state')
      .set({ data: { ...state, skipped: [] } });
    const realNow = Date.now;
    let t = realNow();
    Date.now = () => {
      t += 30e3;
      return t;
    };
    let r;
    try {
      r = await timer();
    } finally {
      Date.now = realNow;
    }
    assert.equal(r.tasks.restock.skipped, true);
    assert.equal(store().counters['maintenance-state'].fails.restock, 3, '没轮到的子任务保持计数');
  } finally {
    catalog.autoRestock = real;
  }
});

test('用户请求意外 500：返回通用提示，写 errors（scope=api、action、截断消息），不含请求参数原文', async () => {
  const real = catalog.home;
  catalog.home = async () => {
    throw new Error('unexpected ' + 'x'.repeat(500));
  };
  try {
    as('cust');
    const r = await call('home', { secretPhone: '13800000000' });
    assert.equal(r.code, 500);
    assert.match(r.msg, /开小差/);
    const rows = errorsOf('api');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'home');
    assert.equal(rows[0].refId, 'home');
    assert.ok(rows[0].msg.length <= 300, '消息截断');
    assert.ok(rows[0].at > 0);
    assert.ok(!JSON.stringify(rows[0]).includes('13800000000'), '不记请求参数');
  } finally {
    catalog.home = real;
  }
});

test('管理页兜底维护失败也写 errors（scope=maintenance、refId=lazy），不影响店员本次操作', async () => {
  const realGet = mock.__state.getHook;
  // 评审3 P3-17：兜底维护只挂在后台首页 dashboard 上；让抢占维护的读失败
  delete (store().counters || {}).timer;
  mock.__state.getHook = (coll, id) =>
    coll === 'counters' && id === 'maintenance' ? new Error('timer read boom') : null;
  try {
    as('staff');
    const r = await call('dashboard');
    assert.equal(r.ok, true);
    const rows = errorsOf('maintenance').filter((e) => e.refId === 'lazy');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'maintenance:lazy');
    assert.match(rows[0].msg, /timer read boom/);
  } finally {
    mock.__state.getHook = realGet;
  }
});

test('维护状态写失败也落 errors，而不是只打日志', async () => {
  mock.__state.getHook = null;
  const store0 = store();
  // 让 maintenance-state 写失败：把 counters 换成只读对象之前先跑一次，确认正常写入
  await timer();
  assert.ok(store0.counters['maintenance-state']);
  const db = mock.database();
  const origCollection = db.collection;
  db.collection = (n) => {
    const q = origCollection(n);
    if (n !== 'counters') return q;
    const doc = q.doc;
    return {
      ...q,
      doc: (id) =>
        id === 'maintenance-state'
          ? {
              ...doc(id),
              set: async () => {
                throw new Error('state write boom');
              },
            }
          : doc(id),
    };
  };
  try {
    await timer();
  } finally {
    db.collection = origCollection;
  }
  assert.ok(errorsOf('maintenance').some((e) => e.refId === 'state-write' && /state write boom/.test(e.msg)));
});
