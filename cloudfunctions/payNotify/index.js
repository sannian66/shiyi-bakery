// 微信支付结果回调：cloud.cloudPay.unifiedOrder 里 functionName 指向本函数。
// 回调内容不直接信任，一律再调「查询订单」确认后才入账；入账逻辑复用 api 云函数。
// 必须返回 { errcode: 0, errmsg: '' }，否则微信会重复回调。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

exports.main = async (event) => {
  const orderNo = event.outTradeNo || event.out_trade_no;
  if (!orderNo) return { errcode: 0, errmsg: '' };
  try {
    // 交给 api 云函数核实并入账（内部会 queryOrder + markPaid，幂等）
    await cloud.callFunction({ name: 'api', data: { action: '__payNotify', orderNo } });
    return { errcode: 0, errmsg: '' };
  } catch (e) {
    console.error('payNotify', orderNo, e);
    return { errcode: 1, errmsg: 'retry' };
  }
};
