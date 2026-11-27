// 评审6（资金）回归：P2-1 撤销后补记打断进行中的改单（自动作废等补款的改单、店主结案未生效改单），
// P3-2 余额明细只查余额有变动的流水，P3-3 微信对账单按微信实收（wxAmount）比对。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const E = require('./r6-money-env');
const { store, finance, mock, at, as, put, M } = E;
const wxbill = require(path.resolve(__dirname, '../../cloudfunctions/api/lib/wxbill.js'));
const issues = require(path.resolve(__dirname, '../../cloudfunctions/api/lib/payment-issues.js'));

test.beforeEach(E.setup);
test.afterEach(E.teardown);

// ---------- P3-2 ----------
test('评审6 P3-2 最近 50 条余额不变的流水不再挤掉充值记录；模拟/正式流水按当前模式分开', async () => {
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
  // 正式模式的余额流水不出现在模拟模式的明细里
  await put('ledger', 'payment-LIVE', {
    type: 'topup',
    openid: 'alice',
    amount: 500,
    walletDelta: 500,
    mock: false,
    createdAt: t - 99 * M,
  });
  for (let i = 0; i < 60; i++)
    await put('ledger', 'payment-W' + i, {
      type: 'payment',
      openid: 'alice',
      amount: 1200,
      walletDelta: 0,
      balanceDelta: 0,
      cashDelta: 1200,
      mock: true,
      createdAt: t - i * M,
    });
  const w = await finance.wallet('alice');
  assert.equal(w.balance, 10000);
  assert.deepEqual(
    w.ledger.map((r) => r._id),
    ['payment-T1'],
    '只返回当前模式下余额有变动的流水',
  );
  E.live();
  const live = await finance.wallet('alice');
  assert.deepEqual(
    live.ledger.map((r) => r._id),
    ['payment-LIVE'],
  );
});

// ---------- P3-3 ----------
const y = (f) => '`' + (f / 100).toFixed(2);
const TRADE_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,订单金额,代金券金额,商品名称,商户数据包,手续费,费率';
const REFUND_HEAD =
  '交易时间,公众账号ID,商户号,特约商户号,设备号,微信订单号,商户订单号,用户标识,交易类型,交易状态,付款银行,货币种类,应结订单金额,代金券金额,退款申请时间,退款成功时间,微信退款单号,商户退款单号,退款金额,充值券退款金额,退款类型,退款状态,商品名称,商户数据包,手续费,费率,订单金额,申请退款金额';
const tradeRow = (no, fen) =>
  [
    '`x',
    '`a',
    '`1',
    '`m',
    '`',
    '`TX' + no,
    '`' + no,
    '`o',
    '`JSAPI',
    '`SUCCESS',
    '`CFT',
    '`CNY',
    y(fen),
    '`0.00',
    '`b',
    '`',
    '`0.00',
    '`0.60%',
  ].join(',');
