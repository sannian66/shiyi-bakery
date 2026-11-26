// 对账：每日余额对账、每日逐笔资金核对（付款/退款/现金流水/订单累计）、手动核对微信对账单。
const { C, _, bad, now, cnDate, cnDayStart, getDoc, getAllCapped, logError } = require('../common');
const wxbill = require('../wxbill');
const { requireOwner } = require('../auth');
const { DAY_MS, allocDone, cashAmount, timeLeft } = require('./base');
const { sumLedger } = require('./ledger');
const RECONCILE_BATCH = 50;
const RECONCILE_MAX_DIFFERENCES = 200;
/** 旧格式余额：没有按充值批次分配的部分（RM14），对账单独列出由店主核对，不默认当成正式余额。 */
function legacyAmount(u) {
  const assigned = (Array.isArray(u.walletLots) ? u.walletLots : [])
    .filter((l) => !l.legacy)
    .reduce((s, l) => s + (l.available || 0), 0);
  return Math.max(0, (u.balance || 0) - (u.frozenBalance || 0) - assigned);
}
/** 一批会员对账：先读会员，再汇总这批会员的余额流水，最后复读会员；期间余额有变动的记为待复核。 */
async function reconcileUsers(users) {
  if (!users.length) return { pending: [], differences: [], legacy: [] };
  const ids = users.map((u) => u._id);
  const { rows, truncated } = await getAllCapped(
    C('ledger')
      .where({ openid: _.in(ids) })
      .orderBy('createdAt', 'asc')
      .orderBy('_id', 'asc'),
    5000,
  );
  const sums = new Map();
  const unchecked = new Set();
  if (!truncated)
    rows.forEach((r) => sums.set(r.openid, (sums.get(r.openid) || 0) + (r.walletDelta || r.balanceDelta || 0)));
  else {
    // R2 P3-8：整批流水被截断时逐位会员汇总（优先聚合）；单人仍被截断就记为「未能核对」，不报误判的差异。
    for (const id of ids) {
      const one = await sumLedger({ openid: id });
      if (one.truncated) unchecked.add(id);
      else sums.set(id, one.wallet);
    }
  }
  const after = new Map(
    (
      await C('users')
        .where({ _id: _.in(ids) })
        .limit(ids.length)
        .get()
    ).data.map((u) => [u._id, u]),
  );
  const pending = [],
    differences = [],
    legacy = [];
  for (const u of users) {
    const last = after.get(u._id);
    if (!last || (last.walletVersion || 0) !== (u.walletVersion || 0) || last.balance !== u.balance) {
      pending.push(u._id);
      continue;
    }
    if (unchecked.has(u._id)) {
      differences.push({ openid: u._id, balance: u.balance || 0, ledgerBalance: null, unchecked: true });
      continue;
    }
    if ((u.balance || 0) !== (sums.get(u._id) || 0))
      differences.push({ openid: u._id, balance: u.balance || 0, ledgerBalance: sums.get(u._id) || 0 });
    if (legacyAmount(u)) legacy.push({ openid: u._id, amount: legacyAmount(u) });
  }
  return { pending, differences, legacy };
}
function mergeReconcile(st, r, ids) {
  const drop = (list) => list.filter((d) => !ids.includes(d.openid));
  st.differences = [...drop(st.differences), ...r.differences].slice(0, RECONCILE_MAX_DIFFERENCES);
  st.legacy = [...drop(st.legacy || []), ...r.legacy].slice(0, RECONCILE_MAX_DIFFERENCES);
}
/**
 * 每日余额对账：按会员 _id 游标分批，进度存在 counters/wallet-reconcile，可跨多次定时任务续跑。
 * 店主手动核对时：当天已完成则重新开始一轮，未完成则接着上次进度。legacy 为旧格式余额（RM14）。
 */
