// 云支付只负责微信协议；订单、充值、补款的独立付款记录由 finance 管理。
const crypto = require('crypto');
const { cloud, bad } = require('./common');
const shop = require('../shop.config');
const nonce = () => crypto.randomBytes(16).toString('hex');
const isMock = () => !shop.MCH_ID && !!shop.MOCK_PAY;
const unavailable = () => !shop.MCH_ID && !shop.MOCK_PAY;
// 微信统一下单要求失效时间距当前不少于5分钟；本地订单仍按原超时由定时任务查单、关单后取消。
const MIN_EXPIRE_MS = 5 * 60e3 + 30e3;
const wxTime = (ts) => new Date(ts + 8 * 3600e3).toISOString().replace(/\D/g, '').slice(0, 14);
const errCode = (r) => String((r && (r.errCode || r.err_code)) || '').toUpperCase();
const notExist = (r) => errCode(r) === 'ORDERNOTEXIST';
const alreadyClosed = (r) => errCode(r) === 'ORDERCLOSED';
const isClosedState = (state) => ['ORDERNOTEXIST', 'CLOSED', 'REVOKED'].includes(String(state || '').toUpperCase());
const success = (r) =>
  r && (r.returnCode || r.return_code) === 'SUCCESS' && (r.resultCode || r.result_code || 'SUCCESS') === 'SUCCESS';

async function unifiedPayment(p, openid, ctx) {
  if (unavailable()) bad('小店暂未开通在线收款');
  const r = await cloud.cloudPay.unifiedOrder({
    body: String(p.title || '十一的面包订单').slice(0, 40),
    outTradeNo: p.paymentNo || p._id,
    spbillCreateIp: (ctx && ctx.CLIENTIP) || '127.0.0.1',
    subMchId: shop.MCH_ID,
    totalFee: p.amount,
    envId: cloud.getWXContext().ENV,
    functionName: 'payNotify',
    nonceStr: nonce(),
    tradeType: 'JSAPI',
    openid,
    timeExpire: wxTime(p.wxExpireAt || Math.max(p.expireAt || 0, Date.now() + MIN_EXPIRE_MS)),
  });
  if (!success(r) || !r.payment)
    bad('发起支付失败：' + (r.errCodeDes || r.err_code_des || r.returnMsg || '请稍后再试'));
  return r.payment;
}
async function unifiedOrder(o, openid, ctx) {
  return unifiedPayment(
    {
      paymentNo: o.orderNo,
      amount: o.total,
      expireAt: o.expireAt,
      title: '十一的面包-' + ((o.items[0] && o.items[0].name) || '订单'),
    },
    openid,
    ctx,
  );
}
async function query(paymentNo) {
  const r = await cloud.cloudPay.queryOrder({ subMchId: shop.MCH_ID, outTradeNo: paymentNo, nonceStr: nonce() });
  // 统一下单未成功（或网络中断前未到达微信）时，微信侧没有这笔单：视为未付款，允许正常关单取消、释放库存。
  if (notExist(r))
    return { paid: false, state: 'ORDERNOTEXIST', amount: null, paymentNo, openid: '', transactionId: '', raw: r };
  if ((r.returnCode || r.return_code) === 'FAIL' || (r.resultCode || r.result_code) === 'FAIL')
    bad('微信查单尚未成功，请稍后重试');
  const state = r.tradeState || r.trade_state;
  const rawAmount = r.totalFee === undefined ? r.total_fee : r.totalFee;
  return {
    paid: state === 'SUCCESS',
    state,
    amount: rawAmount === undefined ? null : Number(rawAmount),
    paymentNo: r.outTradeNo || r.out_trade_no || paymentNo,
    openid: r.subOpenid || r.sub_openid || r.openid || '',
    transactionId: r.transactionId || r.transaction_id || '',
    raw: r,
  };
}
async function close(paymentNo) {
  const r = await cloud.cloudPay.closeOrder({ subMchId: shop.MCH_ID, outTradeNo: paymentNo, nonceStr: nonce() });
  if (notExist(r)) return { closed: true, notExist: true };
  if (alreadyClosed(r)) return { closed: true, alreadyClosed: true };
  if ((r.returnCode || r.return_code) === 'FAIL' || (r.resultCode || r.result_code) === 'FAIL') {
    bad('微信付款单关闭失败，请稍后核对后再操作');
  }
  return { closed: true };
}
async function refund({ orderNo, refundNo, total, amount, reason }) {
  const r = await cloud.cloudPay.refund({
    subMchId: shop.MCH_ID,
    nonceStr: nonce(),
    outTradeNo: orderNo,
    outRefundNo: refundNo,
    totalFee: total,
    refundFee: amount,
    refundDesc: reason || undefined,
  });
  if (!success(r)) bad('退款尚未受理：' + (r.errCodeDes || r.err_code_des || r.returnMsg || '请稍后核对'));
  return r;
}
async function queryRefund(refundNo) {
  const fn = cloud.cloudPay.queryRefund || cloud.cloudPay.refundQuery;
  if (!fn) bad('微信退款查询接口未配置，退款等待核对');
  const r = await fn.call(cloud.cloudPay, { subMchId: shop.MCH_ID, outRefundNo: refundNo, nonceStr: nonce() });
  if (!success(r)) return { status: 'UNKNOWN' };
  let status = r.refundStatus || r.refund_status || r.refundStatus0 || r.refund_status_0 || 'UNKNOWN';
  const list = r.refundList || r.refund_list;
  if (Array.isArray(list)) {
    const row =
      list.find((x) => (x.outRefundNo || x.out_refund_no) === refundNo) || (list.length === 1 ? list[0] : null);
    if (row) status = row.refundStatus || row.refund_status || status;
  }
  return { status, refundNo };
}
module.exports = {
  isMock,
  unavailable,
  isClosedState,
  unifiedOrder,
  unifiedPayment,
  query,
  close,
  refund,
  queryRefund,
};
