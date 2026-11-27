const api = require('./api');
async function perform(action, params, confirmAction) {
  let r;
  try {
    r = await api.call(action, params, { loading: '确认支付' });
  } catch (e) {
    return false;
  }
  if (r.mock || r.paid || r.status === 'paid' || r.status === 'completed') {
    wx.showToast({ title: r.mock ? '模拟支付成功' : '支付成功', icon: 'success' });
    return true;
  }
  if (!r.payment) {
    wx.showToast({ title: '支付结果请在订单中查看', icon: 'none' });
    return false;
  }
  try {
    await new Promise((resolve, reject) => wx.requestPayment({ ...r.payment, success: resolve, fail: reject }));
  } catch (e) {
    if (!/cancel/.test(e.errMsg || '')) wx.showToast({ title: '支付没有完成', icon: 'none' });
    return false;
  }
  try {
    const confirmed = await api.call(confirmAction, { id: params.id }, { loading: '确认中' });
    const paid = !!confirmed.paid || ['paid', 'applied', 'shipped', 'completed'].includes(confirmed.status);
    if (!paid) wx.showToast({ title: '正在确认支付，请稍后刷新', icon: 'none' });
    return paid;
  } catch (e) {
    wx.showToast({ title: '正在确认支付，请稍后刷新', icon: 'none' });
    return false;
  }
}
module.exports = {
  payOrder: (id, method = 'wechat') => perform('payOrder', { id, method }, 'confirmPay'),
  payTopup: (id) => perform('payTopup', { id }, 'confirmTopup'),
  payChange: (id, method = 'wechat') => perform('payChange', { id, method }, 'confirmChange'),
};
