// 评审6 P2-1：钱已经动完（补款已付 / 无差价 / 退差价已到账）却生效失败的改单，由店主在资金页「未生效的改单」结案。
// 典型原因：改单报价后又补记了一笔「撤销后微信仍成功」的退款，订单版本前进，原报价过时，维护重试永远“改单版本不一致”。
// 结案方式：
//   cancel —— 撤销改单：返还暂占库存、解除订单锁；补款（paid）按晚到付款原路退回（订单累计实收扣回，退款不计入订单）。
//            退差价已到账（refunded）的不能撤销：差价已退给顾客，撤销等于白退。
//   apply  —— 按原报价生效：不再要求版本一致（店主核对后确认），说明必填，记在改单上。
// 依赖：common / auth / order-model / stock / change-commit / finance 入口（finance 不反向依赖本模块，不成环）。
const { C, _, bad, now, txn, getDoc, str, logFail } = require('./common');
const { requireOwner } = require('./auth');
const model = require('./order-model');
const stock = require('./stock');
const finance = require('./finance');
const { publicChange, committableIn, commitChange } = require('./change-commit');

const LIST_LIMIT = 50;
/** 列表里要店主结案的改单（纯函数）：生效失败过，或被补记标为报价过时。 */
const isStuck = (c) => (c.commitFails || 0) > 0 || c.staleAt > 0;
/** 店主可选的结案方式（纯函数）：退差价已到账（或退款中）的只能按原报价生效。 */
function choicesOf(c) {
  return { canCancel: ['ready', 'paid'].includes(c.status), canApply: true };
}
async function stuckChanges(operator) {
  await requireOwner(operator);
  const r = await C('order_changes')
    .where({ status: _.in(['ready', 'paid', 'refunded', 'refunding']) })
    .orderBy('createdAt', 'asc')
    .limit(100)
    .get();
  const list = r.data.filter(isStuck).slice(0, LIST_LIMIT);
  return {
    changes: list.map((c) => ({
      ...publicChange(c),
      commitFails: c.commitFails || 0,
      staleAt: c.staleAt || 0,
      staleReason: c.staleReason || '',
      ...choicesOf(c),
    })),
  };
}

/** 撤销：事务内返库、解锁、补款转为晚到待退（订单累计实收扣回）；返回需要原路退回的付款记录。 */
async function cancelStuck(id, operator, note) {
  return txn(async (tx) => {
    const c = await finance.read(tx, 'order_changes', id);
    if (!c || c.status === 'cancelled') return { done: true };
    if (!['ready', 'paid'].includes(c.status))
      bad(c.status === 'applied' ? '改单已经生效' : '差价已退给顾客的改单不能撤销，请选择「按原报价生效」');
    const o = await finance.read(tx, 'orders', c.orderId);
    if (!o || o.pendingChangeId !== id) bad('订单改单状态不一致');
    await stock.adjustStock(tx, o, c.reservedItems || [], 'return');
    const unlock = { pendingChangeId: '', financialLock: false };
    let late = null;
    if (c.status === 'paid' && c.paymentId) {
      const p = await finance.read(tx, 'payments', c.paymentId);
      if (p && p.status === 'paid' && p.automaticRefundRequired === undefined) {
        // 与晚到付款同一口径：付款不再计入订单（逐笔核对只算 automaticRefundRequired 未设置的付款），随后自动原路退回。
        await tx
          .collection('payments')
          .doc(p._id)
          .update({ data: { automaticRefundRequired: true, lateResolution: 'change_cancelled' } });
        unlock.paidAmount = (o.paidAmount || o.total) - p.amount;
        unlock.paymentIds = (o.paymentIds || []).filter((x) => x !== p._id);
        late = { ...p, _id: p._id, automaticRefundRequired: true };
      }
    }
    await tx
      .collection('orders')
      .doc(o._id)
      .update({ data: { ...unlock, ...model.statusAfterUnlock(o, unlock) } });
    await tx
      .collection('order_changes')
      .doc(id)
      .update({
        data: {
          status: 'cancelled',
          cancelledAt: now(),
          cancelReason: 'owner_stuck',
          resolvedBy: operator,
          resolvedAt: now(),
          resolutionNote: note,
          ...(late ? { supplementRefund: true } : {}),
        },
      });
    return { late };
  });
}

/**
 * 店主结案生效失败的改单（店主专属）：resolution=cancel（撤销，补款原路退回）或 apply（按原报价生效），说明必填。
 * 幂等：已撤销/已生效的直接返回当前状态。
 */
async function resolveStuckChange(operator, { id, resolution, note } = {}) {
  await requireOwner(operator);
  id = str(id, 64);
  note = str(note, 200);
  if (!['cancel', 'apply'].includes(resolution)) bad('请选择撤销改单或按原报价生效');
  if (note.length < 2) bad('请填写核对说明');
  const c = await getDoc('order_changes', id);
  if (!c) bad('改单不存在');
  if (['applied', 'cancelled'].includes(c.status)) return { ok: true, alreadyResolved: true, change: publicChange(c) };
  if (!isStuck(c)) bad('这笔改单还在正常处理，请稍后再看');
  if (resolution === 'cancel') {
    const { late } = await cancelStuck(id, operator, note);
    // 原路退回失败不影响结案：付款已标晚到待退，资金维护按 automaticRefundRequired 继续退并告警。
    if (late) await finance.refundLatePayment(late).catch(logFail('stuck-change-refund', late._id));
  } else {
    const ok = await txn(async (tx) => committableIn(tx, await finance.read(tx, 'order_changes', id)));
    if (!ok) bad('改单的钱还没处理完，暂不能生效');
    await commitChange(id, {
      force: true,
      forceData: { forcedBy: operator, forcedAt: now(), resolutionNote: note, commitError: '' },
    });
  }
  return { ok: true, change: publicChange(await getDoc('order_changes', id)) };
}

module.exports = { isStuck, choicesOf, stuckChanges, resolveStuckChange };
