// R2 P2-2：与微信对账单逐笔核对。每天下载前一天（北京时间）的交易账单（SUCCESS）和退款账单（REFUND），
// 按商户订单号 / 商户退款单号与本地 payments、refunds 逐笔比对金额和状态，差异写 counters/wechat-bill 并进首页告警。
// 下载不了（云支付没有该接口、微信报错、超时）就降级：记录原因、按退避重试，同时首页告警提醒店主到商户平台手工核对。
// 只依赖 common 与 pay，不反向依赖 finance（避免循环）。
const crypto = require('crypto');
const { C, _, now, cnDate, cnDayStart, cnHM, getDoc, getAllCapped, logError } = require('./common');
const pay = require('./pay');
const shop = require('../shop.config');

const DAY_MS = 24 * 3600e3;
const COUNTER = 'wechat-bill';
const MANUAL_COUNTER = 'wechat-bill-manual'; // 店主手动核对的结果（评审3 P3-3）
const MAX_ANOMALIES = 50;
const LOCAL_CAP = 3000;
const CATCH_UP_DAYS = 7;
const READY_HM = '10:00'; // 微信 V2 对账单次日 9~10 点后才能下载
const RETRY_MS = [30 * 60e3, 60 * 60e3, 3 * 3600e3, 6 * 3600e3];

