// 云支付只负责微信协议；订单、充值、补款的独立付款记录由 finance 管理。
const crypto = require('crypto');
const { cloud, bad } = require('./common');
const shop = require('../shop.config');
const nonce = () => crypto.randomBytes(16).toString('hex');
// 模拟支付只在 shop.config.js 的 MOCK_ENVS 白名单环境生效；其他环境没有商户号就是「未开通收款」。
const currentEnv = () => { try { return String(cloud.getWXContext().ENV || ''); } catch (_) { return ''; } };
const mockEnvAllowed = () => Array.isArray(shop.MOCK_ENVS) && shop.MOCK_ENVS.includes(currentEnv());
const isMock = () => !shop.MCH_ID && !!shop.MOCK_PAY && mockEnvAllowed();
const unavailable = () => !shop.MCH_ID && !isMock();
// 微信 JSAPI 统一下单要求 time_expire 距当前至少 5 分钟，留 1 分钟余量。
const MIN_PAY_WINDOW_MS = 6 * 60e3;
const wxTime = (ts) => new Date(ts + 8 * 3600e3).toISOString().replace(/\D/g, '').slice(0, 14);
const success = (r) => r && (r.returnCode || r.return_code) === 'SUCCESS' && (r.resultCode || r.result_code || 'SUCCESS') === 'SUCCESS';
const failed = (r) => !r || (r.returnCode || r.return_code) === 'FAIL' || (r.resultCode || r.result_code) === 'FAIL';
const errCodeOf = (r) => String(r && (r.errCode || r.err_code || r.errcode) || '').toUpperCase();

async function unifiedPayment(p, openid, ctx) {
  if (unavailable()) bad('小店暂未开通在线收款');
  const r = await cloud.cloudPay.unifiedOrder({
    body: String(p.title || '十一的面包订单').slice(0, 40), outTradeNo: p.paymentNo || p._id,
    spbillCreateIp: ctx && ctx.CLIENTIP || '127.0.0.1', subMchId: shop.MCH_ID, totalFee: p.amount,
    envId: cloud.getWXContext().ENV, functionName: 'payNotify', nonceStr: nonce(), tradeType: 'JSAPI',
    openid, timeExpire: wxTime(Math.max(p.expireAt, Date.now() + MIN_PAY_WINDOW_MS)),
  });
  if (!success(r) || !r.payment) bad('发起支付失败：' + (r.errCodeDes || r.err_code_des || r.returnMsg || r.return_msg || '请稍后再试'));
  return r.payment;
}
async function unifiedOrder(o, openid, ctx) {
  return unifiedPayment({ paymentNo: o.orderNo, amount: o.total, expireAt: o.expireAt, title: '十一的面包-' + (o.items[0] && o.items[0].name || '订单') }, openid, ctx);
}
/** 查单：ORDERNOTEXIST 表示微信侧从未生成这笔单（统一下单失败），按未付款处理，不再抛错卡住取消。 */
async function query(paymentNo) {
  const r = await cloud.cloudPay.queryOrder({ subMchId: shop.MCH_ID, outTradeNo: paymentNo, nonceStr: nonce() });
  if (failed(r)) {
    if ((r && (r.returnCode || r.return_code)) !== 'FAIL' && errCodeOf(r) === 'ORDERNOTEXIST') {
      return { paid: false, state: 'NOTEXIST', amount: null, paymentNo, openid: '', transactionId: '', raw: r };
    }
    bad('微信查单尚未成功，请稍后重试');
  }
  const state = r.tradeState || r.trade_state;
  const rawAmount = r.totalFee === undefined ? r.total_fee : r.totalFee;
  return { paid: state === 'SUCCESS', state, amount: rawAmount === undefined ? null : Number(rawAmount),
    paymentNo: r.outTradeNo || r.out_trade_no || paymentNo, openid: r.subOpenid || r.sub_openid || r.openid || '',
    transactionId: r.transactionId || r.transaction_id || '', raw: r };
}
/** 关单：已关闭或微信侧不存在都视为已关闭；已付款返回 paid，由调用方查单入账，不能取消。 */
async function close(paymentNo) {
  const r = await cloud.cloudPay.closeOrder({ subMchId: shop.MCH_ID, outTradeNo: paymentNo, nonceStr: nonce() });
  if (failed(r)) {
    const code = errCodeOf(r);
    if ((r && (r.returnCode || r.return_code)) !== 'FAIL' && (code === 'ORDERCLOSED' || code === 'ORDERNOTEXIST')) return { closed: true, state: code };
    if ((r && (r.returnCode || r.return_code)) !== 'FAIL' && code === 'ORDERPAID') return { closed: false, paid: true, state: code };
    bad('微信付款单关闭失败，请稍后核对后再操作');
  }
  return { closed: true };
}
async function refund({ orderNo, refundNo, total, amount, reason }) {
  const r = await cloud.cloudPay.refund({ subMchId: shop.MCH_ID, nonceStr: nonce(), outTradeNo: orderNo,
    outRefundNo: refundNo, totalFee: total, refundFee: amount, refundDesc: reason || undefined });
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
    const row = list.find((x) => (x.outRefundNo || x.out_refund_no) === refundNo) || (list.length === 1 ? list[0] : null);
    if (row) status = row.refundStatus || row.refund_status || status;
  }
  return { status, refundNo };
}
module.exports = { isMock, unavailable, currentEnv, mockEnvAllowed, MIN_PAY_WINDOW_MS, wxTime, unifiedOrder, unifiedPayment, query, close, refund, queryRefund };
