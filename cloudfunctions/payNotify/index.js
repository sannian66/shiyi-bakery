// 收到回调后交给 api 查单核实；未核实成功需让微信重试。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const NAME = 'payNotify';
// 内部调用共享密钥（评审2 P2-1）：与 api 云函数配置同一个环境变量 INTERNAL_KEY，api 校验后才处理。
const internalKey = () => {
  const key = process.env.INTERNAL_KEY || '';
  if (!key) console.error('[%s] 云函数环境变量 INTERNAL_KEY 未配置：正式环境 api 会拒绝这次内部调用，请按上线指南配置。', NAME);
  return key;
};
exports.main = async (event) => {
  // 微信支付回调不带用户身份；小程序端直接 callFunction('payNotify') 会带 OPENID，一律拒绝，不替顾客发起查单。
  if (cloud.getWXContext().OPENID) return { errcode: 403, errmsg: 'forbidden' };
  const orderNo = event && (event.outTradeNo || event.out_trade_no);
  if (!orderNo) return { errcode: 0, errmsg: '' };
  try {
    // 评审3 P2-1：顺带转发微信付款时间 time_end（对账单按微信时间归日）；api 仍以查单结果为准。
    const timeEnd = String(event.timeEnd || event.time_end || '').slice(0, 40);
    const r = await cloud.callFunction({ name: 'api', data: { action: '__payNotify', orderNo, timeEnd, internalKey: internalKey() } });
    if (!r.result || r.result.ok !== true) return { errcode: 1, errmsg: 'retry' };
    return { errcode: 0, errmsg: '' };
  } catch (e) { return { errcode: 1, errmsg: 'retry' }; }
};
