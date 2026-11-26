// 评审5-权限安全 P3-2：payNotify 的 legacy 识别（无 OPENID 且来源不是 wx_client 即当回调）过宽：
// 非微信支付来源的调用会被 api 记为“已收到回调”（掩盖 callbackMissing 告警）、用伪造 time_end 回填 wxPaidAt，并无上限写 payment_callbacks。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, req, put, read, as } = require('./_env');
const api = req('cloudfunctions/api');
const payNotify = req('cloudfunctions/payNotify');
const KEY = 'Zq8vR2mXw4Lp9TnB6yHc3KdF7sJg1VaE';
let saved;
test.beforeEach(async () => {
  mock.__reset();
  saved = process.env.INTERNAL_KEY;
  process.env.INTERNAL_KEY = KEY;
  mock.__state.functionHandler = async (p) => ({ result: await api.main(p.data, {}) });
  // 一笔正式（live）付款，已入账但还没有微信付款时间、也没收到过回调
  await put('payments', 'P100', {
    paymentNo: 'P100',
    status: 'paid',
    environment: 'live',
    amount: 1,
    purpose: 'order',
  });
});
test.afterEach(() => {
  if (saved === undefined) delete process.env.INTERNAL_KEY;
  else process.env.INTERNAL_KEY = saved;
});

test('来源既不是 wx_paycallback 也不是小程序端、无 OPENID 的调用被当成支付回调转发', async () => {
  as('', 'tcb_http_or_other_function'); // 非微信支付平台的调用者
  for (let i = 0; i < 5; i++)
    await payNotify.main({ outTradeNo: 'P100', time_end: '20200101000000', return_code: 'SUCCESS' });
  const p = await read('payments', 'P100');
  assert.ok(p.notifiedAt, '问题仍在：伪造调用写了 notifiedAt，callbackMissing 告警被掩盖');
  assert.equal(p.notifyVia, 'legacy');
  assert.equal(
    new Date(p.wxPaidAt).getUTCFullYear(),
    2019,
    '问题仍在：伪造的 time_end 被回填成微信付款时间（2020-01-01 00:00 北京时间）',
  );
  const rows = Object.keys(mock.__store().payment_callbacks || {}).length;
  assert.equal(rows, 5, '问题仍在：每次伪造调用都新增一条 payment_callbacks，无上限');
});
