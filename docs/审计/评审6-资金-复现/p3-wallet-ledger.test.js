// P3-1：顾客 wallet 接口原样返回店主写的结案说明（线下已退说明），与订单详情“不给店主写的说明”口径不一致。
// P3-2：wallet 只取最近 50 条流水（含大量余额不变的微信付款/销售调整行），前端再过滤余额变动，常客的充值记录被挤掉。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./env');
const { store, finance, at, M, put } = E;

test.beforeEach(E.setup);
test.afterEach(E.teardown);

test('评审6 P3-1 店主「线下已退」说明出现在顾客自己的 wallet 流水里', async () => {
  const o = await E.livePaid(1);
  E.wxPay.queryRefund = E.refundQueryFrom(new Map());
  E.wxPay.refund = E.rejectRefund;
  const t0 = Date.now();
  at(t0);
  const r = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'p3-1',
  });
  assert.equal(store().refunds[r._id].status, 'failed');
  at(t0 + 11 * M);
  const secret = '支付宝转账 凭证9876 顾客难缠勿再退';
  await finance.resolveRefund('boss', { id: r._id, resolution: 'offline', note: secret });
  E.as('alice');
  const w = await finance.wallet('alice');
  const leaked = w.ledger.find((x) => x.note.includes('凭证9876'));
  assert.ok(leaked, '顾客 wallet 返回了店主写的线下结案说明');
  assert.match(leaked.note, /顾客难缠/);
});

test('评审6 P3-2 最近 50 条流水被余额不变的行占满时，顾客余额明细看不到充值记录', async () => {
  const t = Date.now();
  await put('users', 'alice', {
    role: 'customer',
    balance: 10000,
    walletLots: [{ topupId: 'T1', available: 10000, mock: true }],
  });
  await put('ledger', 'payment-T1', {
    type: 'topup',
    openid: 'alice',
    amount: 10000,
    walletDelta: 10000,
    balanceDelta: 10000,
    mock: true,
    createdAt: t - 100 * M,
  });
  for (let i = 0; i < 50; i++)
    await put('ledger', 'payment-W' + i, {
      type: 'payment',
      openid: 'alice',
      amount: 1200,
      walletDelta: 0,
      balanceDelta: 0,
      cashDelta: 0,
      mock: true,
      createdAt: t - i * M,
    });
  const w = await finance.wallet('alice');
  assert.equal(w.balance, 10000);
  // 与 member.js ledgerRows 相同的过滤：只显示余额有变动的行
  const shown = w.ledger.filter((r) => (r.walletDelta || r.balanceDelta || 0) !== 0);
  assert.equal(shown.length, 0, '有 100 元余额，余额明细却一条都没有');
});
