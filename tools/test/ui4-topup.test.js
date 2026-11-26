// 评审4-UI P2-1 / P3-2：充值“支付确认中”与充值单本地过期。页面逻辑在 vm 里跑（mp-harness），不产生真实支付。
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, ev, read } = require('./mp-harness');

function setup(state) {
  const h = harness();
  const now = h.now();
  state.topups = state.topups || [
    { _id: 't1', amount: 10000, status: 'unpaid', expireAt: now + 600e3, createdAt: now },
  ];
  h.api((action, params) => {
    if (action === 'wallet')
      return {
        availableBalance: state.balance || 0,
        rechargeOpen: true,
        topupTiers: [10000],
        ledger: [],
        topups: state.topups,
      };
    if (action === 'payTopup')
      return { payment: { timeStamp: '1', nonceStr: 'n', package: 'p', signType: 'RSA', paySign: 's' } };
    if (action === 'confirmTopup') return { id: params.id, status: state.confirm || 'unpaid' };
    if (action === 'createTopup') return { _id: 't2' };
    return {};
  });
  return { h, p: h.page('pages/member/member') };
}

test('P2-1 复现：微信已付、服务端未确认时进入“确认中”，不再显示“继续付款”', async () => {
  const state = {};
  const { h, p } = setup(state);
  p.onShow();
  await h.advance(0);
  assert.equal(p.data.topups[0].pending, true);
  await p.continueTopup(ev({ id: 't1' }));
  await h.advance(0);
  assert.ok(h.toasts().includes('支付确认中，请勿重复付款'));
  assert.equal(p.data.confirming, true);
  assert.equal(p.data.topups[0].confirm, 'polling');
  assert.equal(p.data.topups[0].pending, false, '确认中不给继续付款');
  // 确认中再点“继续付款”（旧模板残留或连点）不会再拉起付款
  const before = h.calls.filter((c) => c.action === 'payTopup').length;
  await p.continueTopup(ev({ id: 't1' }));
  assert.equal(h.calls.filter((c) => c.action === 'payTopup').length, before);
  const w = read('pages/member/member.wxml');
  assert.ok(/wx:if="\{\{item\.confirm === 'polling'\}\}"[^>]*>确认中…/.test(w));
  assert.ok(
    w.indexOf("item.confirm === 'polling'") < w.indexOf('bindtap="continueTopup"'),
    '确认中分支在“继续付款”之前',
  );
});

test('P2-1 自动查单：按退避间隔查，到账后提示并刷新；离开页面再回来仍是确认中', async () => {
  const state = {};
  const { h, p } = setup(state);
  p.onShow();
  await h.advance(0);
  await p.continueTopup(ev({ id: 't1' }));
  await h.advance(0);
  const confirms = () => h.calls.filter((c) => c.action === 'confirmTopup').length;
  const base = confirms();
  await h.advance(4999);
  assert.equal(confirms(), base, '5 秒内不查');
  await h.advance(1);
  assert.equal(confirms(), base + 1);
  // 新页面实例（离开后回来）：本地记录保留，继续显示确认中
  const p2 = h.page('pages/member/member');
  p2.onShow();
  await h.advance(0);
  assert.equal(p2.data.topups[0].confirm, 'polling');
  p.onHide();
  state.confirm = 'paid';
  state.topups = [{ ...state.topups[0], status: 'paid' }];
  await h.advance(5000);
  assert.ok(h.toasts().includes('充值已到账'));
  assert.equal(p2.data.confirming, false);
  assert.equal(p2.data.topups[0].confirm, '');
  assert.deepEqual(h.wx.getStorageSync('topup-confirming'), {}, '到账后清掉本地确认中记录');
});

test('P2-1 查单有上限：12 次后停止并改为“刷新到账”，页面隐藏时不查', async () => {
  const state = {};
  const { h, p } = setup(state);
  p.onShow();
  await h.advance(0);
  await p.continueTopup(ev({ id: 't1' }));
  await h.advance(0);
  const confirms = () => h.calls.filter((c) => c.action === 'confirmTopup').length;
  p.onHide();
  const hiddenAt = confirms();
  await h.advance(60000);
  assert.equal(confirms(), hiddenAt, '页面隐藏停止查单');
  p.onShow();
  await h.advance(0);
  const start = confirms();
  await h.advance(10 * 60000);
  assert.equal(confirms() - start, 12, '最多 12 次');
  assert.equal(p.data.confirmTimeout, true);
  assert.equal(p.data.topups[0].confirm, 'timeout');
  assert.equal(p.data.topups[0].pending, false, '用尽后也不给“继续付款”');
  await h.advance(10 * 60000);
  assert.equal(confirms() - start, 12, '用尽后不再自动查');
  await p.checkTopup();
  assert.equal(confirms() - start, 13, '手动刷新到账查一次');
  assert.ok(h.toasts().includes('还没确认到账，如已扣款请勿重复支付'));
  assert.ok(/bindtap="checkTopup"[^>]*>刷新到账/.test(read('pages/member/member.wxml')));
});

test('P3-2 充值单本地倒计时到期即刷新，过期单点“继续付款”不拉起付款', async () => {
  const state = {};
  const { h, p } = setup(state);
  const exp = h.now() + 30000;
  state.topups = [{ _id: 't1', amount: 10000, status: 'unpaid', expireAt: exp, createdAt: h.now() }];
  p.onShow();
  await h.advance(0);
  assert.equal(p.data.topups[0].pending, true);
  const wallets = () => h.calls.filter((c) => c.action === 'wallet').length;
  const n = wallets();
  await h.advance(31000);
  assert.equal(wallets(), n + 1, '到期后自动重新读取');
  assert.equal(p.data.topups[0].pending, false);
  assert.equal(p.data.topups[0].closed, true);
  // 过期但还没刷新到的行：点之前再判断
  p.setData({ topups: [{ ...state.topups[0], pending: true }] });
  await p.continueTopup(ev({ id: 't1' }));
  assert.ok(h.toasts().includes('这张充值单已过期，请重新充值'));
  assert.equal(h.calls.filter((c) => c.action === 'payTopup').length, 0);
});

test('P2-1 新充值同样进入确认中', async () => {
  const state = {};
  const { h, p } = setup(state);
  p.onShow();
  await h.advance(0);
  state.topups = [{ _id: 't2', amount: 10000, status: 'unpaid', expireAt: h.now() + 600e3, createdAt: h.now() }];
  await p.recharge();
  await h.advance(0);
  assert.equal(p.data.topups[0].confirm, 'polling');
});
