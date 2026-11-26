// 资金流水汇总与资金幂等号（评审5 P2-1 / P2-3 / P3-6 / P3-11）：按模块组织的新用例，时钟用 helpers/fake-clock。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, lib } = require('./helpers');
const { cnAt, freezeClock, restoreClock, DAY_MS } = require('./helpers/fake-clock');

const common = lib('common');
const { C, _ } = common;
const base = lib('finance/base');
const finance = lib('finance');
const admin = lib('admin');
const store = () => mock.__store();
const put = (coll, id, data) => C(coll).doc(id).set({ data });

test.beforeEach(async () => {
  mock.__reset();
  common.resetSecretCache();
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
});
test.afterEach(restoreClock);

// ---------- P3-7：假时钟 ----------
test('fake-clock：cnAt 按北京时间换算，freezeClock 固定、拨动与复原 Date.now', () => {
  assert.equal(cnAt('10:00', '2026-11-26'), Date.UTC(2026, 10, 26, 2, 0));
  assert.equal(cnAt('00:00:05', '2026-11-27') - cnAt('23:59:55', '2026-11-26'), 10e3);
  assert.throws(() => cnAt('25点'), /HH:mm/);
  const real = Date.now;
  const clock = freezeClock(cnAt('21:59', '2026-11-26'));
  assert.equal(Date.now(), cnAt('21:59', '2026-11-26'));
  assert.equal(common.cnDate(), '20261126');
  clock.advance(2.5 * 3600e3);
  assert.equal(common.cnDate(), '20261127', '业务代码的北京日期跟着假时钟走');
  clock.restore();
  assert.equal(Date.now, real);
});

// ---------- P2-3：晚到付款退款单号 ----------
test('P2-3 lateRefundNo 输出锁定（资金幂等键，改了旧退款单就查不到）', () => {
  assert.equal(base.lateRefundNo('pay_late_1'), 'L6ce420d808c19bae2e933b0b166e');
  assert.equal(base.lateRefundNo('p123'), 'Le105fc3091927de105f7b55c7a9c');
  assert.equal(base.lateRefundNo('p123').length, 29);
});

test('P2-3 晚到付款的自动退款单以 lateRefundNo 为号建立，重复调用幂等', async () => {
  freezeClock(cnAt('10:00', '2026-11-26'));
  const p = {
    _id: 'pay_late_1',
    paymentNo: 'pay_late_1',
    amount: 1200,
    openid: 'alice',
    orderId: 'o1',
    purpose: 'order',
    status: 'paid',
    method: 'wechat',
    transactionId: 'MOCK',
    mock: true,
    environment: 'mock',
    paidAt: Date.now(),
  };
  await put('payments', p._id, p);
  await finance.refundLatePayment(p);
  await finance.refundLatePayment(p);
  const ids = Object.keys(store().refunds || {});
  assert.deepEqual(ids, [base.lateRefundNo(p._id)]);
  assert.equal(store().refunds[ids[0]].purpose, 'late');
});

// ---------- P3-6：正式付款判断统一口径 ----------
test('P3-6 isLivePayment：有 environment 时只认 live（以后加 sandbox 也不算正式），旧记录看 mock / MOCK', () => {
  const { isLivePayment } = base;
  assert.equal(isLivePayment({ environment: 'live', transactionId: 'T1' }), true);
  assert.equal(isLivePayment({ environment: 'mock' }), false);
  assert.equal(isLivePayment({ environment: 'sandbox' }), false);
  assert.equal(isLivePayment({ transactionId: 'T1' }), true);
  assert.equal(isLivePayment({ mock: true }), false);
  assert.equal(isLivePayment({ transactionId: 'MOCK' }), false);
  assert.equal(isLivePayment(null), false);
});

test('P3-6 common.docsByIds 按 100 个一批读，缺失的 id 不在结果里', async () => {
  for (let i = 0; i < 230; i++) await put('payments', 'p' + i, { amount: i });
  const ids = [...Array(230).keys()].map((i) => 'p' + i).concat(['nope']);
  const map = await common.docsByIds('payments', ids);
  assert.equal(map.size, 230);
  assert.equal(map.get('p229').amount, 229);
  assert.equal(map.has('nope'), false);
});

// ---------- P2-1：流水汇总的生产聚合分支 ----------
async function seedLedger(t0) {
  const rows = [
    { _id: 'a', openid: 'alice', createdAt: t0 + 1, cashDelta: 1500, walletDelta: 0, salesDelta: 1500 },
    { _id: 'b', openid: 'alice', createdAt: t0 + 2, cashDelta: 10000, walletDelta: 10000, salesDelta: 0 },
    { _id: 'c', openid: 'bob', createdAt: t0 + 3, cashDelta: -300, walletDelta: 0, salesDelta: -300 },
    { _id: 'd', openid: 'bob', createdAt: t0 + 4, cashDelta: 0, walletDelta: -800, salesDelta: 800 },
    { _id: 'm', openid: 'alice', createdAt: t0 + 5, cashDelta: 999, walletDelta: 999, salesDelta: 999, mock: true },
    { _id: 'old', openid: 'bob', createdAt: t0 - 30 * DAY_MS, cashDelta: 7, walletDelta: 7, salesDelta: 7 },
  ];
  for (const r of rows) await put('ledger', r._id, r);
}

