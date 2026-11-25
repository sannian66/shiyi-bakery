// 收到回调后交给 api 查单核实；未核实成功需让微信重试。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
exports.main = async (event) => {
  const orderNo = event && (event.outTradeNo || event.out_trade_no);
  if (!orderNo) return { errcode: 0, errmsg: '' };
  try {
    const r = await cloud.callFunction({ name: 'api', data: { action: '__payNotify', orderNo } });
    if (!r.result || r.result.ok !== true) return { errcode: 1, errmsg: 'retry' };
    return { errcode: 0, errmsg: '' };
  } catch (e) { return { errcode: 1, errmsg: 'retry' }; }
};
