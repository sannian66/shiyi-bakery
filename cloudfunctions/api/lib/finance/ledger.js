// 流水：店主资金流水查询与汇总、余额调整。
const { C, _, bad, now, txn, cnDayStart, getAllCapped, str } = require('../common');
const pay = require('../pay');
const { requireOwner } = require('../auth');
const { DAY_MS, operationId, read } = require('./base');
const { consumeWallet, ledger, memberSummary, saveUser, userIn } = require('./wallet');
const LEDGER_PAGE = 50;
const LEDGER_MAX_DAYS = 93;
/** 汇总现金流/余额/商品净销售：优先聚合；不支持聚合时分页累加至多 READ_CAP 条并返回 truncated。 */
async function sumLedger(where) {
  const coll = C('ledger');
  if (typeof coll.aggregate === 'function') {
    const $ = _.aggregate;
    const r = await coll
      .aggregate()
      .match(where)
      .group({ _id: null, cash: $.sum('$cashDelta'), wallet: $.sum('$walletDelta'), sales: $.sum('$salesDelta') })
      .end();
    const x = (r.list && r.list[0]) || {};
    return { cash: x.cash || 0, wallet: x.wallet || 0, sales: x.sales || 0, truncated: false };
  }
  const { rows, truncated } = await getAllCapped(
    coll.where(where).orderBy('createdAt', 'asc').orderBy('_id', 'asc'),
    5000,
  );
  return rows.reduce(
    (s, r) => ({
      ...s,
      cash: s.cash + (r.cashDelta || 0),
      wallet: s.wallet + (r.walletDelta || r.balanceDelta || 0),
      sales: s.sales + (r.salesDelta || 0),
    }),
    { cash: 0, wallet: 0, sales: 0, truncated },
  );
}
function ledgerRange({ from, to }) {
  from = Number(from) || 0;
  to = Number(to) || 0;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < 0) bad('日期范围无效');
  if (!from && !to) return { from: cnDayStart() - 6 * DAY_MS, to: now() + 1, defaulted: true }; // 默认近 7 天（北京时间）
  if (!to) to = now() + 1;
  if (to <= from) bad('结束日期要晚于开始日期');
  if (to - from > LEDGER_MAX_DAYS * DAY_MS) bad('一次最多查询 ' + LEDGER_MAX_DAYS + ' 天的流水');
  return { from, to, defaulted: false };
}
/**
 * 资金流水（店主）：按时间段（默认近 7 天）分页，每页 50 条，hasMore 表示还有下一页；
 * summary 为整个时间段的汇总（聚合求和）；topups 为该时间段/该顾客最近 50 笔充值；
 * users 只返回本页涉及的顾客（不再读取全部用户）。includeMock=false 排除模拟流水。
 */
async function financeLedger(operator, params = {}) {
  await requireOwner(operator);
  const range = ledgerRange(params);
  const openid = str(params.openid, 128);
  const page = Math.max(0, Math.floor(Number(params.page) || 0));
  const size = Math.min(100, Math.max(10, Math.floor(Number(params.pageSize) || LEDGER_PAGE)));
  const conds = [{ createdAt: _.gte(range.from) }, { createdAt: _.lt(range.to) }];
  if (openid) conds.push({ openid });
  if (params.includeMock === false) conds.push({ mock: _.neq(true) });
  const where = _.and(conds);
  const topupWhere = openid ? { openid } : _.and([{ createdAt: _.gte(range.from) }, { createdAt: _.lt(range.to) }]);
  const [rowsRes, summary, topups] = await Promise.all([
    C('ledger')
      .where(where)
      .orderBy('createdAt', 'desc')
      .orderBy('_id', 'desc')
      .skip(page * size)
      .limit(size + 1)
      .get(),
    sumLedger(where),
    C('topups').where(topupWhere).orderBy('createdAt', 'desc').limit(50).get(),
  ]);
  const rows = rowsRes.data.slice(0, size);
  const ids = [
    ...new Set([openid, ...rows.map((r) => r.openid), ...topups.data.map((t) => t.openid)].filter(Boolean)),
  ].slice(0, 100);
  const users = ids.length
    ? (
        await C('users')
          .where({ _id: _.in(ids) })
          .limit(ids.length)
          .get()
      ).data
    : [];
  return {
    ledger: rows,
    page,
    pageSize: size,
    hasMore: rowsRes.data.length > size,
    from: range.from,
    to: range.to,
    defaultRange: range.defaulted,
    summary,
    topups: topups.data,
    users: users.map(memberSummary),
  };
}
async function adjustBalance(operator, { openid, delta, reason, requestId }) {
  await requireOwner(operator);
  openid = str(openid, 128);
  if (!openid) bad('请选择要调整余额的会员');
  delta = Number(delta);
  if (!Number.isSafeInteger(delta) || !delta || !str(reason)) bad('请填写有效调整金额和原因');
  const id = operationId('A', operator, openid, requestId);
  return txn(async (tx) => {
    const old = await read(tx, 'ledger', id);
    if (old) {
      if (old.walletDelta !== delta) bad('同一次调整金额不一致');
      return { ok: true };
    }
    const u = await userIn(tx, openid);
    if (delta < 0) await consumeWallet(tx, u, -delta, { includeLegacy: true });
    else {
      u.balance += delta;
      u.walletLots.push({ topupId: '', available: delta, mock: pay.isMock() });
      await saveUser(tx, u);
    }
    await ledger(tx, id, {
      type: 'adjustment',
      openid,
      operator,
      amount: Math.abs(delta),
      walletDelta: delta,
      note: str(reason, 200),
    });
    return { ok: true };
  });
}

module.exports = { sumLedger, financeLedger, adjustBalance };
