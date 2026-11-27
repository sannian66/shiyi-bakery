// 改单生效：补款入账、无差价或退差价到账之后，把改单落到订单上（返还原商品、更新净消费与流水、解锁并补齐状态）；
// 生效失败记录并按退避交给维护重试。另有改单对外视图 publicChange。
// 从 changes.js 拆出（fix/eng4，评审4-code P2-3）：finance 退款落账/补款入账要调用这里，
// 本模块只依赖 common / order-model / stock / finance 基础与储值子模块，不经 finance 入口和 changes，所以没有循环。
const { C, bad, now, txn, getDoc, getSettings, logError, logFail } = require('./common');
const model = require('./order-model');
const stock = require('./stock');
const { read } = require('./finance/base');
const wallet = require('./finance/wallet');

function publicChange(c) {
  return {
    _id: c._id,
    id: c._id,
    orderId: c.orderId,
    status: c.status,
    difference: c.difference,
    total: c.nextBill.total,
    nextItems: c.nextBill.items,
    nextAddress: c.nextAddress,
    nextRemark: c.nextRemark,
    expireAt: c.expireAt,
    paymentId: c.paymentId || '',
    refundId: c.refundId || '',
    createdAt: c.createdAt,
    appliedAt: c.appliedAt || 0,
    commitError: c.commitError || '',
    notifyStatus: c.notifyStatus || '',
    notifyError: c.notifyError || '',
  };
}
/**
 * 可以生效的改单状态：ready（无差价）、paid（补款已入账）、refunded（退差价已到账）；
 * 旧数据 refunding 且退款已成功的同样可以生效（O4-P1：退款成功后生效失败不再永久锁单）。
 */
const COMMITTABLE = ['ready', 'paid', 'refunded'];
/** 改单的钱已经动完、可以生效（纯读，事务内）：ready/paid/refunded，或旧数据 refunding 且退款已成功。 */
async function committableIn(tx, c) {
  if (!c) return false;
  if (c.status !== 'refunding') return COMMITTABLE.includes(c.status);
  const r = await read(tx, 'refunds', c.refundId);
  return !!r && r.status === 'success';
}
/**
 * 改单生效。opts.force（评审6 P2-1，只给店主结案 resolveStuckChange 用）：订单版本已被后来的补记推进时，
 * 按店主确认仍以原报价生效，不再要求版本一致（仍要求订单挂着这张改单），生效后版本在当前版本上 +1，并记下店主说明。
 */
async function commitChange(id, opts = {}) {
  const settings = await getSettings();
  return txn(async (tx) => {
    const c = await read(tx, 'order_changes', id);
    if (!c || c.status === 'applied') return false;
    if (!(await committableIn(tx, c))) return false;
    const o = await read(tx, 'orders', c.orderId);
    if (!o || o.pendingChangeId !== id || (!opts.force && (o.version || 0) !== c.oldVersion))
      bad('改单版本不一致，请保持暂停并核对');
    // O5-P3-1：改单后还有商品（如团购 A→B 换品）订单仍有效，返还原商品不减参团人数；改成空单才算退团。
    await stock.adjustStock(tx, o, c.returnedItems, 'return', { leave: !c.nextBill.items.length });
    const delta = c.nextBill.goodsAmount - c.nextBill.discountAmount - c.oldGoodsNet;
    await wallet.changeConsumption(tx, o.openid, delta, settings.memberLevels, !!o.mock);
    await wallet.ledger(tx, 'change-sales-' + id, {
      type: 'sale_adjustment',
      openid: o.openid,
      orderId: o._id,
      changeId: id,
      mock: !!o.mock,
      amount: Math.abs(delta),
      salesDelta: delta,
      note: '改单更新商品净消费',
    });
    const data = {
      ...c.nextBill,
      address: c.nextAddress,
      remark: c.nextRemark,
      pendingChangeId: '',
      financialLock: false,
      version: (opts.force ? o.version || 0 : c.oldVersion) + 1,
      shippingRefundedAmount: c.shippingWaived || 0,
      lastChangeId: id,
      changedAt: now(),
      ...(c.mergedWaived !== undefined ? { mergedShippingRefunded: c.mergedWaived } : {}),
    }; // 评审4 P3-7
    if (!c.nextBill.items.length) {
      data.status = 'refunded';
      data.finishedAt = now();
    }
    Object.assign(data, model.statusAfterUnlock(o, data)); // O13
    await tx.collection('orders').doc(o._id).update({ data });
    await tx
      .collection('order_changes')
      .doc(id)
      .update({ data: { status: 'applied', appliedAt: now(), ...(opts.force ? opts.forceData : {}) } });
    return true;
  });
}
const CHANGE_RETRY_MS = 5 * 60e3;
const CHANGE_RETRY_MAX_MS = 2 * 3600e3;
/** 生效失败的退避：5 分钟起翻倍，最长 2 小时；连续失败次数落库供首页告警。 */
const commitBackoff = (fails) => Math.min(CHANGE_RETRY_MAX_MS, CHANGE_RETRY_MS * 2 ** Math.max(0, fails - 1));
async function deferCommit(c, e) {
  await logError('change-commit', c._id, e);
  const fails = (c.commitFails || 0) + 1;
  await C('order_changes')
    .doc(c._id)
    .update({
      data: {
        nextCheckAt: now() + commitBackoff(fails),
        commitError: String((e && e.message) || '改单生效失败').slice(0, 100),
        commitFails: fails,
        commitFailedAt: now(),
      },
    })
    .catch(logFail('change-commit-defer', c._id));
}
/**
 * O4-P1：钱已经动了（补款入账或退差价成功）之后再让改单生效。生效失败不向上抛（钱已到账，不能让调用方以为没退/没收），
 * 记录 commitError 并按退避交给维护重试；维护和首页告警都按状态扫描，不会漏掉。
 */
async function commitOrDefer(id) {
  try {
    return await commitChange(id);
  } catch (e) {
    const c = await getDoc('order_changes', id).catch(logFail('change-commit-read', id));
    if (c) await deferCommit(c, e);
    else await logError('change-commit', id, e);
    return false;
  }
}
/** 退差价确认成功：改单从 refunding 标为 refunded（事务内、幂等），之后由生效或维护推进；供 finance 退款落账事务调用。 */
async function markRefundedIn(tx, changeId, refundId) {
  const c = await read(tx, 'order_changes', changeId);
  if (!c || c.status !== 'refunding' || c.refundId !== refundId) return false;
  await tx
    .collection('order_changes')
    .doc(changeId)
    .update({ data: { status: 'refunded', refundedAt: now() } });
  return true;
}
module.exports = {
  publicChange,
  COMMITTABLE,
  committableIn,
  commitChange,
  CHANGE_RETRY_MS,
  CHANGE_RETRY_MAX_MS,
  commitBackoff,
  deferCommit,
  commitOrDefer,
  markRefundedIn,
};
