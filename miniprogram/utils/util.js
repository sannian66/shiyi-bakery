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
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d > 0) return `${d} 天 ${h} 小时`;
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

const STATUS = {
  unpaid: '待付款', paid: '已付款', shipped: '已发货', completed: '已完成', cancelled: '已取消', refunded: '已退款',
};
function statusText(o) {
  if (o.status === 'paid') return o.type === 'dinein' ? '制作中' : '待发货';
  if (o.status === 'completed' && o.type === 'dinein') return '已出餐';
  return STATUS[o.status] || o.status;
}
const TYPE = { dinein: '堂食', mail: '邮寄', group: '团购' };

function decorateOrder(o) {
  const count = o.items.reduce((n, i) => n + i.qty, 0);
  return {
    ...o,
    statusText: statusText(o),
    typeText: TYPE[o.type],
    count,
    createdText: time(o.createdAt),
    paidText: time(o.paidAt),
    shippedText: time(o.shippedAt),
    addressText: o.address ? `${o.address.province}${o.address.city}${o.address.district} ${o.address.detail}` : '',
  };
}

/** 从扫码 scene 中解析参数：scene=t%3DT1AB → { t: 'T1AB' } */
function parseScene(scene) {
  const out = {};
  decodeURIComponent(scene || '').split('&').forEach((kv) => {
    const [k, v] = kv.split('=');
    if (k) out[k] = v || '';
  });
  return out;
}

module.exports = { money, time, countdown, statusText, decorateOrder, parseScene, TYPE, pad };
