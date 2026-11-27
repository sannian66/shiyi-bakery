const privacy = require('./privacy');

const pad = (n) => String(n).padStart(2, '0');

/**
 * 拨号（评审5-UI P3-6，顾客端首页、联系店家、后台订单共用）：拨号失败（不是用户取消，如平板/PC 微信、模拟器）时
 * 复制号码并提示“没能拨号，号码已复制”，不再毫无反应
 */
function dial(phone) {
  const phoneNumber = String(phone || '');
  if (!phoneNumber) return;
  wx.makePhoneCall({
    phoneNumber,
    fail: (err) => {
      if (/cancel/.test((err && err.errMsg) || '')) return;
      wx.setClipboardData({
        data: phoneNumber,
        success: () => wx.showToast({ title: '没能拨号，号码已复制', icon: 'none' }),
        fail: (e) => privacy.explainFail(e, '复制号码'),
      });
    },
  });
}

function money(fen) {
  const y = (fen || 0) / 100;
  return Number.isInteger(y) ? String(y) : y.toFixed(2).replace(/0$/, '');
}
/** 带符号金额（评审3-UI P3-3），与 fmt.wxs 的 yuan/signed 一致：-¥12.5、+¥12.5 */
const yuan = (fen) => (fen < 0 ? '-¥' : '¥') + money(fen < 0 ? -fen : fen);
const signedYuan = (fen) => (fen > 0 ? '+' : '') + yuan(fen);
/**
 * 店员输入的“元”→ 分（金额格式统一）：只接受数字，最多两位小数，可带 ¥ 和空格；
 * 格式不对返回 NaN（调用方提示），不再像 parseFloat 那样把「12元」「1.234」悄悄当成 12、1.23。
 * allowNegative 只给余额调整这类允许负数的场景。
 */
function parseYuan(input, { allowNegative = false } = {}) {
  const s = String(input == null ? '' : input).replace(/[\s¥￥]/g, '');
  const re = allowNegative ? /^-?\d+(?:\.\d{1,2})?$/ : /^\d+(?:\.\d{1,2})?$/;
  if (!re.test(s)) return NaN;
  const neg = s[0] === '-';
  const [int, dec = ''] = s.replace('-', '').split('.');
  const fen = Number(int) * 100 + Number((dec + '00').slice(0, 2));
  return neg ? -fen : fen;
}
/**
 * 店员输入的数量（库存、每日数量、团购限量）：留空返回 null（不限 / 不补）；只接受非负整数，可带首尾空格，
 * 其余（「12个」「3.5」「1O」、负数、超过9位）返回 NaN 让调用方提示，不再像 parseInt 那样悄悄截断（评审6-UI P3-4）。
 */
function parseCount(input) {
  const s = String(input == null ? '' : input).trim();
  if (s === '') return null;
  return /^\d{1,9}$/.test(s) ? Number(s) : NaN;
}
/** 分 → 输入框里的“元”字符串；空值留空 */
function yuanInput(fen) {
  return fen == null || fen === '' ? '' : money(fen);
}

// —— 北京时间：店铺营业、开团、截团都按 Asia/Shanghai（UTC+8，无夏令时），不随店员手机时区漂移 ——
const CN_OFFSET = 8 * 3600e3;
function cnParts(ts) {
  const d = new Date((ts == null ? Date.now() : Number(ts)) + CN_OFFSET);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
    s: d.getUTCSeconds(),
    wd: d.getUTCDay(),
  };
}
/** 'YYYY-MM-DD'（北京时间） */
function cnDate(ts) {
  const p = cnParts(ts);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}
/** 'HH:mm'（北京时间） */
function cnHM(ts) {
  const p = cnParts(ts);
  return `${pad(p.h)}:${pad(p.mi)}`;
}
/** 北京时间的日期 + 时刻 → 时间戳；date 'YYYY-MM-DD'，hm 'HH:mm' 或 'HH:mm:ss' */
function cnTs(date, hm = '00:00') {
  const [y, m, d] = String(date || '')
    .split('-')
    .map(Number);
  const [h, mi, sec] = String(hm || '00:00')
    .split(':')
    .map(Number);
  if (!y || !m || !d) return 0;
  return Date.UTC(y, m - 1, d, h || 0, mi || 0, sec || 0) - CN_OFFSET;
}

