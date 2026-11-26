// 点单页营业状态（评审2-UI #3）：与云函数 lib/rules.js 的 orderingStatus 同一口径，只用于提示和禁用结算；
// 最终以服务端下单校验为准。时间一律按北京时间。
const { cnParts } = require('./util');

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad = (n) => String(n).padStart(2, '0');
const hmOf = (ts) => {
  const p = cnParts(ts);
  return pad(p.h) + ':' + pad(p.mi);
};

/** 单个履约方式是否开放：{ open, reason } */
function fulfillStatus(s, fulfillment, ts) {
  if (!s) return { open: true, reason: '' };
  if (s.temporarilyClosed && (!s.pauseUntil || s.pauseUntil > ts)) {
    const back = s.pauseUntil ? '，预计 ' + hmOf(s.pauseUntil) + ' 恢复' : '';
    return { open: false, reason: (s.pauseReason || '店铺临时暂停接单') + back, paused: true };
  }
  const key = { dinein: 'dineinOpen', pickup: 'pickupOpen', courier: 'deliveryOpen' }[fulfillment];
  if (key && s[key] === false)
    return {
      open: false,
      reason: { dinein: '堂食', pickup: '自取', courier: '跑腿配送' }[fulfillment] + '暂停接单',
      switchedOff: true,
    };
  if (!s.scheduleEnabled) return { open: true, reason: '' };
  const p = cnParts(ts),
    hm = pad(p.h) + ':' + pad(p.mi);
  const days = Array.isArray(s.openingHours) ? s.openingHours : [];
  const slotsOf = (d) => (days.find((x) => x.day === d) || {}).slots || [];
  const open =
    slotsOf(p.wd).some((x) => (x.start < x.end ? hm >= x.start && hm < x.end : hm >= x.start)) ||
    slotsOf((p.wd + 6) % 7).some((x) => x.start > x.end && hm < x.end);
  return open ? { open: true, reason: '' } : { open: false, reason: '休息中', next: nextOpening(days, p.wd, hm) };
}

/** 下次开始接单的时间文案：今天 / 明天 / 周X HH:MM；一周内都没有时段返回空串 */
function nextOpening(days, wd, hm) {
  for (let i = 0; i < 7; i++) {
    const d = (wd + i) % 7;
    const starts = ((days.find((x) => x.day === d) || {}).slots || [])
      .map((x) => x.start)
      .filter((x) => i > 0 || x > hm)
      .sort();
    if (starts.length) return (i === 0 ? '今天 ' : i === 1 ? '明天 ' : WEEK[d] + ' ') + starts[0];
  }
  return '';
}

/**
 * 点单页模式（dinein / takeout）的营业状态：外卖只要自取或跑腿有一个开着就算开放。
 * short 是印章/按钮上的短语（评审5-UI P3-3）：营业时段外“休息中”，临时暂停或关掉了该方式“暂停接单”；
 * 首页两扇门、点单页关门条与托盘按钮都用它，与 text 同源。
 */
function menuStatus(settings, mode, ts = Date.now()) {
  const list = mode === 'takeout' ? ['pickup', 'courier'] : ['dinein'];
  const all = list.map((f) => fulfillStatus(settings, f, ts));
  if (all.some((x) => x.open)) return { open: true, text: '', short: '' };
  const first = all[0];
  const text = first.next
    ? '休息中 · ' + first.next + ' 开始接单'
    : first.reason === '休息中'
      ? '休息中，暂不接单'
      : first.reason;
  return {
    open: false,
    text: mode === 'takeout' && first.switchedOff ? '外卖暂停接单' : text,
    short: first.paused || first.switchedOff ? '暂停接单' : '休息中',
  };
}

/** 某时刻是否在每周营业时段内（含结束时刻）；与云函数 rules.inSchedule 同一口径。跨午夜时段的凌晨部分算前一天的时段 */
function inSchedule(s, ts, { overnightOnly = false } = {}) {
  const p = cnParts(ts),
    hm = pad(p.h) + ':' + pad(p.mi);
  const days = Array.isArray(s.openingHours) ? s.openingHours : [];
  const slotsOf = (d) => (days.find((x) => x.day === d) || {}).slots || [];
  const fromYesterday = slotsOf((p.wd + 6) % 7).some((x) => x.start > x.end && hm <= x.end);
  if (overnightOnly) return fromYesterday;
  return fromYesterday || slotsOf(p.wd).some((x) => (x.start < x.end ? hm >= x.start && hm <= x.end : hm >= x.start));
}

/**
 * 普通自取可预约的取货时刻（订单分支 O16 反馈）：与云函数 rules.pickupPlan 同一口径。
 * - 今天：从现在（向上取整到 step 分钟）到 23:59，开了营业时段时只列营业时段内的时刻；
 * - 次日凌晨：只有现在正在营业、且今天开始的时段跨过午夜时，才列出次日凌晨到该时段结束的时刻（如 18:00–02:00，23:30 可约 01:00）；
 * - 没开营业时段时只能约今天，不列次日（与后端一致，次日预订是否开放待店主决定）。
 * 返回 [{ hm, at, label }]，提交仍只传 hm（后端按同一规则换算成完整时间戳）。
 */
function pickupOptions(s, ts = Date.now(), step = 15) {
  const settings = s || {};
  const scheduled = !!settings.scheduleEnabled;
  const p = cnParts(ts);
  const dayStart = ts - ((p.h * 60 + p.mi) * 60 + p.s) * 1000 - (ts % 1000);
  const out = [];
  const nowM = p.h * 60 + p.mi;
  for (let m = Math.ceil(nowM / step) * step; m < 24 * 60; m += step) {
    const at = dayStart + m * 60e3;
    if (!scheduled || inSchedule(settings, at))
      out.push({
        hm: pad(Math.floor(m / 60)) + ':' + pad(m % 60),
        at,
        label: '今天 ' + pad(Math.floor(m / 60)) + ':' + pad(m % 60),
      });
  }
  if (scheduled && inSchedule(settings, ts)) {
    // 次日凌晨的时刻必须早于“现在 − 10 分钟”，否则后端会按今天理解
    for (let m = 0; m * 60e3 < (nowM - 10) * 60e3; m += step) {
      const at = dayStart + 86400e3 + m * 60e3;
      if (!inSchedule(settings, at, { overnightOnly: true })) break;
      out.push({
        hm: pad(Math.floor(m / 60)) + ':' + pad(m % 60),
        at,
        label: '次日 ' + pad(Math.floor(m / 60)) + ':' + pad(m % 60),
      });
    }
  }
  return out;
}

module.exports = { menuStatus, fulfillStatus, nextOpening, inSchedule, pickupOptions };
