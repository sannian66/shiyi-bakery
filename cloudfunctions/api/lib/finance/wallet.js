// 储值余额：用户钱包读写、追加流水 ledger、净消费与会员等级、余额扣款/原路退回、钱包摘要。
const { bad, now, trustedDoc } = require('../common');
const pay = require('../pay');
const { read } = require('./base');
const WALLET_FIELDS = [
  'balance',
  'frozenBalance',
  'walletLots',
  'walletFrozenLots',
  'netConsumption',
  'mockNetConsumption',
  'memberLevel',
  'mockMemberLevel',
  'walletVersion',
];
async function userIn(tx, openid) {
  // 评审5 P2-1：小程序端自写的 users 文档（带 _openid，可能伪造余额）按不存在处理，saveUser 会整文档覆盖
  const found = trustedDoc(await read(tx, 'users', openid));
  const u = found || { _id: openid, role: 'customer', createdAt: now() };
  Object.defineProperty(u, 'existing', { value: !!found, enumerable: false });
  u.balance = Number(u.balance) || 0;
  u.frozenBalance = Number(u.frozenBalance) || 0;
  u.netConsumption = Number(u.netConsumption) || 0;
  u.walletLots = Array.isArray(u.walletLots) ? u.walletLots.map((l) => ({ ...l })) : [];
  const assigned = u.walletLots.reduce((s, l) => s + (l.available || 0), 0);
  // RM14：旧格式余额没有充值批次，来源不明：暂按测试余额隔离（正式订单不能用），同时标 legacy 让对账报出来由店主核对。
  if (u.balance - u.frozenBalance > assigned)
    u.walletLots.push({ topupId: '', available: u.balance - u.frozenBalance - assigned, mock: true, legacy: true });
  return u;
}
async function saveUser(tx, u) {
  u.walletVersion = (u.walletVersion || 0) + 1;
  if (!u.existing) {
    const { _id, ...data } = u;
    await tx.collection('users').doc(_id).set({ data });
    return;
  }
  // 已有用户只更新钱包相关字段，不整文档覆盖角色、店主标记等。
  const data = {};
  WALLET_FIELDS.forEach((k) => {
    if (u[k] !== undefined) data[k] = u[k];
  });
  await tx.collection('users').doc(u._id).update({ data });
}
async function ledger(tx, id, row) {
  if (await read(tx, 'ledger', id)) return;
  const walletDelta = row.walletDelta || row.balanceDelta || 0;
  await tx
    .collection('ledger')
    .doc(id)
    .set({
      data: {
        createdAt: now(),
        amount: 0,
        cashDelta: 0,
        salesDelta: 0,
        mock: pay.isMock(),
        walletDelta,
        balanceDelta: walletDelta,
        ...row,
      },
    });
}
async function changeConsumption(tx, openid, delta, levels, mockMode = pay.isMock()) {
  const u = await userIn(tx, openid);
  const consumptionKey = mockMode ? 'mockNetConsumption' : 'netConsumption';
  const levelKey = mockMode ? 'mockMemberLevel' : 'memberLevel';
  u[consumptionKey] = Math.max(0, (u[consumptionKey] || 0) + delta);
  const reached = (levels || [])
    .filter((l) => l.threshold <= u[consumptionKey])
    .sort((a, b) => b.threshold - a.threshold)[0];
  if (reached && (!u[levelKey] || reached.threshold > u[levelKey].threshold)) u[levelKey] = { ...reached };
  await saveUser(tx, u);
}
/** 余额不足的提示按实际原因区分（评审4-code P3-4）：只有正式订单而另一种余额够付时才提示模拟余额不能用于正式订单。 */
function walletShortMessage(u, amount) {
  const other = u.walletLots
    .filter((l) => !!l.mock !== pay.isMock() && !l.legacy)
    .reduce((sum, l) => sum + (l.available || 0), 0);
  if (!pay.isMock() && other >= amount) return '余额不足：模拟余额不能用于正式订单，请微信全额支付或先充值';
  return '余额不足，请微信全额支付或先充值';
}
async function consumeWallet(tx, u, amount, { includeLegacy = false } = {}) {
  // 店主调减余额（includeLegacy）可以扣旧格式余额，用于把核对过的旧余额转成正式余额。
  const eligible = u.walletLots.filter((l) => !!l.mock === pay.isMock() || (includeLegacy && l.legacy));
  if (includeLegacy) eligible.sort((a, b) => (b.legacy ? 1 : 0) - (a.legacy ? 1 : 0)); // 先扣待核对的旧格式余额
  if (eligible.reduce((sum, l) => sum + (l.available || 0), 0) < amount) bad(walletShortMessage(u, amount));
  let left = amount;
  const allocations = [];
  for (const l of eligible) {
    const n = Math.min(left, l.available || 0);
    if (!n) continue;
    l.available -= n;
    left -= n;
    allocations.push({ topupId: l.topupId || '', amount: n, mock: !!l.mock, ...(l.legacy ? { legacy: true } : {}) });
    if (l.topupId) {
      const t = await read(tx, 'topups', l.topupId);
      if (!t) bad('充值来源需要核对');
      await tx
        .collection('topups')
        .doc(t._id)
        .update({ data: { consumedAmount: (t.consumedAmount || 0) + n } });
    }
    if (!left) break;
  }
  if (left) bad('余额来源需要核对');
  u.balance -= amount;
  await saveUser(tx, u);
  const merged = new Map();
  allocations.forEach((a) => merged.set(a.topupId, (merged.get(a.topupId) || 0) + a.amount));
  return [...merged].map(([topupId, amount]) => ({ topupId, amount, mock: pay.isMock() }));
}
/** RM9：晚到付款按付款方式记账：微信记现金流（模拟单为 0），余额付款记余额扣减；mock 取付款记录自身。 */
function latePaymentLedger(tx, p, transactionId, note, internalNote) {
  const wechat = (p.method || 'wechat') === 'wechat';
  return ledger(tx, 'late-payment-' + p._id, {
    type: wechat ? 'payment' : 'balance_consume',
    openid: p.openid,
    orderId: p.orderId || '',
    paymentId: p._id,
    amount: p.amount,
    paymentMethod: p.method || 'wechat',
    mock: !!p.mock,
    cashDelta: wechat && transactionId !== 'MOCK' && !p.mock ? p.amount : 0,
    walletDelta: wechat ? 0 : -p.amount,
    note,
    ...(internalNote ? { internalNote } : {}),
  });
}
async function restoreWallet(tx, payment, amount) {
  const u = await userIn(tx, payment.openid);
  const returned = { ...(payment.walletReturned || {}) };
  let left = amount;
  const lots = Array.isArray(payment.walletAllocations)
    ? [...payment.walletAllocations].reverse()
    : [{ topupId: '', amount: payment.amount }];
  for (const l of lots) {
    const mockLot = l.mock === undefined ? !!payment.mock : !!l.mock;
    const key = (l.topupId || 'unassigned') + ':' + mockLot;
    const n = Math.min(left, l.amount - (returned[key] || 0));
    if (n <= 0) continue;
    returned[key] = (returned[key] || 0) + n;
    left -= n;
    let target = u.walletLots.find((x) => (x.topupId || '') === (l.topupId || '') && !!x.mock === mockLot);
    if (!target) {
      target = { topupId: l.topupId || '', available: 0, mock: mockLot };
      u.walletLots.push(target);
    }
    target.available += n;
    if (l.topupId) {
      const t = await read(tx, 'topups', l.topupId);
      if (!t) bad('充值退款来源需要核对');
      await tx
        .collection('topups')
        .doc(t._id)
        .update({ data: { consumedAmount: Math.max(0, (t.consumedAmount || 0) - n) } });
    }
    if (!left) break;
  }
  if (left) bad('余额退款构成需要核对');
  u.balance += amount;
  await saveUser(tx, u);
  return returned;
}
function walletSummary(u) {
  const lots = Array.isArray(u.walletLots)
    ? u.walletLots
    : [{ available: Math.max(0, (u.balance || 0) - (u.frozenBalance || 0)), mock: true }];
  const frozen = Array.isArray(u.walletFrozenLots)
    ? u.walletFrozenLots
    : [{ amount: u.frozenBalance || 0, mock: true }];
  const mockMode = pay.isMock();
  const availableBalance = lots.filter((l) => !!l.mock === mockMode).reduce((s, l) => s + (l.available || 0), 0);
  const frozenBalance = frozen.filter((l) => !!l.mock === mockMode).reduce((s, l) => s + (l.amount || 0), 0);
  const testBalance =
    lots.filter((l) => l.mock).reduce((s, l) => s + (l.available || 0), 0) +
    frozen.filter((l) => l.mock).reduce((s, l) => s + (l.amount || 0), 0);
  return {
    balance: availableBalance + frozenBalance,
    availableBalance,
    frozenBalance,
    totalBalance: u.balance || 0,
    testBalance,
  };
}
function memberSummary(u) {
  return {
    _id: u._id,
    nickname: u.nickname || '',
    ...walletSummary(u),
    netConsumption: u[pay.isMock() ? 'mockNetConsumption' : 'netConsumption'] || 0,
    level: u[pay.isMock() ? 'mockMemberLevel' : 'memberLevel'] || { id: 'base', name: '普通会员', threshold: 0 },
  };
}

module.exports = {
  userIn,
  saveUser,
  ledger,
  changeConsumption,
  consumeWallet,
  latePaymentLedger,
  restoreWallet,
  walletSummary,
  memberSummary,
};