function time(ts, withYear) {
  if (!ts) return '';
  const p = cnParts(ts);
  const s = `${pad(p.m)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}`;
  return withYear ? `${p.y}-${s}` : s;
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
/** 运单状态兼容读取：后端字段尚在调整（logisticsStatus / shipmentStatus / shipment.status），这里统一归成 created | delivering | exception | reship | '' */
const SHIP_CREATED = [
  'created',
  'printed',
  'printing',
  'waiting_pickup',
  'awaiting_pickup',
  'waybill_created',
  'courier_waiting',
  'accepted',
  'dispatched',
];
const SHIP_MOVING = ['delivering', 'picked_up', 'in_transit', 'transit', 'shipping'];
function shipmentState(o) {
  const sh = o && o.shipment && typeof o.shipment === 'object' ? o.shipment : {};
  const raw = (o && (o.shipmentStatus || o.logisticsStatus)) || sh.status || sh.state || sh.logisticsStatus || '';
  if (raw === 'exception' || raw === 'reship') return raw; // 评审4 P2-2：物流异常 / 退回待重发
  return SHIP_CREATED.includes(raw) ? 'created' : SHIP_MOVING.includes(raw) ? 'delivering' : '';
}
function statusText(o) {
  if (o.pendingRefundId) return '退款处理中 · 履约暂停';
  if (o.pendingChange && o.pendingChange.difference > 0 && o.pendingChange.status === 'awaiting_payment')
    return '待补款 · 店家修改了订单'; // 评审4 P2-3
  if (
    o.pendingChangeId ||
    o.changeLock ||
    o.activeChangeId ||
    (o.pendingChange && !['applied', 'completed', 'cancelled', 'expired', 'rejected'].includes(o.pendingChange.status))
  )
    return '改单处理中 · 履约暂停';
  // 评审4 P2-2：物流异常 / 退回待重发，后端 shipmentStatus 已换算
  if (o.status === 'shipped' && o.shipmentStatus === 'exception') return '物流异常 · 店家正在处理';
  if (o.status === 'paid' && o.shipmentStatus === 'reship') return '包裹已退回 · 待重新发货';
  if (o.status === 'paid') {
    const ship = shipmentState(o);
    if (ship === 'created') return '已创建运单 · 待交寄';
    if (ship === 'delivering') return '配送中';
    return PREPARATION[o.preparationStatus] || (o.readyAt ? '已备好' : '待制作');
  }
  if (o.status === 'completed') {
    const f = fulfillmentOf(o);
    return f === 'dinein' ? '已出餐' : f === 'pickup' ? '已取走' : f === 'courier' ? '已送达' : '已完成';
  }
  return STATUS[o.status] || '处理中';
}
const TYPE = { dinein: '堂食', pickup: '自取', delivery: '外卖', mail: '邮寄', group: '团购' };
/** O4-P2：有效截止取订单截止（改团会同步）与店员单独延长的较晚者 */
function pickupTimeText(o, fulfillment) {
  if (o.pickupStartAt)
    return time(o.pickupStartAt) + ' — ' + time(Math.max(o.pickupEndAt || 0, o.pickupExtendedUntil || 0));
  if (fulfillment !== 'pickup') return '';
  return o.pickupTime ? o.pickupTime + ' 来取' : '尽快来取';
}
const timesChangedText = (o) =>
  o.groupTimesChangedAt && ['unpaid', 'paid'].includes(o.status)
    ? '店铺在 ' + time(o.groupTimesChangedAt) + ' 调整了领取/发货时间，请以上面的新时间为准'
    : '';
/**
 * 小票商品行金额（评审5-UI P2-1）：统一显示原价小计（单价×数量），满减等优惠在下方单列“优惠”一行，
 * 逐行相加 = 当前订单金额；顾客端和后台订单详情同一口径。分摊后的实付（netAmount）只在退款时用。
 */
const lineAmountOf = (i) => (i.goodsAmount != null ? i.goodsAmount : (i.price || 0) * (i.qty || 0));
function decorateOrder(o) {
  const items = (o.items || []).map((i) => ({ ...i, lineAmount: lineAmountOf(i) }));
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
    pickupTimeText: pickupTimeText(o, fulfillment),
    timesChangedText: timesChangedText(o),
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
  payment_resolution: '付款结案',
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

/** 防重复请求号：同一次操作重试沿用同一个号，服务端据此去重 */
const requestId = (prefix = 'req') => prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);

/** 页面栈上限 10 层：快满时改用 redirectTo，避免 navigateTo 静默失败 */
const MAX_STACK = 10;
/** 防连点（评审3-UI P2-2）：同一页面地址 800ms 内重复跳转只打开一次，避免双击“去结算”开出两个结算页 */
const NAV_GAP = 800;
let lastNav = { url: '', at: 0 };
function navigate(url) {
  const now = Date.now();
  if (url === lastNav.url && now - lastNav.at < NAV_GAP) return;
  lastNav = { url, at: now };
  const depth = typeof getCurrentPages === 'function' ? getCurrentPages().length : 0;
  if (depth >= MAX_STACK - 1) return wx.redirectTo({ url });
  wx.navigateTo({ url, fail: () => wx.redirectTo({ url, fail: () => wx.reLaunch({ url }) }) });
}

/** 返回上一页；没有上一页（分享、扫码、通知直接进入）时改开 fallback（自查同评审3-UI P3-18） */
function back(fallback) {
  wx.navigateBack({ fail: () => wx.reLaunch({ url: fallback || '/pages/index/index' }) });
}

module.exports = {
  dial,
  back,
  cnParts,
  cnDate,
  cnHM,
  cnTs,
  shipmentState,
  requestId,
  navigate,
  money,
  yuan,
  signedYuan,
  parseYuan,
  parseCount,
  yuanInput,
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
