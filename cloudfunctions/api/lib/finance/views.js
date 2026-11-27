// 资金对外视图：付款/流水/退款/充值单的公开字段，以及订单详情的资金信息 orderFinance。
const { C, getDoc } = require('../common');
const changeCommit = require('../change-commit');
function publicPayment(p) {
  return {
    _id: p._id,
    paymentNo: p.paymentNo,
    purpose: p.purpose,
    amount: p.amount,
    method: p.method,
    status: p.status,
    paidAt: p.paidAt || 0,
    refundedAmount: p.refundedAmount || 0,
  };
}
// 评审6-sec P3-1：店主填写的结案说明、调整原因只存流水 internalNote（店主资金页 financeLedger 显示），
// 顾客侧流水 note 用固定文案；旧数据的 note 可能含店主原文，按类型一律换成固定文案。
const CUSTOMER_NOTE = Object.freeze({
  adjustment: '余额调整',
  payment_resolution: '付款已核实',
  offline_refund: '线下已退款',
  late_resolution: '付款已核实入账',
});
function publicLedgerNote(r) {
  if (r.type === 'adjustment') return CUSTOMER_NOTE.adjustment;
  if (r.type === 'payment_resolution') return CUSTOMER_NOTE.payment_resolution;
  if (r.offline) return CUSTOMER_NOTE.offline_refund;
  if (/^店主结案/.test(r.note || '')) return CUSTOMER_NOTE.late_resolution;
  return r.note || '';
}
// 顾客侧只返回白名单字段，不带店员/店主 openid（operator 等）与 internalNote。
function publicLedgerRow(r) {
  return {
    _id: r._id,
    type: r.type,
    amount: r.amount || 0,
    walletDelta: r.walletDelta || 0,
    balanceDelta: r.balanceDelta || r.walletDelta || 0,
    note: publicLedgerNote(r),
    createdAt: r.createdAt,
    orderId: r.orderId || '',
    topupId: r.topupId || '',
    paymentMethod: r.paymentMethod || '',
    mock: !!r.mock,
  };
}
function publicRefund(r) {
  return {
    _id: r._id,
    status: r.status,
    purpose: r.purpose || '',
    amount: r.amount,
    goodsAmount: r.goodsAmount || 0,
    shippingAmount: r.shippingAmount || 0,
    orderId: r.orderId || '',
    topupId: r.topupId || '',
    changeId: r.changeId || '',
    reason: r.reason || '',
    requiresReturn: !!r.requiresReturn,
    stockReturned: !!r.stockReturned,
    stockReturnError: r.stockReturnError || '',
    items: (r.items || []).map((l) => ({
      lineId: l.lineId,
      productId: l.productId,
      skuId: l.skuId,
      qty: l.qty,
      amount: l.amount,
      returnedQty: l.returnedQty || 0,
    })),
    error: r.error || '',
    errCode: (r.lastError && r.lastError.code) || '',
    needsAttention: !!r.needsAttention,
    checkFails: r.checkFails || 0,
    nextCheckAt: r.nextCheckAt || 0,
    failedAt: r.failedAt || 0,
    resolution: r.resolution || '',
    resolutionNote: r.resolutionNote || '',
    // 评审5 P2-2：结案后微信仍成功的补记（已记流水与订单累计退款）及店主核对结案
    wechatSuccessAfterClose: r.wechatSuccessAfterClose || 0,
    extraRefunds: (r.extraRefunds || []).map((x) => ({ amount: x.amount, kind: x.kind, foundAt: x.foundAt })),
    walletRecoverPending: !!r.walletRecoverPending,
    orphanResolvedAt: r.orphanResolvedAt || 0,
    orphanResolutionNote: r.orphanResolutionNote || '',
    createdAt: r.createdAt,
    finishedAt: r.finishedAt || 0,
  };
}
function publicTopup(t) {
  return {
    _id: t._id,
    amount: t.amount,
    status: t.status,
    mock: !!t.mock,
    consumedAmount: t.consumedAmount || 0,
    refundedAmount: t.refundedAmount || 0,
    pendingRefundAmount: t.pendingRefundAmount || 0,
    createdAt: t.createdAt,
    paidAt: t.paidAt || 0,
    expireAt: t.expireAt || 0,
  };
}
async function orderFinance(o) {
  const [payments, refunds] = await Promise.all([
    C('payments').where({ orderId: o._id }).get(),
    C('refunds').where({ orderId: o._id }).get(),
  ]);
  const c = o.pendingChangeId ? await getDoc('order_changes', o.pendingChangeId) : null;
  return {
    paymentRecords: payments.data.map(publicPayment),
    refunds: refunds.data.map(publicRefund),
    pendingChange: c ? changeCommit.publicChange(c) : null,
  };
}

module.exports = { CUSTOMER_NOTE, publicPayment, publicLedgerRow, publicRefund, publicTopup, orderFinance };