async function walletReconcile(operator, params, { deadline } = {}) {
  if (operator) await requireOwner(operator);
  if (!deadline) deadline = now() + 40e3;
  const day = cnDate();
  let st = await getDoc('counters', 'wallet-reconcile');
  const recheck = st && st.day === day && st.done && (st.pending || []).length && !operator;
  if (!st || st.day !== day || (st.done && !recheck) || st.cursor === undefined) {
    st = { day, cursor: '', checked: 0, pending: [], differences: [], legacy: [], done: false, startedAt: now() };
  }
  if (recheck) {
    const ids = st.pending.slice(0, RECONCILE_BATCH);
    const users = (
      await C('users')
        .where({ _id: _.in(ids) })
        .limit(ids.length)
        .get()
    ).data;
    const r = await reconcileUsers(users);
    st.pending = [...st.pending.slice(ids.length), ...r.pending];
    mergeReconcile(st, r, ids);
    st.checked += users.length - r.pending.length;
  }
  while (!st.done && timeLeft(deadline)) {
    const batch = (
      await C('users')
        .where({ _id: _.gt(st.cursor) })
        .orderBy('_id', 'asc')
        .limit(RECONCILE_BATCH)
        .get()
    ).data;
    const r = await reconcileUsers(batch);
    st.pending = [...st.pending, ...r.pending];
    mergeReconcile(st, r, []);
    st.checked += batch.length - r.pending.length;
    if (batch.length) st.cursor = batch[batch.length - 1]._id;
    if (batch.length < RECONCILE_BATCH) st.done = true;
    const { _id, ...data } = st;
    data.at = now();
    await C('counters').doc('wallet-reconcile').set({ data });
  }
  const { _id, ...data } = st;
  data.at = now();
  await C('counters').doc('wallet-reconcile').set({ data });
  return {
    checked: st.checked,
    pending: st.pending,
    differences: st.differences,
    legacy: st.legacy || [],
    done: !!st.done,
  };
}
// ---------- RM8：每日逐笔资金核对 ----------
// 前一天（北京时间）：每笔正式付款都有对应入账流水且金额一致；每笔成功退款分配都有退款流水；
// 每条现金流水都能对上付款记录或退款分配。异常计数与前 50 条明细写 counters/funds-reconcile，首页告警。
const FUNDS_MAX_ANOMALIES = 50;
const FUNDS_CAP = 3000;
async function docsByIds(coll, ids) {
  const map = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    (
      await C(coll)
        .where({ _id: _.in(chunk) })
        .limit(chunk.length)
        .get()
    ).data.forEach((d) => map.set(d._id, d));
  }
  return map;
}
const isLiveRecord = (x) => !x.mock && x.transactionId !== 'MOCK' && x.environment !== 'mock';
const expectedPaymentCash = (p) => ((p.method || 'wechat') === 'wechat' ? cashAmount(p) : 0);
async function checkPayments(range, add) {
  const where = _.and([{ status: 'paid' }, { paidAt: _.gte(range.from) }, { paidAt: _.lt(range.to) }]);
  const { rows, truncated } = await getAllCapped(
    C('payments').where(where).orderBy('paidAt', 'asc').orderBy('_id', 'asc'),
    FUNDS_CAP,
  );
  const list = rows.filter(
    (p) =>
      (isLiveRecord(p) && !p.legacy && p.transactionId !== 'BALANCE') || (p.method === 'balance' && isLiveRecord(p)),
  );
  const ledgers = await docsByIds(
    'ledger',
    list.flatMap((p) => ['payment-' + p._id, 'late-payment-' + p._id]),
  );
  for (const p of list) {
    const l = ledgers.get('payment-' + p._id) || ledgers.get('late-payment-' + p._id);
    if (!l) add('payment_missing_ledger', p._id, p.amount);
    else if ((l.cashDelta || 0) !== expectedPaymentCash(p))
      add('payment_amount_mismatch', p._id, p.amount, l.cashDelta || 0);
  }
  return { checked: list.length, truncated, orderIds: list.map((p) => p.orderId).filter(Boolean) };
}
async function checkRefunds(range, add) {
  const where = _.and([
    { status: 'success' },
    { finishedAt: _.gte(range.from) },
    { finishedAt: _.lt(range.to) },
    { mock: _.neq(true) },
  ]);
  const { rows, truncated } = await getAllCapped(
    C('refunds').where(where).orderBy('finishedAt', 'asc').orderBy('_id', 'asc'),
    FUNDS_CAP,
  );
  const ids = rows.flatMap((r) => (r.allocations || []).map((a, i) => 'refund-' + r._id + '-' + i));
  const ledgers = await docsByIds('ledger', ids);
  const payments = await docsByIds('payments', [
    ...new Set(rows.flatMap((r) => (r.allocations || []).map((a) => a.paymentId))),
  ]);
  for (const r of rows) {
    const sum = (r.allocations || []).reduce((s, a) => s + a.amount, 0);
    if (sum !== r.amount) add('refund_allocation_mismatch', r._id, r.amount, sum);
    (r.allocations || []).forEach((a, i) => {
      const l = ledgers.get('refund-' + r._id + '-' + i);
      const p = payments.get(a.paymentId);
      const expect = a.method === 'wechat' && p && isLiveRecord(p) ? -a.amount : 0;
      if (!l) add('refund_missing_ledger', r._id, a.amount);
      else if ((l.cashDelta || 0) !== expect) add('refund_amount_mismatch', r._id, expect, l.cashDelta || 0);
    });
  }
  return { checked: rows.length, truncated, orderIds: rows.map((r) => r.orderId).filter(Boolean) };
}
const ORDER_CHECK_CAP = 200;
/**
 * R2 P3-8：当天有付款或退款的订单，核对订单累计 paidAmount / refundAmount 与付款、退款记录的合计一致。
 * 付款只算 order/change 的已付记录（晚到付款 automaticRefundRequired 有值的不计入订单）；退款只算成功的非晚到退款。
 */
