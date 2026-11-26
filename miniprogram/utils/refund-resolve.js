// 店主结案失败/长时间未完成的退款：重试（换新退款号重提）、线下已退（填写方式或凭证）、撤销（填写原因）。
// 后端 resolveRefund 只允许店主，会先向微信核对，微信已成功的直接按成功落账。
const api = require('./api');
const LABELS = { retry: '重试退款', offline: '线下已退', cancel: '撤销退款' };
const ask = (options) =>
  new Promise((resolve) => wx.showModal({ ...options, success: resolve, fail: () => resolve({ confirm: false }) }));
// CHANGE（银行卡异常）与 AMOUNT_MISMATCH（微信实际退款金额与记录不一致）不能重试或撤销，只能核对后线下已退。
const OFFLINE_ONLY = ['CHANGE', 'AMOUNT_MISMATCH'];
/** 退款是否需要店主结案及可选的结案方式。 */
function decorate(r) {
  const open = r.status === 'failed' || (r.status === 'processing' && r.needsAttention);
  const offlineOnly = OFFLINE_ONLY.includes(r.errCode);
  return {
    ...r,
    resolvable: open,
    canRetry: open && !offlineOnly,
    canCancel: open && r.purpose !== 'late' && !offlineOnly,
  };
}
async function resolve(refund, resolution) {
  if (!refund || !LABELS[resolution]) return null;
  let note = '';
  if (resolution === 'retry') {
    const yes = await ask({
      title: '重新提交这笔退款？',
      content: '先向微信核对，确认没有退成功后换新退款号重新提交。',
      confirmText: '重试',
    });
    if (!yes.confirm) return null;
  } else {
    const r = await ask({
      title: resolution === 'offline' ? '已用其他方式退给顾客？' : '撤销这笔退款？',
      editable: true,
      placeholderText: resolution === 'offline' ? '填写线下退款方式或凭证号' : '填写撤销原因',
    });
    if (!r.confirm) return null;
    note = String(r.content || '').trim();
    if (note.length < 2) {
      wx.showToast({ title: '请填写结案说明', icon: 'none' });
      return null;
    }
  }
  return api.call('resolveRefund', { id: refund._id, resolution, note }, { loading: LABELS[resolution] });
}
module.exports = { decorate, resolve, LABELS };
