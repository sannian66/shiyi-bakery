// 评审4-UI P3-1 / P3-3：订单确认中/超时禁用取消；微信付款失败按错误区分文案。vm 模拟，不产生真实支付。
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, read } = require('./mp-harness');

test('P3-1 支付确认中或已超时时不能取消订单', async () => {
  const h = harness();
  const p = h.page('pages/order/order');
  p.id = 'o1';
  p.data.o = { _id: 'o1', status: 'unpaid' };
  let modals = 0;
  h.wx.showModal = () => {
    modals++;
  };
  p.setData({ confirming: true });
  p.cancel();
  assert.equal(modals, 0);
  assert.ok(h.toasts().includes('支付确认中，请稍候'));
  p.setData({ confirming: false, expired: true });
  p.cancel();
  assert.equal(modals, 0);
  assert.ok(h.toasts().includes('已超时，等待关单'));
  p.setData({ expired: false });
  p.cancel();
  assert.equal(modals, 1, '正常待付款可以取消');
  // 弹窗期间进入确认中：确认后也不发取消
  h.wx.showModal = (r) => {
    p.setData({ confirming: true });
    r.success({ confirm: true });
  };
  p.setData({ confirming: false });
  p.cancel();
  await h.flush();
  assert.equal(h.calls.filter((c) => c.action === 'cancelOrder').length, 0);
  assert.ok(
    /aria-disabled="\{\{busy \|\| confirming \|\| expired\}\}" bindtap="cancel"/.test(read('pages/order/order.wxml')),
  );
});

async function payWith(fail, extra = {}) {
  const h = harness();
  h.api((action) => (action === 'payOrder' ? { payment: { package: 'p' } } : { status: extra.status || 'unpaid' }));
  h.wx.requestPayment = (r) => r.fail(fail);
  const hooks = {
    confirming: 0,
    onConfirming() {
      this.confirming++;
    },
  };
  const pay = h.load(h.ROOT + '/utils/pay.js');
  const ok = await pay.payOrder('o1', 'wechat', hooks);
  return { h, ok, hooks, toast: h.toasts().at(-1) };
}

test('P3-3 微信付款失败按错误区分：取消 / 超时 / 网络 / 已支付 / 其他失败', async () => {
  assert.equal((await payWith({ errMsg: 'requestPayment:fail cancel' })).toast, '已取消付款，订单保留，可稍后继续付款');
  assert.equal((await payWith({ errMsg: 'requestPayment:fail timeout' })).toast, '支付超时，请稍后重新付款');
  assert.equal(
    (await payWith({ errMsg: 'requestPayment:fail network error' })).toast,
    '网络不太好，支付没有完成，请稍后重试',
  );
  assert.equal((await payWith({ errMsg: 'requestPayment:fail 系统错误', errno: 1 })).toast, '支付失败，请稍后重试');
  // 已支付：不再说“没有完成”，转入确认查单
  const paid = await payWith({ errMsg: 'requestPayment:fail 该订单已支付' });
  assert.equal(paid.toast, '支付确认中，请勿重复付款');
  assert.equal(paid.hooks.confirming, 1);
  assert.ok(paid.h.calls.some((c) => c.action === 'confirmPay'));
  const done = await payWith({ errMsg: 'requestPayment:fail ORDERPAID' }, { status: 'paid' });
  assert.equal(done.ok, true);
  assert.equal(done.toast, '支付成功');
});
