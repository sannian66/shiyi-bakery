const pad = (n) => String(n).padStart(2, '0');

function money(fen) {
  const y = (fen || 0) / 100;
  return Number.isInteger(y) ? String(y) : y.toFixed(2).replace(/0$/, '');
}

function time(ts, withYear) {
  if (!ts) return '';
  const d = new Date(ts);
  const s = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return withYear ? `${d.getFullYear()}-${s}` : s;
}

/** 倒计时文本：剩余 ms → 「2 天 3 小时」/「03:12:09」 */
function countdown(ms) {
  if (ms <= 0) return '00:00';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400),
    h = Math.floor((s % 86400) / 3600),
    m = Math.floor((s % 3600) / 60),
    sec = s % 60;
  if (d > 0) return `${d} 天 ${h} 小时`;
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

const STATUS = {
  unpaid: '待付款',
  paid: '已付款',
  shipped: '已发货',
  completed: '已完成',
  cancelled: '已取消',
  refunded: '已退款',
};
const FULFILLMENT = { dinein: '堂食', pickup: '到店自取', courier: '跑腿配送', express: '快递邮寄' };
const PREPARATION = { queued: '待制作', preparing: '制作中', ready: '已备好' };
function fulfillmentOf(o) {
  return o.fulfillment === 'mail'
    ? 'express'
    : o.fulfillment === 'delivery'
      ? 'courier'
      : o.fulfillment ||
        { group: 'express', mail: 'express', delivery: 'courier', pickup: 'pickup', dinein: 'dinein' }[o.type] ||
        'express';
}
function statusText(o) {
  if (o.pendingRefundId) return '退款处理中 · 履约暂停';
  if (
    o.pendingChangeId ||
    o.changeLock ||
    o.activeChangeId ||
    (o.pendingChange && !['applied', 'completed', 'cancelled', 'expired', 'rejected'].includes(o.pendingChange.status))
  )
    return '改单处理中 · 履约暂停';
  if (o.status === 'paid') {
    if (o.shipmentStatus === 'created' || o.shipmentStatus === 'printed' || o.shipmentStatus === 'waiting_pickup')
      return '已创建运单 · 待交寄';
    if (o.shipmentStatus === 'delivering' || o.shipmentStatus === 'picked_up') return '配送中';
    if (['queued', 'waybill_created'].includes(o.logisticsStatus)) return '已安排运单 · 待交寄';
    if (['courier_waiting', 'in_transit'].includes(o.logisticsStatus))
      return o.logisticsStatus === 'courier_waiting' ? '等待骑手接单' : '配送中';
    return PREPARATION[o.preparationStatus] || (o.readyAt ? '已备好' : '待制作');
  }
  if (o.status === 'completed') {
    const f = fulfillmentOf(o);
    return f === 'dinein' ? '已出餐' : f === 'pickup' ? '已取走' : f === 'courier' ? '已送达' : '已完成';
  }
  return STATUS[o.status] || '处理中';
}
const TYPE = { dinein: '堂食', pickup: '自取', delivery: '外卖', mail: '邮寄', group: '团购' };
function decorateOrder(o) {
  const items = o.items || [];
  const fulfillment = fulfillmentOf(o);
  const count = items.reduce((n, i) => n + Math.max(0, i.qty - (i.refundedQty || 0)), 0);
  const source = o.source || (o.type === 'group' ? 'group' : 'menu');
  const pending = o.pendingChange;
  return {
    ...o,
    items,
    fulfillment,
    source,
    statusText: statusText(o),
    typeText: (source === 'group' ? '团购 · ' : '') + (FULFILLMENT[fulfillment] || '订单'),
    inStore: fulfillment === 'dinein' || fulfillment === 'pickup',
    preparationText: PREPARATION[o.preparationStatus] || (o.readyAt ? '已备好' : '待制作'),
    locked: !!(
      o.financialLock ||
      o.pendingRefundId ||
      o.pendingChangeId ||
      o.changeLock ||
      o.activeChangeId ||
      (pending && !['applied', 'completed', 'cancelled', 'expired', 'rejected'].includes(pending.status))
    ),
    pickupTimeText: o.pickupStartAt
      ? time(o.pickupStartAt) + ' — ' + time(o.pickupEndAt)
      : fulfillment === 'pickup'
        ? o.pickupTime
          ? o.pickupTime + ' 来取'
          : '尽快来取'
        : '',
    count,
    createdText: time(o.createdAt),
    paidText: time(o.paidAt),
    shippedText: time(o.shippedAt),
    addressText: o.address
      ? `${o.address.province || ''}${o.address.city || ''}${o.address.district || ''} ${o.address.detail || ''}`
      : '',
  };
}
const LEDGER_LABELS = {
  topup: '充值到账',
  recharge: '充值到账',
  topup_payment: '充值到账',
  order_payment: '订单支付',
  payment: '订单支付',
  sale: '订单收款',
  consume: '余额消费',
  balance_payment: '余额消费',
  balance_consume: '余额消费',
  refund: '订单退款',
  order_refund: '订单退款',
  balance_refund: '退款回余额',
  topup_refund: '充值本金退款',
  adjustment: '余额调整',
  adjust: '余额调整',
  change_payment: '改单补款',
  change_refund: '改单退款',
  sale_adjustment: '商品退款',
};
const ledgerLabel = (type) => LEDGER_LABELS[type] || '资金记录';
const refundLabel = (status) =>
  ({
    pending: '待处理',
    processing: '退款处理中',
    pending_query: '待核对',
    succeeded: '退款成功',
    success: '退款成功',
    completed: '退款成功',
    failed: '退款失败',
    reserved: '已申请',
    cancelled: '已取消',
  })[status] || '处理中';

/** 从扫码 scene 中解析参数：scene=t%3DT1AB → { t: 'T1AB' } */
function parseScene(scene) {
  const out = {};
  decodeURIComponent(scene || '')
    .split('&')
    .forEach((kv) => {
      const [k, v] = kv.split('=');
      if (k) out[k] = v || '';
    });
  return out;
}

module.exports = {
  money,
  time,
  countdown,
  statusText,
  decorateOrder,
  parseScene,
  TYPE,
  pad,
  fulfillmentOf,
  ledgerLabel,
  refundLabel,
};
