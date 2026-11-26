// 会员充值：钱包页、创建充值单、充值付款与确认。
const { C, bad, now, txn, getDoc, getSettings } = require('../common');
const pay = require('../pay');
const shop = require('../../shop.config');
const { money, operationId, read } = require('./base');
const { walletSummary } = require('./wallet');
const { publicLedgerRow, publicTopup } = require('./views');
const { ensurePayment } = require('./payment-docs');
const { payRecord, verifyPayment } = require('./payments');
async function wallet(openid) {
  const [u, s, rows, topups] = await Promise.all([
    getDoc('users', openid),
    getSettings(),
    C('ledger').where({ openid }).orderBy('createdAt', 'desc').limit(50).get(),
    C('topups').where({ openid }).orderBy('createdAt', 'desc').limit(30).get(),
  ]);
  const summary = walletSummary(u || {});
  const netConsumption = (u && u[pay.isMock() ? 'mockNetConsumption' : 'netConsumption']) || 0;
  const level = (u && u[pay.isMock() ? 'mockMemberLevel' : 'memberLevel']) || {
    id: 'base',
    name: '普通会员',
    threshold: 0,
  };
  return {
    ...summary,
    mock: pay.isMock(),
    netConsumption,
    level,
    levels: s.memberLevels,
    nextLevel: s.memberLevels.find((l) => l.threshold > Math.max(netConsumption, level.threshold)) || null,
    rechargeOpen: s.rechargeOpen && s.topupTiers.length > 0 && !pay.unavailable(),
    topupTiers: s.topupTiers,
    ledger: rows.data.map(publicLedgerRow),
    topups: topups.data.map(publicTopup),
  };
}
async function createTopup(openid, { amount, requestId }) {
  const s = await getSettings();
  amount = money(amount);
  if (!s.rechargeOpen || !s.topupTiers.includes(amount) || pay.unavailable()) bad('充值尚未开放或档位无效');
  const id = operationId('T', openid, '', requestId);
  return txn(async (tx) => {
    const old = await read(tx, 'topups', id);
    if (old) {
      if (old.amount !== amount) bad('同一次充值请求金额不一致');
      return { ...publicTopup({ ...old, _id: id }), id, paymentId: old.paymentId };
    }
    const t = {
      openid,
      amount,
      mock: pay.isMock(),
      status: 'unpaid',
      consumedAmount: 0,
      refundedAmount: 0,
      createdAt: now(),
      expireAt: now() + shop.UNPAID_TIMEOUT_MIN * 60e3,
      paymentId: id,
    };
    await tx.collection('topups').doc(id).set({ data: t });
    await ensurePayment(tx, {
      id,
      openid,
      amount,
      purpose: 'topup',
      targetId: id,
      expireAt: t.expireAt,
      title: '十一的面包余额充值',
    });
    return { ...publicTopup({ _id: id, ...t }), id, paymentId: id };
  });
}
async function payTopup(openid, { id }, ctx) {
  const t = await getDoc('topups', id);
  if (!t || t.openid !== openid) bad('充值单不存在');
  return payRecord(openid, t.paymentId, 'wechat', ctx);
}
async function confirmTopup(openid, { id }) {
  const t = await getDoc('topups', id);
  if (!t || t.openid !== openid) bad('充值单不存在');
  if (t.status === 'unpaid') await verifyPayment(t.paymentId);
  return { ...publicTopup(await getDoc('topups', id)), id }; // 顾客侧白名单（P2-4）
}

module.exports = { wallet, createTopup, payTopup, confirmTopup };
