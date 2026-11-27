// 资金告警：汇总对账异常、失败退款、卡住的付款、回调缺失等，供后台首页逐条提醒。
const { C, _, now, getDoc } = require('../common');
const pay = require('../pay');
const wxbill = require('../wxbill');
const { SWEEP_ALERT_MS } = require('./base');
/** 首页资金告警（后端字段，前端只显示一条告警条）：需要处理的退款、长时间未完成、晚到待退、查单不一致、对账异常。 */
/** 逐笔核对告警：近 7 天各天异常数合计（旧计数器没有 recent 时用最近一次结果）。 */
function reconcileAlert(recon) {
  if (!recon) return { reconcileDay: '', reconcileAnomalies: 0 };
  const recent = recon.recent || (recon.anomalyCount ? { [recon.day]: recon.anomalyCount } : {});
  const days = Object.keys(recent).sort();
  const total = days.reduce((sum, d) => sum + recent[d], 0);
  return {
    reconcileDay: days.length > 1 ? days[0] + ' 至 ' + days[days.length - 1] : days[0] || recon.day || '',
    reconcileAnomalies: total,
  };
}
/** 首页资金告警文案：按轻重排序，每类一条。 */
function alertParts(alerts) {
  const parts = [];
  if (alerts.mockSuspicious)
    parts.push(
      '当前环境正在模拟收款（顾客付款不扣钱）且环境 ID 不像测试环境，若是正式环境请立即从 MOCK_ENVS 删除并填写商户号',
    );
  if (alerts.stuckChanges)
    parts.push(
      alerts.stuckChanges +
        ' 笔改单补款已付但改单未生效（含差价已退的改单，订单仍锁定），请到资金页「未生效的改单」结案',
    );
  if (alerts.balanceHeld) parts.push(alerts.balanceHeld + ' 笔余额已扣但订单未落账');
  if (alerts.expireStuck)
    parts.push(
      alerts.expireStuck + ' 笔超时订单多次取消失败（库存仍占用，可能已付款），请到资金页「需要核实的付款」结案',
    );
  if (alerts.unsettledPayments)
    parts.push(alerts.unsettledPayments + ' 笔已发起微信付款超时未核对（可能已收款未入账）');
  if (alerts.orphanRefunds)
    parts.push(
      alerts.orphanRefunds +
        ' 笔退款结案后微信仍退款成功（撤销后成功或双退，已自动补记流水与订单退款），请到商户平台核对后在资金页结案',
    );
  if (alerts.callbackMissing)
    parts.push(
      '近 24 小时 ' +
        alerts.callbackMissing +
        ' 笔微信付款已入账但没收到支付回调（顾客付完直接关小程序时会晚入账），请按上线指南检查 payNotify 云函数与 INTERNAL_KEY',
    );
  if (alerts.failedRefunds) parts.push(alerts.failedRefunds + ' 笔退款失败待结案');
  if (alerts.attentionRefunds + alerts.stuckRefunds)
    parts.push(Math.max(alerts.attentionRefunds, alerts.stuckRefunds) + ' 笔退款长时间未完成');
  if (alerts.lateRefunds) parts.push(alerts.lateRefunds + ' 笔晚到付款待退回');
  if (alerts.verifyErrors)
    parts.push(alerts.verifyErrors + ' 笔付款金额或付款人不一致，请到资金页「需要核实的付款」结案');
  if (alerts.payerReview)
    parts.push(alerts.payerReview + ' 笔付款已入账但付款人待核实，请到资金页「需要核实的付款」确认');
  if (alerts.wechatBillError)
    parts.push(
      '微信对账单 ' +
        alerts.wechatBillDay +
        ' 未能自动核对（' +
        alerts.wechatBillError +
        '），请到微信支付商户平台下载对账单核对',
    );
  if (alerts.wechatBillAnomalies) parts.push('微信对账单核对 ' + alerts.wechatBillAnomalies + ' 项差异');
  if (alerts.reconcileAnomalies) parts.push(alerts.reconcileDay + ' 对账 ' + alerts.reconcileAnomalies + ' 项差异');
  if (alerts.walletDifferences) parts.push(alerts.walletDifferences + ' 位顾客余额与流水不一致');
  if (alerts.legacyBalances) parts.push(alerts.legacyBalances + ' 位顾客有旧格式余额待核对');
  return parts;
}
const CALLBACK_GRACE_MS = 10 * 60e3;
/** 评审4 P2-1：近 24 小时已入账（付款 10 分钟以上）的正式微信付款里，没收到过支付回调的笔数（只算新版发起、带 wxOrderParams 的付款）。 */
function callbackMissingCount(t) {
  return C('payments')
    .where(
      _.and([
        { status: 'paid' },
        { paidAt: _.gte(t - 24 * 3600e3) },
        { paidAt: _.lt(t - CALLBACK_GRACE_MS) },
        { environment: 'live' },
        { wxOrderParams: _.exists(true) },
        { notifiedAt: _.exists(false) },
      ]),
    )
    .count();
}
async function fundsAlerts() {
  const t = now();
  const [
    failed,
    attention,
    stuck,
    late,
    verify,
    recon,
    wallet,
    unsettled,
    paidChanges,
    held,
    expireStuck,
    bill,
    review,
    orphan,
    noCallback,
  ] = await Promise.all([
    C('refunds').where({ status: 'failed' }).count(),
    C('refunds').where({ status: 'processing', needsAttention: true }).count(),
    C('refunds')
      .where({ status: 'processing', createdAt: _.lt(t - 6 * 3600e3) })
      .count(),
    C('payments')
      .where({ automaticRefundRequired: true, createdAt: _.lt(t - 3600e3) })
      .count(),
    C('payments')
      .where({ verifyErrorAt: _.gt(0), status: _.neq('paid') })
      .count(),
    getDoc('counters', 'funds-reconcile'),
    getDoc('counters', 'wallet-reconcile'),
    // R2 P2-1：已发起微信支付、过期 30 分钟仍没核对（查单关单一直失败）的付款：钱可能已到商户号却没入账。
    C('payments')
      .where(
        _.and([
          { status: 'unpaid' },
          { environment: 'live' },
          { expireAt: _.lt(t - SWEEP_ALERT_MS) },
          { sweptAt: _.exists(false) },
          _.or([{ initiatedAt: _.gt(0) }, { initiatingAt: _.gt(0) }]),
        ]),
      )
      .count(),
    // R2 P2-3：「已收钱但卡住」：改单补款已付超过 30 分钟仍未生效、余额已扣 10 分钟仍未落账、超时取消连续失败 3 次以上。
    C('order_changes')
      .where({ status: _.in(['paid', 'ready', 'refunded']), createdAt: _.lt(t - 30 * 60e3) })
      .count(),
    C('payments')
      .where(
        _.and([
          { status: 'balance_reserved' },
          _.or([
            { reservedAt: _.lt(t - 10 * 60e3) },
            _.and([{ reservedAt: _.exists(false) }, { createdAt: _.lt(t - 10 * 60e3) }]),
          ]),
        ]),
      )
      .count(),
    C('orders')
      .where({ status: 'unpaid', expireCheckFails: _.gte(3) })
      .count(),
    wxbill.alert(),
    C('payments').where({ status: 'paid', reviewRequired: true }).count(),
    C('refunds')
      .where({ wechatSuccessAfterClose: _.gt(0) })
      .count(),
    callbackMissingCount(t),
  ]);
  const alerts = {
    failedRefunds: failed.total,
    attentionRefunds: attention.total,
    stuckRefunds: stuck.total,
    lateRefunds: late.total,
    verifyErrors: verify.total,
    ...reconcileAlert(recon),
    walletDifferences: (wallet && (wallet.differences || []).length) || 0,
    legacyBalances: (wallet && (wallet.legacy || []).length) || 0,
    unsettledPayments: unsettled.total,
    stuckChanges: paidChanges.total,
    balanceHeld: held.total,
    expireStuck: expireStuck.total,
    ...bill,
    payerReview: review.total,
    orphanRefunds: orphan.total,
    callbackMissing: noCallback.total,
  };
  // R2 P3-9：正在模拟收款、且环境 ID 不像测试环境（只靠 settings/secret 确认）时作为资金告警，提醒店主确认不是正式环境。
  alerts.mockPay = pay.isMock();
  alerts.mockSuspicious = alerts.mockPay && !pay.mockEnvLooksTest();
  const parts = alertParts(alerts);
  const notices = alerts.wechatBillUnsupported
    ? ['云支付没有提供对账单下载接口，已降级为定时重试；请每周到微信支付商户平台下载对账单核对']
    : [];
  return { ...alerts, count: parts.length, items: parts, text: parts.join('；'), notices };
}

module.exports = { fundsAlerts };