async function mismatchResolved() {
  E.live();
  as('alice');
  const o = await E.createOrder('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  await finance.payOrder('alice', { id: o._id });
  mock.__state.paidOrders.add(o._id);
  mock.__state.paidAmounts.set(o._id, 1100); // 微信实收 11 元，本地 12 元
  await assert.rejects(finance.verifyPayment(o._id), /不一致/);
  await issues.resolvePaymentIssue('boss', { id: o._id, resolution: 'offline', note: '商户平台核对后线下退回' });
  const p = store().payments[o._id];
  assert.equal(p.wxAmount, 1100);
  return o;
}
test('评审6 P3-3 金额不一致已按线下结案（wxAmount=11 元）：对账单 11 元不再报金额不符，本地合计按微信实收', async () => {
  const o = await mismatchResolved();
  E.wxPay.downloadBill = async (q) =>
    q.billType === 'SUCCESS'
      ? { returnCode: 'SUCCESS', data: TRADE_HEAD + '\n' + tradeRow(o._id, 1100) + '\n' }
      : { returnCode: 'SUCCESS', data: REFUND_HEAD + '\n' };
  const bill = await wxbill.wechatBillReconcile({ day: Date.now() });
  assert.equal(
    bill.anomalies.find((a) => a.kind === 'wx_payment_amount_mismatch'),
    undefined,
  );
  assert.equal(bill.totals.wxPaid, 1100);
  assert.equal(bill.totals.localPaid, 1100, '本地收款合计按微信实收');
});
test('评审6 P3-3 账单金额与微信实收也不一致时仍报差异（期望值为微信实收）', async () => {
  const o = await mismatchResolved();
  E.wxPay.downloadBill = async (q) =>
    q.billType === 'SUCCESS'
      ? { returnCode: 'SUCCESS', data: TRADE_HEAD + '\n' + tradeRow(o._id, 1000) + '\n' }
      : { returnCode: 'SUCCESS', data: REFUND_HEAD + '\n' };
  const bill = await wxbill.wechatBillReconcile({ day: Date.now() });
  const hit = bill.anomalies.find((a) => a.kind === 'wx_payment_amount_mismatch');
  assert.ok(hit);
  assert.equal(hit.expected, 1100);
  assert.equal(hit.actual, 1000);
});

// ---------- P2-1 ----------
const { changes, H } = E;
const changeResolve = require(path.resolve(__dirname, '../../cloudfunctions/api/lib/change-resolve.js'));
/** 正式收款 2 件 → 退 1 件微信拒绝 → 10 分钟后店主撤销；返回订单、退款单、旧退款号、查退款状态表与起点时间。 */
async function cancelledRefund() {
  at(Date.parse('2026-11-20T10:00:00+08:00')); // 固定在北京时间上午，整段流程（约 1.5 小时）不跨日，逐笔核对按同一天
  const o = await E.livePaid(2);
  const statuses = new Map();
  E.wxPay.queryRefund = E.refundQueryFrom(statuses);
  E.wxPay.refund = E.rejectRefund;
  const t0 = Date.now();
  at(t0);
  const r0 = await finance.refundOrder('boss', {
    id: o._id,
    items: [{ lineId: o.items[0].lineId, qty: 1 }],
    requestId: 'r6-1',
  });
  assert.equal(store().refunds[r0._id].status, 'failed');
  const refundNo = store().refunds[r0._id].allocations[0].refundNo;
  at(t0 + 11 * M);
  await finance.resolveRefund('boss', { id: r0._id, resolution: 'cancel', note: '顾客不退了' });
  assert.equal(store().refunds[r0._id].status, 'cancelled');
  return { o, r0, refundNo, statuses, t0 };
}
/** 店主给这单改成 qty 件（等顾客补款或退差价）。 */
async function changeTo(o, qty, requestId) {
  const params = { id: o._id, items: [{ lineId: o.items[0].lineId, productId: 'p', skuId: 's', qty }] };
  const preview = await changes.previewOrderChange('boss', params);
  return changes.createOrderChange('boss', { ...params, quoteToken: preview.quoteToken, requestId });
}
/** 1 小时复查：微信旧退款号其实成功，补记。 */
async function orphanBooked(s) {
  s.statuses.set(s.refundNo, 'SUCCESS');
  at(s.t0 + 11 * M + H + M);
  await finance.checkRefundWatch(s.r0._id);
  assert.ok(store().refunds[s.r0._id].wechatSuccessAfterClose > 0);
}

test('评审6 P2-1 补记时改单还在等补款：改单立即作废（顾客不能再付），维护撤销返库解锁，店主可按新金额重新改单', async () => {
  const s = await cancelledRefund();
  at(s.t0 + 11 * M + 55 * M);
  const c = await changeTo(s.o, 3, 'chg-1');
  assert.equal(c.status, 'awaiting_payment');
  const stockReserved = store().products.p.skus[0].stock;
  await orphanBooked(s);
  const stale = store().order_changes[c._id];
  assert.ok(stale.staleAt > 0, '改单标报价过时');
  assert.ok(stale.expireAt <= Date.now(), '等补款的改单立即到期');
  as('alice');
  await assert.rejects(changes.payChange('alice', { id: c._id }), /已关闭或超时/);
  await changes.maintenance({ deadline: Date.now() + 40e3 });
  assert.equal(store().order_changes[c._id].status, 'cancelled');
  const o = store().orders[s.o._id];
  assert.equal(o.pendingChangeId, '');
  assert.equal(o.financialLock, false);
  assert.equal(store().products.p.skus[0].stock, stockReserved + 1, '暂占的 1 件返库');
  // 按补记后的订单重新报价：补记已退 1 件，剩 1 件，改成 3 件需补 2 件
  const again = await changeTo(o, 3, 'chg-2');
  assert.equal(again.status, 'awaiting_payment');
  assert.equal(again.difference, 2 * 1200);
});

test('评审6 P2-1 补款在补记后才到账（改单已付却永远版本不一致）：店主撤销改单，补款原路退回、返库解锁、资金核对一致', async () => {
  const s = await cancelledRefund();
  at(s.t0 + 11 * M + 55 * M);
  const c = await changeTo(s.o, 3, 'chg-1');
  // 顾客已经拉起微信付款（补记前），补记后才付完
  as('alice');
  await changes.payChange('alice', { id: c._id });
  const stockReserved = store().products.p.skus[0].stock;
  await orphanBooked(s);
  const cur = store().order_changes[c._id];
  mock.__state.paidOrders.add(cur.paymentId);
  await finance.verifyPayment(cur.paymentId);
  assert.equal(store().order_changes[c._id].status, 'paid');
  assert.match(store().order_changes[c._id].commitError || '', /版本不一致/);
  // 列表：店员看不到，店主看到可撤销
  await assert.rejects(changeResolve.stuckChanges('staff'), /只有店主/);
  const list = await changeResolve.stuckChanges('boss');
  assert.equal(list.changes.length, 1);
  assert.equal(list.changes[0].id, c._id);
  assert.equal(list.changes[0].canCancel, true);
  assert.ok(list.changes[0].staleReason);
  // 结案：说明必填、店员不能操作
  await assert.rejects(changeResolve.resolveStuckChange('boss', { id: c._id, resolution: 'cancel', note: '' }), /说明/);
  await assert.rejects(
    changeResolve.resolveStuckChange('staff', { id: c._id, resolution: 'cancel', note: '核对过' }),
    /只有店主/,
  );
  const paidBefore = store().orders[s.o._id].paidAmount;
  const refunds = new Set(Object.keys(store().refunds));
  E.wxPay.refund = async () => ({ returnCode: 'SUCCESS', resultCode: 'SUCCESS' });
  const done = await changeResolve.resolveStuckChange('boss', {
    id: c._id,
    resolution: 'cancel',
    note: '补记后报价过时，撤销改单重新报价',
  });
  assert.equal(done.change.status, 'cancelled');
  const o = store().orders[s.o._id];
  assert.equal(o.pendingChangeId, '');
  assert.equal(o.financialLock, false);
  assert.equal(o.paidAmount, paidBefore - 1200, '补款不再计入订单实收');
  assert.ok(!o.paymentIds.includes(cur.paymentId));
  assert.equal(store().products.p.skus[0].stock, stockReserved + 1, '暂占的 1 件返库');
  const late = Object.keys(store().refunds).filter((id) => !refunds.has(id));
  assert.equal(late.length, 1);
  s.statuses.set(store().refunds[late[0]].allocations[0].refundNo, 'SUCCESS');
  await finance.processRefund(late[0]);
  const lr = store().refunds[late[0]];
  assert.equal(lr.purpose, 'late');
  assert.equal(lr.amount, 1200);
  assert.equal(lr.allocations[0].paymentId, cur.paymentId, '原路退回补款');
  assert.equal(lr.status, 'success');
  assert.equal(store().payments[cur.paymentId].automaticRefundRequired, false, '晚到待退已退完');
  // 重复结案幂等
  const again = await changeResolve.resolveStuckChange('boss', { id: c._id, resolution: 'cancel', note: '再点一次' });
  assert.equal(again.alreadyResolved, true);
  // 订单解锁后可以正常退款
  await finance.refundOrder('boss', { id: s.o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }], requestId: 'r6-2' });
  // 逐笔核对：订单累计实收/退款与付款、退款记录一致
  const recon = await finance.fundsReconcile('boss', { day: Date.now() });
  assert.ok(recon.checked.payments >= 2, '当天的付款都核对到了');
  assert.deepEqual(
    recon.anomalies.filter((a) => /^order_/.test(a.kind)),
    [],
  );
});

