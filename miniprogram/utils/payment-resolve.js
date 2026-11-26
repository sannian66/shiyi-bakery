// 评审3 P2-3：店主结案卡住的付款（核验不一致、超时取消多次失败、付款人待核实）。
// 后端 resolvePaymentIssue 只允许店主，先向微信查单，按真实状态只放行对应的处理方式；确认入账、线下已处理必须填写说明。
const api = require('./api');
const LABELS = { confirm: '确认入账', refund: '原路退回', offline: '线下已处理' };
const KIND_TEXT = { verify: '付款核验不一致', expire: '超时取消多次失败', review: '付款人待核实' };
const RESULT_TEXT = {
  confirmed: '已确认入账',
  verified: '核对一致已入账',
  refunding: '已原路退回',
  offline: '已按线下处理结案',
  closed: '已关单取消',
  reviewed: '已确认',
  already: '已结案',
};
const ask = (options) =>
  new Promise((resolve) => wx.showModal({ ...options, success: resolve, fail: () => resolve({ confirm: false }) }));
/** 列表项可选的结案方式：待核实（已入账）只能确认；其他三种都可选，后端按微信状态再校验。 */
function decorate(x) {
  const review = x.kind === 'review';
  return { ...x, kindText: KIND_TEXT[x.kind] || '需要核实', canConfirm: true, canRefund: !review, canOffline: !review };
}
const PROMPTS = {
  confirm: { title: '确认这笔付款归属下单顾客？', placeholderText: '填写核对依据（如已电话核实代付）' },
  refund: {
    title: '原路退回这笔付款？',
    content: '先向微信查单；微信已收款的取消订单、返还库存，按原路退回付款人。',
    confirmText: '原路退回',
  },
  offline: { title: '已在商户平台或线下处理？', placeholderText: '填写处理方式或凭证号（微信未收款的会关单取消订单）' },
};
async function resolve(issue, resolution) {
  if (!issue || !LABELS[resolution]) return null;
  let note = '';
  if (resolution === 'refund') {
    const yes = await ask(PROMPTS.refund);
    if (!yes.confirm) return null;
  } else {
    const r = await ask({ ...PROMPTS[resolution], editable: true });
    if (!r.confirm) return null;
    note = String(r.content || '').trim();
    if (note.length < 2) {
      wx.showToast({ title: '请填写结案说明', icon: 'none' });
      return null;
    }
  }
  return api.call('resolvePaymentIssue', { id: issue.id, resolution, note }, { loading: LABELS[resolution] });
}
module.exports = { decorate, resolve, LABELS, RESULT_TEXT };