/** 账单金额（元，可带 ` 前缀和千分位）转分；解析不了返回 null。 */
function toFen(v) {
  const m = String(v === undefined || v === null ? '' : v)
    .replace(/[`,\s]/g, '')
    .match(/^(-?)(\d+)(?:\.(\d{1,2})\d*)?$/);
  if (!m) return null;
  const fen = Number(m[2]) * 100 + Number(((m[3] || '') + '00').slice(0, 2));
  return m[1] ? -fen : fen;
}
const clean = (v) =>
  String(v === undefined || v === null ? '' : v)
    .replace(/^\uFEFF/, '')
    .replace(/^`/, '')
    .trim();
/** 简单 CSV 拆分（微信账单字段以 ` 开头、逗号分隔，商品名可能带引号）。 */
function splitCsv(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map(clean);
}
/**
 * 解析 V2 对账单文本：第一行表头，随后逐笔数据，直到以「总」开头的汇总表头，再一行汇总值。
 * 返回 { rows: [{ 表头: 值 }], summary: { 汇总表头: 值 } }。
 */
function parseBill(text) {
  const lines = String(text || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return { rows: [], summary: {} };
  const header = splitCsv(lines[0]);
  const rows = [];
  let summary = {};
  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsv(lines[i]);
    if (/^总/.test(cells[0])) {
      const values = lines[i + 1] ? splitCsv(lines[i + 1]) : [];
      summary = Object.fromEntries(cells.map((k, j) => [k, values[j] || '']));
      break;
    }
    rows.push(Object.fromEntries(header.map((k, j) => [k, cells[j] === undefined ? '' : cells[j]])));
  }
  return { rows, summary };
}
const pick = (row, ...names) => {
  for (const n of names) if (row[n] !== undefined && row[n] !== '') return row[n];
  return '';
};
const billDate = (start) => cnDate(start);
const lateRefundId = (paymentId) => 'L' + crypto.createHash('sha256').update(paymentId).digest('hex').slice(0, 28);
const isLive = (x) => !!x && !x.mock && x.transactionId !== 'MOCK' && x.environment !== 'mock';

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
async function whereIn(coll, field, values) {
  const out = [];
  for (let i = 0; i < values.length; i += 100) {
    const chunk = values.slice(i, i + 100);
    out.push(
      ...(
        await C(coll)
          .where({ [field]: _.in(chunk) })
          .limit(1000)
          .get()
      ).data,
    );
  }
  return out;
}
/** 微信退款单号 → 本地退款分配（含已换下的旧号 previous）。 */
async function refundIndex(payments) {
  const list = [...payments.values()];
  const orderIds = [...new Set(list.map((p) => p.orderId).filter(Boolean))];
  const topupIds = [...new Set(list.filter((p) => p.purpose === 'topup').map((p) => p.targetId))];
  const refunds = new Map();
  for (const r of await whereIn('refunds', 'orderId', orderIds)) refunds.set(r._id, r);
  for (const r of await whereIn('refunds', 'topupId', topupIds)) refunds.set(r._id, r);
  for (const [id, r] of await docsByIds(
    'refunds',
    list.map((p) => lateRefundId(p._id)),
  ))
    refunds.set(id, r);
  const index = new Map();
  for (const r of refunds.values()) {
    (r.allocations || []).forEach((a, i) => {
      index.set(a.refundNo, { refund: r, alloc: a, i });
      (a.previousRefundNos || []).forEach((no) => {
        if (!index.has(no)) index.set(no, { refund: r, alloc: a, i, previous: true });
      });
    });
  }
  return index;
}

/** 微信退款账单一行与本地退款分配比对，返回 add 的参数（无差异返回 null，纯函数）。 */
function refundRowAnomaly(hit, no, amount, state) {
  if (!hit) return ['wx_refund_missing_local', no, amount];
  if ((hit.refund.extraRefunds || []).some((x) => x.refundNo === no)) return null; // 评审5：已补记并告警
  if (hit.previous) return ['wx_refund_on_retired_no', no, amount, hit.refund._id];
  if (amount !== hit.alloc.amount) return ['wx_refund_amount_mismatch', no, hit.alloc.amount, amount];
  if (state !== 'SUCCESS' || hit.alloc.status === 'success') return null;
  // 评审5 P2-1：线下已退又原路成功 = 双退
  if (hit.alloc.status === 'offline') return ['wx_refund_success_local_offline', no, amount, hit.refund._id];
  return ['wx_refund_success_local_pending', no, amount, hit.alloc.status];
}

/** 本地这一天应出现在微信账单里的正式微信收款与原路退款（以微信时间为准，缺失时用本地时间）。 */
async function localRecords(range) {
  const payWhere = _.and([{ status: 'paid' }, { paidAt: _.gte(range.from) }, { paidAt: _.lt(range.to + 2 * DAY_MS) }]);
  const pays = await getAllCapped(
    C('payments').where(payWhere).orderBy('paidAt', 'asc').orderBy('_id', 'asc'),
    LOCAL_CAP,
  );
  const payments = pays.rows
    .filter((p) => isLive(p) && (p.method || 'wechat') === 'wechat' && p.transactionId !== 'BALANCE' && !p.legacy)
    .filter((p) => {
      const t = p.wxPaidAt || p.paidAt;
      return t >= range.from && t < range.to;
    });
  const refWhere = _.and([
    { status: 'success' },
    { finishedAt: _.gte(range.from) },
    { finishedAt: _.lt(range.to + 2 * DAY_MS) },
    { mock: _.neq(true) },
  ]);
  const refs = await getAllCapped(
    C('refunds').where(refWhere).orderBy('finishedAt', 'asc').orderBy('_id', 'asc'),
    LOCAL_CAP,
  );
  const payIds = [...new Set(refs.rows.flatMap((r) => (r.allocations || []).map((a) => a.paymentId)))];
  const refundPayments = await docsByIds('payments', payIds);
  const allocations = [];
  for (const r of refs.rows) {
    (r.allocations || []).forEach((a) => {
      const p = refundPayments.get(a.paymentId);
      if (a.status !== 'success' || a.method === 'balance' || !isLive(p)) return;
      const t = a.wxSuccessAt || a.finishedAt || r.finishedAt;
      if (t >= range.from && t < range.to)
        allocations.push({ refundId: r._id, refundNo: a.refundNo, amount: a.amount, submittedAt: a.submittedAt || 0 });
    });
  }
  return { payments, allocations, truncated: pays.truncated || refs.truncated };
}

/**
 * 核对一天：交易账单每笔 → 本地付款（不存在 / 未入账 / 金额不符）；退款账单每笔 → 本地退款分配（不存在 / 用了已作废的旧退款号 /
 * 金额不符 / 微信成功本地未完成）；本地收款与退款 → 是否出现在微信账单（只在本日与次日账单都没有时才报，避免跨零点误报）。
 */
async function reconcileDay(start, prevCarry) {
  const range = { from: start, to: start + DAY_MS };
  const date = billDate(start);
  const [trade, refund] = [
    await pay.downloadBill({ billDate: date, billType: 'SUCCESS' }),
    await pay.downloadBill({ billDate: date, billType: 'REFUND' }),
  ];
  if (trade.unsupported || refund.unsupported) return { unsupported: true };
  const anomalies = [];
  let anomalyCount = 0;
  const add = (kind, ref, expected, actual) => {
    anomalyCount++;
    if (anomalies.length < MAX_ANOMALIES)
      anomalies.push({ kind, ref, expected, ...(actual === undefined ? {} : { actual }) });
  };
  const tradeRows = parseBill(trade.text).rows.filter((r) => pick(r, '商户订单号'));
  const refundRows = parseBill(refund.text).rows.filter((r) => pick(r, '商户退款单号'));
  const totals = {
    wxPaid: 0,
    wxRefund: 0,
    wxFee: 0,
    localPaid: 0,
    localRefund: 0,
    tradeRows: tradeRows.length,
    refundRows: refundRows.length,
  };
  const payIds = [...new Set([...tradeRows, ...refundRows].map((r) => pick(r, '商户订单号')))];
  const payments = await docsByIds('payments', payIds);
  const seenPay = new Set();
  const seenRefund = new Set();
  for (const row of tradeRows) {
    const no = pick(row, '商户订单号');
    const amount = toFen(pick(row, '订单金额', '应结订单金额', '总金额'));
    totals.wxPaid += amount || 0;
    totals.wxFee += toFen(pick(row, '手续费')) || 0;
    seenPay.add(no);
    const p = payments.get(no);
    if (!p) add('wx_payment_missing_local', no, amount);
    else if (p.status !== 'paid') add('wx_paid_local_unpaid', no, amount, p.status);
    else if (amount !== p.amount) add('wx_payment_amount_mismatch', no, p.amount, amount);
  }
  const index = await refundIndex(payments);
  for (const row of refundRows) {
    const no = pick(row, '商户退款单号');
    const amount = toFen(pick(row, '申请退款金额', '退款金额'));
    const state = String(pick(row, '退款状态') || 'SUCCESS').toUpperCase();
    totals.wxRefund += amount || 0;
    seenRefund.add(no);
    const found = refundRowAnomaly(index.get(no), no, amount, state);
    if (found) add(...found);
  }
  const earlier = earlierRefundBills(start);
  const { carry, truncated } = await checkLocal(range, seenPay, seenRefund, totals, date, earlier);
  // 前一天没对上的，今天的账单里也没有：报出（退款再到申请日起的账单里找一次，前一轮下载失败时不误报）
  for (const c of prevCarry || []) {
    const found =
      c.kind === 'local_payment_missing_in_wx'
        ? seenPay.has(c.no)
        : seenRefund.has(c.no) || (await earlier.has(c.no, c.submittedAt)) === true;
    if (!found) add(c.kind, c.ref || c.no, c.amount);
  }
  // 评审4 P3-1：记下账单文本在返回里的键名，供 0.01 元演练核对真实返回格式。
  return {
    anomalies,
    anomalyCount,
    carry,
    totals,
    truncated,
    billKeys: { trade: trade.key || '', refund: refund.key || '' },
  };
}
/**
 * 评审4 P2-2：微信退款账单按「发起退款成功时间」（申请日）归日，不是退款到账时间。本地按到账日取出的退款，
 * 当天账单里没有时，到申请日（allocation.submittedAt 所在北京日）起、到前一天为止的退款账单里查找（最多回看 LOOKBACK_DAYS 天，
 * 每轮最多下载 LOOKBACK_DOWNLOADS 份，同一天只下载一次）。has() 返回 true=找到、false=确认没有、null=没能确认（下载失败或超出额度）。
 */
const LOOKBACK_DAYS = 7;
const LOOKBACK_DOWNLOADS = 5;
function earlierRefundBills(start) {
  const cache = new Map();
  let downloads = 0;
  async function bill(day) {
    if (cache.has(day)) return cache.get(day);
    if (downloads >= LOOKBACK_DOWNLOADS) return null;
    downloads++;
    let set = null;
    try {
      const r = await pay.downloadBill({ billDate: day, billType: 'REFUND' });
      if (!r.unsupported)
        set = new Set(
          parseBill(r.text)
            .rows.map((row) => pick(row, '商户退款单号'))
            .filter(Boolean),
        );
    } catch (e) {
      set = null;
    }
    cache.set(day, set);
    return set;
  }
  async function has(no, submittedAt) {
    if (!submittedAt) return false;
    const from = Math.max(cnDayStart(submittedAt), start - LOOKBACK_DAYS * DAY_MS);
    let unsure = false;
    for (let d = from; d < start; d += DAY_MS) {
      const set = await bill(cnDate(d));
      if (set === null) unsure = true;
      else if (set.has(no)) return true;
    }
    return unsure ? null : false;
  }
  return { has, downloads: () => downloads };
}
/** 本地这一天的收款与退款是否出现在当天微信账单（退款另查申请日起的账单）；没出现的留到次日账单复查（carry）。 */
async function checkLocal(range, seenPay, seenRefund, totals, date, earlier) {
  const local = await localRecords(range);
  const carry = [];
  for (const p of local.payments) {
    totals.localPaid += p.amount;
    if (!seenPay.has(p._id))
      carry.push({ kind: 'local_payment_missing_in_wx', no: p._id, amount: p.amount, day: date });
  }
  for (const a of local.allocations) {
    totals.localRefund += a.amount;
    if (seenRefund.has(a.refundNo)) continue;
    if ((await earlier.has(a.refundNo, a.submittedAt)) === true) {
      totals.refundsInEarlierBill = (totals.refundsInEarlierBill || 0) + 1;
      continue;
    }
    carry.push({
      kind: 'local_refund_missing_in_wx',
      no: a.refundNo,
      ref: a.refundId,
      amount: a.amount,
      day: date,
      submittedAt: a.submittedAt || 0,
    });
  }
  return { carry, truncated: local.truncated };
}

/** 核对指定一天（day 为当天任意时刻，默认昨天）。scheduled=true 时结果写 counters/wechat-bill 并推进定时进度；
 * 手动核对（评审3 P3-3）结果另存 counters/wechat-bill-manual，只把该天差异数写进 recent（首页近 7 天告警），
 * 不改定时进度的 carry/carryDay、状态、失败次数与重试时间，避免盖住定时失败或丢掉前一天待复查的单。 */
async function wechatBillReconcile({ day, scheduled = false } = {}) {
  const start = day ? cnDayStart(Number(day)) : cnDayStart() - DAY_MS;
  const prev = (await getDoc('counters', COUNTER)) || {};
  const base = { day: cnDate(start), from: start, at: now(), ...(scheduled ? {} : { manual: true }) };
  if (pay.isMock() || !shop.MCH_ID) {
    const out = { ...base, status: 'skipped', reason: '未开通正式微信支付（模拟或未填商户号），不需要核对微信对账单' };
    if (!scheduled) return saveManual(out);
    const { _id, ...rest } = prev;
    await C('counters')
      .doc(COUNTER)
      .set({ data: { ...rest, ...out } });
    return out;
  }
  let r;
  try {
    r = await reconcileDay(start, await carryFor(start, prev, scheduled));
  } catch (e) {
    r = { error: String((e && e.message) || '下载或解析失败').slice(0, 160), summary: e && e.data && e.data.summary };
  }
  if (r.unsupported || r.error) {
    const error = r.unsupported ? '云支付没有下载对账单接口' : r.error;
    const status = r.unsupported ? 'unavailable' : 'error';
    await logError(
      'wechat-bill',
      base.day,
      { code: status.toUpperCase(), message: error },
      r.summary ? { returnFields: String(r.summary.keys || '').slice(0, 300) } : undefined,
    );
    if (!scheduled) return saveManual({ ...base, status, error });
    const fails = (prev.fails || 0) + 1;
    const out = { ...base, status, error, fails, nextCheckAt: now() + RETRY_MS[Math.min(fails, RETRY_MS.length) - 1] };
    const { _id, ...rest } = prev;
    await C('counters')
      .doc(COUNTER)
      .set({ data: { ...rest, ...out } });
    return out;
  }
  if (r.anomalyCount)
    await logError('wechat-bill', base.day, { code: 'ANOMALY', message: r.anomalyCount + ' 项微信对账单差异' });
  const recent = recentWith(prev.recent, base.day, r.anomalyCount);
  const result = {
    ...base,
    status: 'done',
    error: '',
    anomalyCount: r.anomalyCount,
    anomalies: r.anomalies,
    totals: r.totals,
    truncated: r.truncated,
    billKeys: r.billKeys,
    carry: r.carry.slice(0, 200),
    carryDay: base.day,
  };
  if (!scheduled) {
    // 手动：只更新该天差异数；其余定时字段原样保留（文档不存在时也只建 recent）
    const { _id, ...rest } = prev;
    await C('counters')
      .doc(COUNTER)
      .set({ data: { ...rest, recent } });
    return saveManual(result);
  }
  const out = { ...result, fails: 0, nextCheckAt: 0, recent, lastDoneFrom: Math.max(prev.lastDoneFrom || 0, start) };
  await C('counters').doc(COUNTER).set({ data: out });
  return out;
}
/** 前一天留下的「本地有、账单暂未见」只在核对紧接着的下一天时复查；手动核对时定时进度没有就用上次手动的。 */
async function carryFor(start, prev, scheduled) {
  const want = cnDate(start - DAY_MS);
  if (prev.carryDay === want) return prev.carry || [];
  if (scheduled) return [];
  const m = await getDoc('counters', MANUAL_COUNTER);
  return m && m.carryDay === want ? m.carry || [] : [];
}
function recentWith(old, day, count) {
  const recent = { ...(old || {}) };
  if (count) recent[day] = count;
  else delete recent[day];
  const keep = cnDate(cnDayStart() - CATCH_UP_DAYS * DAY_MS);
  Object.keys(recent).forEach((d) => {
    if (d < keep) delete recent[d];
  });
  return recent;
}
async function saveManual(out) {
  await C('counters').doc(MANUAL_COUNTER).set({ data: out });
  return out;
}

/** 定时维护：正式收款时，每天 10 点后从上次完成的下一天补跑到昨天（最多 7 天），每轮最多一天；失败按退避重试。 */
async function maintain({ hasTime } = {}) {
  if (pay.isMock() || !shop.MCH_ID) return null;
  const c = await getDoc('counters', COUNTER);
  if (c && c.nextCheckAt && c.nextCheckAt > now()) return null;
  const yesterday = cnDayStart() - DAY_MS;
  let next = c && c.lastDoneFrom ? c.lastDoneFrom + DAY_MS : yesterday;
  next = Math.max(next, yesterday - (CATCH_UP_DAYS - 1) * DAY_MS);
  if (next > yesterday || (next === yesterday && cnHM() < READY_HM)) return null;
  if (hasTime && !hasTime()) return null;
  const r = await wechatBillReconcile({ day: next + 3600e3, scheduled: true });
  return { day: r.day, status: r.status, anomalies: r.anomalyCount || 0 };
}

/** 首页告警：近 7 天对账单差异合计；正式收款时下载失败或接口不可用。 */
async function alert() {
  const c = await getDoc('counters', COUNTER);
  if (!c || pay.isMock() || !shop.MCH_ID) return { wechatBillAnomalies: 0, wechatBillStatus: c ? c.status : '' };
  const anomalies = Object.values(c.recent || {}).reduce((s, n) => s + n, 0);
  // 评审3 P2-4：云支付没有下载接口（unavailable）是环境能力缺失，降级为提示，不作为待处理告警；下载报错（error）仍告警。
  return {
    wechatBillAnomalies: anomalies,
    wechatBillStatus: c.status,
    wechatBillDay: c.day,
    wechatBillError: c.status === 'error' ? c.error : '',
    wechatBillUnsupported: c.status === 'unavailable',
  };
}

module.exports = { toFen, parseBill, wechatBillReconcile, maintain, alert, COUNTER, MANUAL_COUNTER };
