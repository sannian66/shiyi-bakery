// 评审3 P2-2：资金异常主动提醒。定时维护每轮算一次首页资金告警，发现「新增」的异常就用订阅消息推给店主。
// 幂等：按告警种类记水位（已推送时的数量），数量超过水位才算新增；同一种类每天（北京时间）至多推一次；数量回落时水位跟着降，
// 之后再变多会重新提醒。推送状态写 counters/funds-alert-push（最近 10 次历史）。没配模板时降级：只记录、不推送，首页照常显示。
// 依赖 finance（只读告警）、notify、auth、common；不被它们反向依赖。
const { C, now, cnDate, getDoc, logError } = require('./common');
const finance = require('./finance');
const notify = require('./notify');
const auth = require('./auth');

const COUNTER = 'funds-alert-push';
const RETRY_MS = 60 * 60e3; // 发送失败 1 小时后再试
const MAX_FAILS_PER_DAY = 3; // 同一天连续失败 3 次就不再试，次日再提醒
const HISTORY = 10;
// 推送覆盖的告警种类（fundsAlerts 的字段）及标题；值为数量，字符串类（下载失败原因）按 1 计。
const KINDS = {
  failedRefunds: '退款失败待结案',
  attentionRefunds: '退款多次未成功',
  stuckRefunds: '退款长时间未完成',
  lateRefunds: '晚到付款待退回',
  verifyErrors: '付款核验不一致',
  payerReview: '付款人待核实',
  unsettledPayments: '微信付款超时未核对',
  stuckChanges: '改单补款已付未生效',
  balanceHeld: '余额已扣未落账',
  expireStuck: '超时订单取消失败',
  reconcileAnomalies: '资金核对差异',
  wechatBillAnomalies: '微信对账单差异',
  wechatBillError: '微信对账单未能核对',
  walletDifferences: '余额与流水不一致',
  mockSuspicious: '疑似正式环境在模拟收款',
  orphanRefunds: '已撤销退款微信仍成功',
  callbackMissing: '支付回调未送达',
};
function countsOf(alerts) {
  const out = {};
  for (const k of Object.keys(KINDS)) {
    const v = alerts[k];
    out[k] = typeof v === 'number' ? v : v ? 1 : 0;
  }
  return out;
}
/** 比较水位，返回 { fresh: 新增种类, kinds: 更新后的水位（回落已降） }。 */
function diff(counts, prevKinds, today) {
  const kinds = {};
  const fresh = [];
  for (const [k, n] of Object.entries(counts)) {
    const prev = prevKinds[k] || { pushed: 0, day: '' };
    const next = { pushed: Math.min(prev.pushed || 0, n), day: prev.day || '' };
    if (n > next.pushed && next.day !== today) fresh.push(k);
    kinds[k] = next;
  }
  return { fresh, kinds };
}
async function ownerOpenid() {
  const owner = auth.ownerIn(await auth.admins());
  return owner ? owner._id : '';
}
function message(alerts, fresh, counts) {
  const first = (alerts.items && alerts.items[0]) || KINDS[fresh[0]];
  return {
    title: '资金异常：' + fresh.map((k) => KINDS[k]).join('、'),
    summary: first,
    count: String(alerts.count || fresh.length),
    time: notify.cnTime(now()),
    tip: '请打开后台资金页处理',
    kinds: fresh.map((k) => KINDS[k] + ' ' + counts[k]).join('；'),
  };
}

/** 定时维护调用：有新增资金异常就推给店主。返回本轮结果摘要（无新增时 null）。 */
async function maintain() {
  const alerts = await finance.fundsAlerts();
  const counts = countsOf(alerts);
  const state = (await getDoc('counters', COUNTER)) || {};
  const today = cnDate();
  const { fresh, kinds } = diff(counts, state.kinds || {}, today);
  const base = {
    kinds,
    counts,
    checkedAt: now(),
    history: state.history || [],
    lastPush: state.lastPush || null,
    nextTryAt: state.nextTryAt || 0,
    failDay: state.failDay || '',
    fails: state.fails || 0,
  };
  if (!fresh.length || base.nextTryAt > now()) {
    await C('counters').doc(COUNTER).set({ data: base });
    return fresh.length ? { pending: fresh.length, retryAt: base.nextTryAt } : null;
  }
  const msg = message(alerts, fresh, counts);
  const r = await notify.sendTo('fundsAlert', await ownerOpenid(), msg, 'admin/finance/finance');
  const status = r.sent ? 'sent' : r.skipped || 'failed';
  const fails = status === 'failed' ? (base.failDay === today ? base.fails : 0) + 1 : 0;
  // 已推送、没配模板（降级只记录）或今天失败次数用完：按已提醒记水位与日期，不再每轮重复；发送失败则 1 小时后重试。
  if (status !== 'failed' || fails >= MAX_FAILS_PER_DAY)
    fresh.forEach((k) => {
      kinds[k] = { pushed: counts[k], day: today };
    });
  const lastPush = {
    at: now(),
    status,
    kinds: fresh,
    text: msg.title.slice(0, 80),
    error: r.error || '',
    errCode: r.errCode || '',
  };
  await C('counters')
    .doc(COUNTER)
    .set({
      data: {
        ...base,
        kinds,
        lastPush,
        history: [lastPush, ...base.history].slice(0, HISTORY),
        nextTryAt: status === 'failed' && fails < MAX_FAILS_PER_DAY ? now() + RETRY_MS : 0,
        failDay: status === 'failed' ? today : '',
        fails,
      },
    });
  if (status === 'failed')
    await logError('funds-alert-push', today, {
      code: String(r.errCode || 'SEND_FAIL'),
      message: r.error || '发送失败',
    });
  return { status, kinds: fresh };
}

/** 后台首页显示最近一次推送状态（店主）。 */
async function pushStatus() {
  const s = await getDoc('counters', COUNTER);
  return { enabled: notify.enabled('fundsAlert'), lastPush: (s && s.lastPush) || null };
}

module.exports = { maintain, pushStatus, countsOf, diff, KINDS, COUNTER };