test('评审6 P2-1 退差价改单被补记打断：不能撤销，店主按原报价生效后解锁', async () => {
  const s = await cancelledRefund();
  at(s.t0 + 11 * M + 55 * M);
  // 2 件改成 0 件以外的减量：先退差价（微信拒绝，改单停在 refunding）
  const c = await changeTo(s.o, 1, 'chg-down');
  assert.equal(c.status, 'refunding');
  const changeRefund = store().refunds[c.refundId];
  assert.equal(changeRefund.status, 'failed');
  await orphanBooked(s);
  assert.ok(store().order_changes[c._id].staleAt > 0);
  // 店主重试退差价成功 → refunded → 生效时版本不一致
  E.wxPay.refund = async () => ({ returnCode: 'SUCCESS', resultCode: 'SUCCESS' });
  at(Date.now() + 11 * M);
  await finance.resolveRefund('boss', { id: c.refundId, resolution: 'retry' });
  for (const a of store().refunds[c.refundId].allocations) s.statuses.set(a.refundNo, 'SUCCESS');
  await finance.maintenance({ deadline: Date.now() + 40e3 });
  await changes.maintenance({ deadline: Date.now() + 40e3 });
  const cur = store().order_changes[c._id];
  assert.equal(cur.status, 'refunded');
  assert.match(cur.commitError || '', /版本不一致/);
  const list = await changeResolve.stuckChanges('boss');
  assert.equal(list.changes[0].canCancel, false);
  await assert.rejects(
    changeResolve.resolveStuckChange('boss', { id: c._id, resolution: 'cancel', note: '撤销' }),
    /差价已退/,
  );
  const versionBefore = store().orders[s.o._id].version;
  const done = await changeResolve.resolveStuckChange('boss', {
    id: c._id,
    resolution: 'apply',
    note: '核对后按原报价生效，多退的一件找顾客追回',
  });
  assert.equal(done.change.status, 'applied');
  const o = store().orders[s.o._id];
  assert.equal(o.pendingChangeId, '');
  assert.equal(o.financialLock, false);
  assert.equal(o.version, versionBefore + 1);
  assert.equal(store().order_changes[c._id].resolutionNote, '核对后按原报价生效，多退的一件找顾客追回');
  assert.equal((await changeResolve.stuckChanges('boss')).changes.length, 0);
});

