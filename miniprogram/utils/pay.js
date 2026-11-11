// 发起支付：调用云函数拿到 payment 参数 → wx.requestPayment → 回查确认
const api = require('./api');

/** 返回 true 表示已付款成功 */
async function payOrder(orderId) {
  let r;
  try {
    r = await api.call('payOrder', { id: orderId }, { loading: '拉起支付' });
  } catch (e) {
    return false;
  }
  if (r.mock) {
    wx.showToast({ title: '模拟支付成功', icon: 'success' });
    return true;
  }
  try {
    await new Promise((resolve, reject) => wx.requestPayment({ ...r.payment, success: resolve, fail: reject }));
  } catch (e) {
    if (!/cancel/.test(e.errMsg || '')) wx.showToast({ title: '支付没有成功', icon: 'none' });
    return false;
  }
  // 支付成功：回调可能还没到，主动查一次
  try {
    const o = await api.call('confirmPay', { id: orderId }, { loading: '确认中', silent: true });
    return o.status !== 'unpaid';
  } catch (e) {
    return true;
  }
}

module.exports = { payOrder };
