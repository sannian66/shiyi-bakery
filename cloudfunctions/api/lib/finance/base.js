// 资金模块共用的纯函数与常量：单号、金额与幂等号、截止时间与退避、付款记录状态判断、退款分配状态。只依赖 common / pay，不依赖其他 finance 子模块。
const crypto = require('crypto');
const { _, bad, now, txGet, str } = require('../common');
const pay = require('../pay');
const newId = (prefix) => prefix + now().toString(36) + crypto.randomBytes(6).toString('hex');
// 只把「文档不存在」当 null；读失败（网络、限流）让事务整体失败，避免把空档案写回覆盖用户。
const read = (tx, coll, id) => txGet(tx, coll, id);
const timeLeft = (deadline) => !deadline || now() < deadline;
// RO2：开始一项可能调用微信的工作前，剩余时间必须够它的最坏耗时（每次支付接口有 PAY_TIMEOUT_MS 显式超时）。
const hasTime = (deadline, ms) => !deadline || deadline - now() >= ms;
const WECHAT_STEP_MS = () => pay.PAY_TIMEOUT_MS || 8e3;
const REFUND_RESERVE_MS = () => 3 * WECHAT_STEP_MS() + 3e3; // 查退款 + 申请退款 + 复查
// 维护队列退避（RM2/RC8）：第 1 次失败下一轮（约 2 分钟后）再查，之后 2、4、8… 分钟，最长 6 小时；连续失败 5 次标记需要关注。
const RETRY_BASE_MS = 2 * 60e3;
const RETRY_MAX_MS = 6 * 3600e3;
const ATTENTION_FAILS = 5;
const backoff = (fails) => (fails <= 1 ? 0 : Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (fails - 2)));
const due = (t) => _.or([{ nextCheckAt: _.exists(false) }, { nextCheckAt: _.lte(t) }]);
// 付款记录自身的环境决定是否走微信查单/关单，不跟当前全局模拟开关变化。
const isLivePayment = (p) => !!p && (p.environment ? p.environment === 'live' : !p.mock && p.transactionId !== 'MOCK');
/** 事务里读到的付款记录在事务外读取之后才被发起微信支付（R2 P3-1）：取消/撤销必须先重新查单关单。 */
const initiatedSince = (seen, p) =>
  !seen && isLivePayment(p) && (p.method || 'wechat') === 'wechat' && !!(p.initiatedAt || p.initiatingAt);
const paymentMayExist = (p) =>
  isLivePayment(p) && (p.method || 'wechat') === 'wechat' && !!(p.initiatedAt || p.initiatingAt);
const money = (v, allowZero = false) => {
  if (!Number.isSafeInteger(Number(v)) || Number(v) < (allowZero ? 0 : 1)) bad('金额必须为有效的分');
  return Number(v);
};
const operationId = (kind, openid, target, requestId) =>
  requestId
    ? kind +
      crypto
        .createHash('sha256')
        .update([openid, target, str(requestId, 100)].join(':'))
        .digest('hex')
        .slice(0, 28)
    : newId(kind);
const yuan = (fen) => '¥' + fen / 100;
/**
 * 晚到付款原路退回的退款单号（资金幂等键，评审5 P2-3）：'L' + sha256(付款记录 _id) 前 28 位十六进制。
 * refund-engine 用它建退款单，maintenance、payment-issues、wxbill 用它查找与对账；只能在这里改，改了旧单就查不到。
 */
const lateRefundNo = (paymentId) =>
  'L' + crypto.createHash('sha256').update(String(paymentId)).digest('hex').slice(0, 28);
/**
 * 评审3 P2-4：付款人核对。返回 ''（一致）、false（明确不一致：sub_openid 与下单人不同）或待核实原因（字符串）：
 * 查单没有付款人，或只有 openid 且对不上（服务商模式下可能是服务商 appid 的 openid）。
 */
function payerReview(q, p) {
  if (q.openid && q.openid === p.openid) return '';
  if (q.payerField === 'sub_openid') return false;
  return q.openid
    ? '微信查单只有 openid 且与下单人不同（可能是服务商 openid），待核实付款人'
    : '微信查单缺少付款人，待核实';
}
/** 评审4 P3-4：付款实际进商户号的金额。金额不一致按「线下已处理」结案的晚到付款记了微信实收 wxAmount，其余就是记录金额。 */
const cashAmount = (p) => (Number.isSafeInteger(p.wxAmount) ? p.wxAmount : p.amount);
const FINAL_ALLOC = ['success', 'offline'];
const allocDone = (a) => FINAL_ALLOC.includes(a.status);
const isWechatAlloc = (a, p) => a.method !== 'balance' && !!p && p.transactionId !== 'MOCK' && isLivePayment(p);

// ---------- 资金流水（RC1：按时间段分页，汇总用聚合） ----------
const DAY_MS = 24 * 3600e3;
// ---------- R2 P2-1：超时未付款单兜底查单（重点是充值：回调全部丢失、顾客也没回到页面确认时） ----------
// 付款期限过后 10 分钟仍是 unpaid 的付款记录：先给订单超时取消、改单撤销各自的流程处理；之后统一向微信查单，
// 已付款就入账（订单/充值/补款各按原规则，晚到的自动退回），未付款就关单；充值单同时标记 closed。
const SWEEP_GRACE_MS = 10 * 60e3;
const SWEEP_ALERT_MS = 30 * 60e3;

module.exports = {
  newId,
  read,
  timeLeft,
  hasTime,
  WECHAT_STEP_MS,
  REFUND_RESERVE_MS,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  ATTENTION_FAILS,
  backoff,
  due,
  isLivePayment,
  initiatedSince,
  paymentMayExist,
  money,
  operationId,
  yuan,
  lateRefundNo,
  payerReview,
  cashAmount,
  allocDone,
  isWechatAlloc,
  DAY_MS,
  SWEEP_GRACE_MS,
  SWEEP_ALERT_MS,
};