test('评审6 P2-1 正常处理中的改单不能走店主结案；入口店主专属', async () => {
  const o = await E.livePaid(2);
  const c = await changeTo(o, 3, 'chg-n');
  await assert.rejects(
    changeResolve.resolveStuckChange('boss', { id: c._id, resolution: 'apply', note: '试试' }),
    /正常处理/,
  );
  await assert.rejects(
    changeResolve.resolveStuckChange('boss', { id: c._id, resolution: 'x', note: '试试' }),
    /请选择/,
  );
  as('staff');
  const r = await E.api.main({ action: 'resolveStuckChange', id: c._id, resolution: 'apply', note: '试试' }, {});
  assert.equal(r.ok, false);
  assert.match(r.msg, /只有店主/);
});

test('评审6 P2-1 资金页「未生效的改单」：补款已付可撤销或生效，差价已退只给生效；按钮带说明调用店主结案', async () => {
  const { harness, ev } = require('./mp-harness');
  const { render, findAll, text } = require('./wxml-render');
  const h = harness();
  const calls = [];
  h.api(async (action, params) => {
    calls.push([action, params]);
    if (action === 'financeLedger') return { ledger: [], users: [], topups: [], summary: {} };
    if (action === 'stuckChanges')
      return {
        changes: [
          {
            id: 'C1',
            orderId: 'O1',
            status: 'paid',
            difference: 1200,
            total: 3600,
            canCancel: true,
            canApply: true,
            staleReason: '原报价已过时',
            createdAt: 1,
          },
          {
            id: 'C2',
            orderId: 'O2',
            status: 'refunded',
            difference: -1200,
            total: 1200,
            canCancel: false,
            canApply: true,
            commitError: '改单版本不一致',
            createdAt: 2,
          },
        ],
      };
    if (action === 'resolveStuckChange') return { ok: true };
    return {};
  });
  const p = h.page('admin/finance/finance');
  p.onLoad({});
  await p.load();
  const root = render('admin/finance/finance.wxml', p.data);
  const card = findAll(root, (n) => n.attrs.class === 'card').find((n) => /未生效的改单/.test(text(n)));
  assert.ok(card, '显示未生效的改单');
  const records = findAll(card, (n) => n.attrs.class === 'record');
  assert.equal(records.length, 2);
  assert.match(text(records[0]), /补款 ¥12(\.00)? 已付/);
  assert.match(text(records[0]), /原报价已过时/);
  const ops = (r) => findAll(r, (n) => n.attrs.bindtap === 'resolveStuck').map(text);
  assert.deepEqual(ops(records[0]), ['撤销改单', '按原报价生效']);
  assert.deepEqual(ops(records[1]), ['按原报价生效']);
  assert.match(text(records[1]), /差价 ¥12(\.00)? 已退/);
  h.wx.showModal = (r) => r.success({ confirm: true, content: '核对过，撤销重报' });
  await p.resolveStuck(ev({ id: 'C1', resolution: 'cancel' }));
  const sent = calls.find(([a]) => a === 'resolveStuckChange');
  assert.deepEqual(sent[1], { id: 'C1', resolution: 'cancel', note: '核对过，撤销重报' });
});
