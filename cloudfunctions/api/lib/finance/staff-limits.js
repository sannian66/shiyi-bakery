// 店员退款限额（单笔/同一订单/当日累计，超额返回 NEED_OWNER）与撤销退款时扣回累计。
const crypto = require('crypto');
const { bad, now, cnDate } = require('../common');
const shop = require('../../shop.config');
const { read, yuan } = require('./base');
const staffLimit = () => Number(shop.STAFF_REFUND_LIMIT) || 0;
const staffDailyLimit = () =>
  shop.STAFF_DAILY_REFUND_LIMIT === undefined ? staffLimit() * 3 : Number(shop.STAFF_DAILY_REFUND_LIMIT) || 0;
/** 店员单笔退款超过 STAFF_REFUND_LIMIT 需要店主操作；0 或未配置 = 不限制。返回 code:'NEED_OWNER'（RM10）。 */
function assertRefundAllowed(amount, ownerOk) {
  const limit = staffLimit();
  if (limit > 0 && amount > limit && !ownerOk) bad('单笔退款超过 ' + yuan(limit) + '，需要店主操作', 'NEED_OWNER');
}
/**
 * RM3：店员退款三道限额（店主不受限）：单笔、同一订单店员累计、店员当日累计（北京时间）。
 * 在预留退款的同一事务里累加计数，返回 staffCharge 记到退款单上，撤销退款时扣回。
 * parts：[{ order, amount }]，合并退邮费时一次传多单。
 */
async function chargeStaffRefund(tx, { operator, ownerOk, parts }) {
  const limit = staffLimit();
  const daily = staffDailyLimit();
  // R2 P3-3：单笔/单订单（STAFF_REFUND_LIMIT）与当日累计（STAFF_DAILY_REFUND_LIMIT）各自独立生效，任一为 0 只关掉它自己。
  if (ownerOk || (limit <= 0 && daily <= 0)) return null;
  const total = parts.reduce((s, x) => s + x.amount, 0);
  assertRefundAllowed(total, false);
  for (const { order, amount } of parts) {
    if (limit > 0 && order && (order.opRefundTotal || 0) + amount > limit) {
      bad('本单店员累计退款将超过 ' + yuan(limit) + '，需要店主操作', 'NEED_OWNER');
    }
  }
  const day = cnDate();
  const dayId =
    'staff-refund-' + day + '-' + crypto.createHash('sha256').update(String(operator)).digest('hex').slice(0, 16);
  const c = await read(tx, 'counters', dayId);
  const dayTotal = ((c && c.amount) || 0) + total;
  if (daily > 0 && dayTotal > daily) bad('今日店员累计退款将超过 ' + yuan(daily) + '，需要店主操作', 'NEED_OWNER');
  await tx
    .collection('counters')
    .doc(dayId)
    .set({ data: { amount: dayTotal, day, at: now() } });
  for (const { order, amount } of parts) {
    if (order)
      await tx
        .collection('orders')
        .doc(order._id)
        .update({ data: { opRefundTotal: (order.opRefundTotal || 0) + amount } });
  }
  return { dayId, amount: total };
}
/** 撤销退款时扣回店员累计（只扣本单份额与当日计数，不影响已成功的退款）。 */
async function releaseStaffCharge(tx, r, order) {
  const charge = r.staffCharge;
  if (!charge) return;
  const c = await read(tx, 'counters', charge.dayId);
  if (c)
    await tx
      .collection('counters')
      .doc(charge.dayId)
      .update({ data: { amount: Math.max(0, (c.amount || 0) - r.amount) } });
  if (order)
    await tx
      .collection('orders')
      .doc(order._id)
      .update({ data: { opRefundTotal: Math.max(0, (order.opRefundTotal || 0) - r.amount) } });
}

module.exports = { assertRefundAllowed, chargeStaffRefund, releaseStaffCharge };
