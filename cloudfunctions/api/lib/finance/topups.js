// 会员充值：钱包页、创建充值单、充值付款与确认。
const crypto = require('crypto');
const { C, _, bad, now, txn, getDoc, getSettings, int } = require('../common');
const pay = require('../pay');
const shop = require('../../shop.config');
const { money, operationId, read } = require('./base');
const { walletSummary } = require('./wallet');
const { publicLedgerRow, publicTopup } = require('./views');
const { ensurePayment } = require('./payment-docs');
const { payRecord, verifyPaymentForClient } = require('./payments');
async function wallet(openid) {
  const [u, s, rows, topups] = await Promise.all([
    getDoc('users', openid),
    getSettings(),
    // 评审6 P3-2：余额明细只看余额有变动、与当前收款模式一致的流水（与会员页过滤同一口径），微信付款等余额不变的行不再挤掉充值记录。
    C('ledger')
      .where({ openid, walletDelta: _.neq(0), mock: pay.isMock() ? true : _.neq(true) })
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get(),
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
/**
 * 评审5 P3-5：未付款充值单上限，与下单同一个 shop.UNPAID_ORDER_LIMIT（默认3张）。
 * counters/unpaid-topups-<openid摘要> 记最近的未付款充值单，同一事务里逐个重读，已付/已关/已过期的不再计入，不用回写计数。
 */
const unpaidTopupSlotId = (openid) =>
  'unpaid-topups-' + crypto.createHash('sha256').update(String(openid)).digest('hex').slice(0, 24);
async function claimUnpaidTopupSlot(tx, openid, id, expireAt) {
  const limit = Math.max(0, int(shop.UNPAID_ORDER_LIMIT));
  if (!limit) return;
  const slot = unpaidTopupSlotId(openid);
  const cur = await read(tx, 'counters', slot);
  const live = [];
  for (const e of (cur && Array.isArray(cur.topups) ? cur.topups : []).slice(-20)) {
    if (!e || !e.id || !(e.expireAt > now())) continue;
    const t = await read(tx, 'topups', e.id);
    if (t && t.status === 'unpaid' && t.openid === openid) live.push({ id: e.id, expireAt: e.expireAt });
  }
  if (live.length >= limit) bad(`你还有 ${live.length} 张未付款的充值单，请先支付或等它过期后再充值`, 'UNPAID_LIMIT');
  await tx
    .collection('counters')
    .doc(slot)
    .set({ data: { kind: 'unpaid-topups', topups: [...live, { id, expireAt }], updatedAt: now() } });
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
    await claimUnpaidTopupSlot(tx, openid, id, t.expireAt);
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
  if (t.status === 'unpaid') await verifyPaymentForClient(t.paymentId);
  return { ...publicTopup(await getDoc('topups', id)), id }; // 顾客侧白名单（P2-4）
}

module.exports = { wallet, createTopup, payTopup, confirmTopup };
