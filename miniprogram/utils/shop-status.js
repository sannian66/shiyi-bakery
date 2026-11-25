// 点单页营业状态（评审2-UI #3）：与云函数 lib/rules.js 的 orderingStatus 同一口径，只用于提示和禁用结算；
// 最终以服务端下单校验为准。时间一律按北京时间。
const { cnParts } = require('./util');

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad = (n) => String(n).padStart(2, '0');
const hmOf = (ts) => { const p = cnParts(ts); return pad(p.h) + ':' + pad(p.mi); };

/** 单个履约方式是否开放：{ open, reason } */
function fulfillStatus(s, fulfillment, ts) {
  if (!s) return { open: true, reason: '' };
  if (s.temporarilyClosed && (!s.pauseUntil || s.pauseUntil > ts)) {
    const back = s.pauseUntil ? '，预计 ' + hmOf(s.pauseUntil) + ' 恢复' : '';
    return { open: false, reason: (s.pauseReason || '店铺临时暂停接单') + back, paused: true };
  }
  const key = { dinein: 'dineinOpen', pickup: 'pickupOpen', courier: 'deliveryOpen' }[fulfillment];
  if (key && s[key] === false) return { open: false, reason: { dinein: '堂食', pickup: '自取', courier: '跑腿配送' }[fulfillment] + '暂停接单', switchedOff: true };
  if (!s.scheduleEnabled) return { open: true, reason: '' };
  const p = cnParts(ts), hm = pad(p.h) + ':' + pad(p.mi);
  const days = Array.isArray(s.openingHours) ? s.openingHours : [];
  const slotsOf = (d) => ((days.find((x) => x.day === d) || {}).slots || []);
  const open = slotsOf(p.wd).some((x) => (x.start < x.end ? hm >= x.start && hm < x.end : hm >= x.start))
    || slotsOf((p.wd + 6) % 7).some((x) => x.start > x.end && hm < x.end);
  return open ? { open: true, reason: '' } : { open: false, reason: '休息中', next: nextOpening(days, p.wd, hm) };
}

/** 下次开始接单的时间文案：今天 / 明天 / 周X HH:MM；一周内都没有时段返回空串 */
function nextOpening(days, wd, hm) {
  for (let i = 0; i < 7; i++) {
    const d = (wd + i) % 7;
    const starts = ((days.find((x) => x.day === d) || {}).slots || []).map((x) => x.start).filter((x) => i > 0 || x > hm).sort();
    if (starts.length) return (i === 0 ? '今天 ' : i === 1 ? '明天 ' : WEEK[d] + ' ') + starts[0];
  }
  return '';
}

/** 点单页模式（dinein / takeout）的营业状态：外卖只要自取或跑腿有一个开着就算开放 */
function menuStatus(settings, mode, ts = Date.now()) {
  const list = mode === 'takeout' ? ['pickup', 'courier'] : ['dinein'];
  const all = list.map((f) => fulfillStatus(settings, f, ts));
  if (all.some((x) => x.open)) return { open: true, text: '' };
  const first = all[0];
  const text = first.next ? '休息中 · ' + first.next + ' 开始接单' : first.reason === '休息中' ? '休息中，暂不接单' : first.reason;
  return { open: false, text: mode === 'takeout' && first.switchedOff ? '外卖暂停接单' : text };
}

module.exports = { menuStatus, fulfillStatus, nextOpening };
