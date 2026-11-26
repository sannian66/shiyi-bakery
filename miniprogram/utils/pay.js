const api = require('./api');
/**
 * 返回是否已确认付款。微信支付已完成但服务端还没确认到时调用 hooks.onConfirming()（评审3-UI P2-1），
 * 订单页据此显示“支付确认中”、禁用“去付款”并低频查单，避免顾客重复支付。
 */
const FAIL_TEXT = {
  timeout: '支付超时，请稍后重新付款',
  network: '网络不太好，支付没有完成，请稍后重试',
  fail: '支付失败，请稍后重试',
};
/** 微信 requestPayment 失败分类：cancel 顾客取消、paid 订单已支付、timeout 超时、network 网络、fail 其他 */
function failKind(e) {
  const msg = String((e && (e.errMsg || e.message)) || '');
  if (/cancel/i.test(msg)) return 'cancel';
  if (/已支付|ORDERPAID|already\s*paid/i.test(msg)) return 'paid';
  if (/time\s*out|超时/i.test(msg)) return 'timeout';
  if (/network|网络/i.test(msg)) return 'network';
  return 'fail';
}
async function perform(action, params, confirmAction, cancelText = '已取消付款', hooks = {}) {
  const pending = () => {
    if (hooks && hooks.onConfirming) hooks.onConfirming();
  };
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
  let alreadyPaid = false;
  try {
    await new Promise((resolve, reject) => wx.requestPayment({ ...r.payment, success: resolve, fail: reject }));
  } catch (e) {
    // 评审4-UI P3-3：按微信返回区分文案；“已支付”不算失败，转入下面的确认查单
    const kind = failKind(e);
    if (kind !== 'paid') {
      wx.showToast({ title: kind === 'cancel' ? cancelText : FAIL_TEXT[kind], icon: 'none', duration: 2500 });
      return false;
    }
    alreadyPaid = true;
  }
  try {
    const confirmed = await api.call(confirmAction, { id: params.id }, { loading: '确认中' });
    const paid = !!confirmed.paid || ['paid', 'applied', 'shipped', 'completed'].includes(confirmed.status);
    if (!paid) {
      pending();
      wx.showToast({ title: '支付确认中，请勿重复付款', icon: 'none' });
    } else if (alreadyPaid) wx.showToast({ title: '支付成功', icon: 'success' });
    return paid;
  } catch (e) {
    pending();
    wx.showToast({ title: '支付确认中，请勿重复付款', icon: 'none' });
    return false;
  }
}
module.exports = {
  failKind,
  payOrder: (id, method = 'wechat', hooks) =>
    perform('payOrder', { id, method }, 'confirmPay', '已取消付款，订单保留，可稍后继续付款', hooks),
  payTopup: (id, hooks) => perform('payTopup', { id }, 'confirmTopup', undefined, hooks),
  payChange: (id, method = 'wechat', hooks) => perform('payChange', { id, method }, 'confirmChange', undefined, hooks),
};