test('P2-1 资金流水汇总走聚合（match + group + $sum）：时间段、排除模拟、按顾客筛选与分页无关', async () => {
  const t0 = cnAt('10:00', '2026-11-26');
  freezeClock(t0 + 3600e3);
  await seedLedger(t0);
  const r = await finance.financeLedger('boss', { from: t0, to: t0 + 10, includeMock: false, pageSize: 10 });
  assert.equal(mock.__state.aggregateCalls, 1, '生产路径：一次聚合算出');
  assert.deepEqual(r.summary, { cash: 11200, wallet: 9200, sales: 2000, truncated: false });
  assert.equal(r.ledger.length, 4);
  const withMock = await finance.financeLedger('boss', { from: t0, to: t0 + 10 });
  assert.deepEqual(withMock.summary, { cash: 12199, wallet: 10199, sales: 2999, truncated: false });
  const bob = await finance.financeLedger('boss', { from: t0, to: t0 + 10, openid: 'bob' });
  assert.deepEqual(bob.summary, { cash: -300, wallet: -800, sales: 500, truncated: false });
  // 默认近 7 天（按北京时间）：30 天前那条不算
  const def = await finance.financeLedger('boss', {});
  assert.equal(def.defaultRange, true);
  assert.equal(def.summary.cash, 12199);
});

test('P2-1 聚合没有匹配文档时返回 0（list 为空不出错）；聚合与降级分页两条路径结果一致', async () => {
  const t0 = cnAt('10:00', '2026-11-26');
  freezeClock(t0 + 3600e3);
  const empty = await finance.financeLedger('boss', { from: t0, to: t0 + 10 });
  assert.deepEqual(empty.summary, { cash: 0, wallet: 0, sales: 0, truncated: false });
  await seedLedger(t0);
  const where = _.and([{ createdAt: _.gte(t0) }, { createdAt: _.lt(t0 + 10) }, { mock: _.neq(true) }]);
  const viaAggregate = await lib('finance/ledger').sumLedger(where);
  mock.__state.noAggregate = true;
  const viaPages = await lib('finance/ledger').sumLedger(where);
  assert.deepEqual(viaAggregate, viaPages);
  assert.equal(mock.__state.aggregateCalls, 2, '空查询与有数据各一次聚合，降级路径不调聚合');
});

test('P2-1 首页资金流水（admin.stats.cashFlow）与资金页共用 common.sumFields 聚合', async () => {
  const t0 = common.cnDayStart();
  await seedLedger(t0);
  const s = await admin.stats({ days: 1 });
  assert.equal(s.cashFlow, 11200);
  assert.equal(s.cashFlowTruncated, false);
  assert.equal(mock.__state.aggregateCalls, 1);
});

// ---------- P3-11：内存 SDK 与真实 SDK 一致的限制 ----------
test('P3-11 内存 SDK：limit 上限 1000、默认 100 条；缺失字段升序排在最前；聚合只支持 _id:null + $sum', async () => {
  for (let i = 0; i < 120; i++) await put('ledger', 'r' + String(i).padStart(3, '0'), { n: i % 2 ? i : -i });
  assert.equal((await C('ledger').get()).data.length, 100);
  assert.throws(() => C('ledger').limit(1001), /limit/);
  assert.throws(() => C('ledger').limit(0), /limit/);
  assert.equal((await C('ledger').limit(1000).get()).data.length, 120);
  await put('ledger', 'nofield', {});
  await put('ledger', 'nullfield', { n: null });
  const asc = (await C('ledger').orderBy('n', 'asc').orderBy('_id', 'asc').limit(3).get()).data.map((d) => d._id);
  assert.deepEqual(asc, ['nofield', 'nullfield', 'r118']);
  const desc = (await C('ledger').orderBy('n', 'desc').orderBy('_id', 'asc').limit(1000).get()).data;
  assert.equal(desc[desc.length - 1]._id, 'nullfield');
  assert.throws(
    () =>
      C('ledger')
        .aggregate()
        .group({ _id: '$openid', n: _.aggregate.sum('$n') }),
    /_id: null/,
  );
  assert.throws(
    () =>
      C('ledger')
        .aggregate()
        .group({ _id: null, n: { $avg: '$n' } }),
    /\$sum/,
  );
});
