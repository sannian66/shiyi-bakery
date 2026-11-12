// 云开发「微信支付」：云调用 cloud.cloudPay，免证书、免签名。
// 前提：云开发控制台 → 设置 → 其他设置 → 微信支付配置 里绑定商户号并在商户平台确认授权
const crypto = require('crypto');
const { cloud, bad } = require('./common');
const shop = require('../shop.config');

const nonce = () => crypto.randomBytes(16).toString('hex');
const isMock = () => !shop.MCH_ID && !!shop.MOCK_PAY;
const unavailable = () => !shop.MCH_ID && !shop.MOCK_PAY;

/** yyyyMMddHHmmss（北京时间） */
function wxTime(ts) {
  return new Date(ts + 8 * 3600e3).toISOString().replace(/\D/g, '').slice(0, 14);
}

const TYPE_NAME = { dinein: '堂食', pickup: '自取', mail: '邮寄', group: '团购' };

async function unifiedOrder(order, openid, ctx) {
  const first = order.items[0];
  const more = order.items.length > 1 ? `等${order.items.reduce((n, i) => n + i.qty, 0)}件` : '';
  const res = await cloud.cloudPay.unifiedOrder({
    body: `十一的面包-${TYPE_NAME[order.type]}-${first.name}${more}`.slice(0, 40),
    outTradeNo: order.orderNo,
    spbillCreateIp: (ctx && ctx.CLIENTIP) || '127.0.0.1',
    subMchId: shop.MCH_ID,
    totalFee: order.total,
    envId: cloud.getWXContext().ENV,
    functionName: 'payNotify',
    nonceStr: nonce(),
    tradeType: 'JSAPI',
    openid,
    timeExpire: wxTime(order.expireAt),
  });
  if (res.returnCode !== 'SUCCESS' || res.resultCode === 'FAIL' || res.result_code === 'FAIL' || !res.payment) {
    console.error('unifiedOrder fail', res);
    bad('发起支付失败：' + (res.err_code_des || res.returnMsg || '请稍后再试'));
  }
  return res.payment;
}

async function query(orderNo) {
  const r = await cloud.cloudPay.queryOrder({ subMchId: shop.MCH_ID, outTradeNo: orderNo, nonceStr: nonce() });
  const state = r.tradeState || r.trade_state;
  return { paid: state === 'SUCCESS', state, transactionId: r.transactionId || r.transaction_id || '', raw: r };
}

async function close(orderNo) {
  try {
    await cloud.cloudPay.closeOrder({ subMchId: shop.MCH_ID, outTradeNo: orderNo, nonceStr: nonce() });
  } catch (e) {
    console.warn('closeOrder', orderNo, e.message);
  }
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
  const ok = r.returnCode === 'SUCCESS' && (r.resultCode || r.result_code) === 'SUCCESS';
  if (!ok) {
    console.error('refund fail', r);
    bad('退款失败：' + (r.errCodeDes || r.err_code_des || r.returnMsg || '请到商户平台处理'));
  }
  return r;
}

module.exports = { isMock, unavailable, unifiedOrder, query, close, refund };
