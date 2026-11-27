// 付款、储值、退款及追加式流水。外部微信调用不放进数据库事务。
// 对外入口（fix/eng4，评审4-code P2-3/P2-5）：实现按职责拆在 lib/finance/ 下，这里只汇总导出，导出名与函数对象与拆分前完全相同。
//   base            纯函数与常量（单号、金额、幂等号、截止时间与退避、付款/退款分配状态）
//   staff-limits    店员退款限额
//   wallet          储值余额、追加流水、净消费与会员等级
//   views           付款/流水/退款/充值单公开字段、订单资金信息
//   payment-docs    付款单建立（含旧订单补建）
//   refund-engine   退款执行（预留、逐笔原路退、查单换号、租约、落账返库）与晚到付款退回
//   payments        付款入账、查单核验、关单、未付款结算与超时取消、发起付款
//   topups          会员充值
//   refunds         订单退款、退款返库、充值本金退款、失败退款结案
//   shipping-refunds 合包邮费退款批次
//   ledger          资金流水查询、余额调整
//   reconcile       每日余额对账、逐笔资金核对、微信对账单
//   alerts          首页资金告警
//   maintenance     资金维护定时子任务
//   orphan-refunds  结案后微信仍成功（撤销后/线下已退后/旧号）的补记、低频复查与店主结案（评审5）
// 依赖方向单向（base ← staff-limits/wallet/payment-docs ← refund-engine ← payments/refunds/shipping-refunds ← maintenance），
// 订单库存与改单生效分别在下层 lib/stock.js、lib/change-commit.js，finance 不再反向 require orders/changes，没有循环依赖。
const { requireAdmin, requireOwner, isOwner: isOwnerOperator } = require('./auth');
const base = require('./finance/base');
const staffLimits = require('./finance/staff-limits');
const wallet = require('./finance/wallet');
const views = require('./finance/views');
const paymentDocs = require('./finance/payment-docs');
const refundEngine = require('./finance/refund-engine');
const payments = require('./finance/payments');
const topups = require('./finance/topups');
const refunds = require('./finance/refunds');
const shippingRefunds = require('./finance/shipping-refunds');
const ledger = require('./finance/ledger');
const reconcile = require('./finance/reconcile');
const alerts = require('./finance/alerts');
const maintenance = require('./finance/maintenance');
const orphanRefunds = require('./finance/orphan-refunds');

module.exports = {
  wechatBillReconcile: reconcile.wechatBillReconcile,
  newId: base.newId,
  read: base.read,
  money: base.money,
  operationId: base.operationId,
  requireAdmin,
  requireOwner,
  isOwnerOperator,
  assertRefundAllowed: staffLimits.assertRefundAllowed,
  chargeStaffRefund: staffLimits.chargeStaffRefund,
  releaseStaffCharge: staffLimits.releaseStaffCharge,
  ledger: wallet.ledger,
  userIn: wallet.userIn,
  saveUser: wallet.saveUser,
  isLivePayment: base.isLivePayment,
  paymentMayExist: base.paymentMayExist,
  initiatedSince: base.initiatedSince,
  closeWechatPayment: payments.closeWechatPayment,
  settleUnpaidOrder: payments.settleUnpaidOrder,
  expireUnpaidOrders: payments.expireUnpaidOrders,
  publicLedgerRow: views.publicLedgerRow,
  publicRefund: views.publicRefund,
  changeConsumption: wallet.changeConsumption,
  ensurePayment: paymentDocs.ensurePayment,
  ensureLegacyPayment: paymentDocs.ensureLegacyPayment,
  markPaymentPaid: payments.markPaymentPaid,
  verifyPayment: payments.verifyPayment,
  verifyPaymentForClient: payments.verifyPaymentForClient,
  payRecord: payments.payRecord,
  payOrder: payments.payOrder,
  wallet: topups.wallet,
  createTopup: topups.createTopup,
  payTopup: topups.payTopup,
  confirmTopup: topups.confirmTopup,
  reserveRefund: refundEngine.reserveRefund,
  processRefund: refundEngine.processRefund,
  refundOrder: refunds.refundOrder,
  returnRefundStock: refunds.returnRefundStock,
  resolveRefund: refunds.resolveRefund,
  refundIssues: refunds.refundIssues,
  resolveOrphanRefund: orphanRefunds.resolveOrphanRefund,
  checkRefundWatch: orphanRefunds.checkRefundWatch,
  refundTopup: refunds.refundTopup,
  financeLedger: ledger.financeLedger,
  adjustBalance: ledger.adjustBalance,
  walletReconcile: reconcile.walletReconcile,
  fundsReconcile: reconcile.fundsReconcile,
  fundsAlerts: alerts.fundsAlerts,
  orderFinance: views.orderFinance,
  maintenance: maintenance.maintenance,
  hasStarted: refunds.hasStarted,
  publicPayment: views.publicPayment,
  refundMergedShipping: shippingRefunds.refundMergedShipping,
  shippingRefundBatch: shippingRefunds.shippingRefundBatch,
  processShippingRefundBatch: shippingRefunds.processShippingRefundBatch,
  backoff: base.backoff,
  latePaymentLedger: wallet.latePaymentLedger,
  refundLatePayment: refundEngine.refundLatePayment,
  completeAllocation: refundEngine.completeAllocation,
  finishRefund: refundEngine.finishRefund,
}; // latePaymentLedger、refundLatePayment、completeAllocation、finishRefund 供 payment-issues 店主结案复用（评审3 P2-3）
