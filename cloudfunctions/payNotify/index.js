// 收到回调后交给 api 查单核实；未核实成功需让微信重试。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const NAME = 'payNotify';
// 内部调用共享密钥（评审2 P2-1）与错误落库：共用代码在 shared/（由 tools/cloud-shared 生成，评审4-code P3-2）。
const shared = require('./shared/runtime');
const internalKey = shared.internalKeyReader(NAME);
const logError = shared.errorLogger(cloud, NAME);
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
  } catch (e) {
    // 评审4-code P3-6：转发 api 失败（超时、未部署等）落库，微信重试耗尽后仍能排查；不记 internalKey。
    await logError(orderNo, e, { action: 'payNotify:forward' });
    return { errcode: 1, errmsg: 'retry' };
  }
};