async function checkOrderTotals(orderIds, add) {
  const ids = [...new Set(orderIds)].slice(0, ORDER_CHECK_CAP);
  const orders = await docsByIds('orders', ids);
  const live = [...orders.values()].filter((o) => o.schemaVersion === 3 && !o.mock && o.transactionId !== 'MOCK');
  // 评审3 P3-5：按每批 100 单用 orderId in [...] 一次取出付款与退款，不再每单查 2 次
  const [payments, refunds] = await Promise.all([rowsByOrder('payments', live), rowsByOrder('refunds', live)]);
  for (const o of live) {
    const paid = (payments.map.get(o._id) || [])
      .filter(
        (p) =>
          p.status === 'paid' && ['order', 'change'].includes(p.purpose) && p.automaticRefundRequired === undefined,
      )
      .reduce((sum, p) => sum + p.amount, 0);
    // 评审5 P2-2：结案后微信仍成功的补记（afterCloseOrderAmount）同样计入订单累计退款
    const refunded = (refunds.map.get(o._id) || []).reduce(
      (sum, r) =>
        sum + (r.status === 'success' && r.purpose !== 'late' ? r.amount : 0) + (r.afterCloseOrderAmount || 0),
      0,
    );
    if ((o.paidAmount || 0) !== paid) add('order_paid_mismatch', o._id, paid, o.paidAmount || 0);
    if ((o.refundAmount || 0) !== refunded) add('order_refund_mismatch', o._id, refunded, o.refundAmount || 0);
  }
  return {
    checked: live.length,
    truncated: new Set(orderIds).size > ORDER_CHECK_CAP || payments.truncated || refunds.truncated,
  };
}
/** 按订单分组取某集合的记录（每批 100 单，单批最多 1000 条，超出记 truncated）。 */
async function rowsByOrder(coll, orderList) {
  const map = new Map();
  let truncated = false;
  const ids = orderList.map((o) => o._id);
  for (let i = 0; i < ids.length; i += 100) {
    const r = await getAllCapped(
      C(coll)
        .where({ orderId: _.in(ids.slice(i, i + 100)) })
        .orderBy('_id', 'asc'),
      1000,
    );
    truncated = truncated || r.truncated;
    r.rows.forEach((d) => map.set(d.orderId, [...(map.get(d.orderId) || []), d]));
  }
  return { map, truncated };
}
async function checkCashLedger(range, add) {
  const where = _.and([
    { createdAt: _.gte(range.from) },
    { createdAt: _.lt(range.to) },
    { mock: _.neq(true) },
    { cashDelta: _.neq(0) },
  ]);
  const { rows, truncated } = await getAllCapped(
    C('ledger').where(where).orderBy('createdAt', 'asc').orderBy('_id', 'asc'),
    FUNDS_CAP,
  );
  const cash = rows.filter((l) => l.cashDelta);
  const payments = await docsByIds('payments', [
    ...new Set(
      cash
        .filter((l) => l.cashDelta > 0)
        .map((l) => l.paymentId)
        .filter(Boolean),
    ),
  ]);
  const refunds = await docsByIds('refunds', [
    ...new Set(
      cash
        .filter((l) => l.cashDelta < 0)
        .map((l) => l.refundId)
        .filter(Boolean),
    ),
  ]);
  for (const l of cash) {
    if (l.cashDelta > 0) {
      const p = payments.get(l.paymentId);
      if (!p || p.status !== 'paid' || cashAmount(p) !== l.cashDelta) add('ledger_without_payment', l._id, l.cashDelta);
    } else {
      const r = refunds.get(l.refundId);
      const a = r && (r.allocations || []).find((x) => x.paymentId === l.paymentId && allocDone(x));
      const extra = r && l.refundNo && (r.extraRefunds || []).some((x) => x.refundNo === l.refundNo);
      if (!r || !(a || extra)) add('ledger_without_refund', l._id, l.cashDelta);
    }
  }
  return { checked: cash.length, truncated };
}
/** 逐笔核对一天的资金（默认昨天）；结果写 counters/funds-reconcile。operator 为空时由定时维护调用。 */
async function fundsReconcile(operator, { day } = {}) {
  if (operator) await requireOwner(operator);
  if (
    day !== undefined &&
    day !== '' &&
    (!Number.isSafeInteger(Number(day)) || Number(day) <= 0 || Number(day) > now())
  )
    bad('核对日期无效');
  const start = day ? cnDayStart(Number(day)) : cnDayStart() - DAY_MS;
  const range = { from: start, to: start + DAY_MS };
  const anomalies = [];
  let anomalyCount = 0;
  const add = (kind, ref, expected, actual) => {
    anomalyCount++;
    if (anomalies.length < FUNDS_MAX_ANOMALIES)
      anomalies.push({ kind, ref, expected, ...(actual === undefined ? {} : { actual }) });
  };
  const payments = await checkPayments(range, add);
  const refunds = await checkRefunds(range, add);
  const cash = await checkCashLedger(range, add);
  const orderTotals = await checkOrderTotals([...payments.orderIds, ...refunds.orderIds], add);
  const out = {
    day: cnDate(start),
    from: range.from,
    done: true,
    at: now(),
    anomalyCount,
    anomalies,
    checked: {
      payments: payments.checked,
      refunds: refunds.checked,
      cashLedger: cash.checked,
      orders: orderTotals.checked,
    },
    truncated: payments.truncated || refunds.truncated || cash.truncated || orderTotals.truncated,
  };
  // R2 P3-8：各天异常数保留近 7 天（补跑多天时前面的异常不被后一天覆盖）；定时补跑进度 lastDoneFrom。
  const prev = await getDoc('counters', 'funds-reconcile');
  const recent = { ...((prev && prev.recent) || {}) };
  if (anomalyCount) recent[out.day] = anomalyCount;
  else delete recent[out.day];
  const keep = cnDate(cnDayStart() - 7 * DAY_MS);
  Object.keys(recent).forEach((d) => {
    if (d < keep) delete recent[d];
  });
  const lastDoneFrom = Math.max((prev && prev.lastDoneFrom) || 0, operator ? 0 : range.from);
  await C('counters')
    .doc('funds-reconcile')
    .set({ data: { ...out, recent, lastDoneFrom } });
  if (anomalyCount)
    await logError(
      'funds-reconcile',
      out.day,
      { code: 'ANOMALY', message: anomalyCount + ' 项资金核对异常' },
      { kinds: anomalies.map((a) => a.kind).slice(0, 10) },
    );
  return out;
}
/** 店主手动核对微信对账单（默认昨天）。 */
async function wechatBillReconcile(operator, { day } = {}) {
  await requireOwner(operator);
  if (
    day !== undefined &&
    day !== '' &&
    (!Number.isSafeInteger(Number(day)) || Number(day) <= 0 || Number(day) > now())
  )
    bad('核对日期无效');
  return wxbill.wechatBillReconcile({ day: day ? Number(day) : undefined });
}

module.exports = { walletReconcile, fundsReconcile, wechatBillReconcile };
