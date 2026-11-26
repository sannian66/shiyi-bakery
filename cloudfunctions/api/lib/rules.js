const { bad, cnHM, cnDayStart, isHM, now } = require('./common');

const MAIL_CLOSED = '团购邮寄暂停接单啦，可以选择其他领取方式或稍后再来';

function orderingStatus(settings, { source = 'menu', mode = 'dinein', fulfillment = 'dinein' } = {}, ts = now()) {
  // 团购按开团时间售卖；开团窗口、预约时间由订单模块单独校验。
  // 评审4 P2-1：后台「团购邮寄」开关只管团购快递邮寄（mailOpen=false 时报价不可选、下单拒绝）；
  // 团购的堂食/自取/跑腿仍按每团的可选方式与领取窗口，不受普通点单的堂食/自取/外卖开关和临时暂停约束（各团各自截团）。
  if (source === 'group') {
    if (fulfillment === 'express' && settings.mailOpen === false) return { open: false, reason: MAIL_CLOSED };
    return { open: true, reason: '' };
  }
  if (settings.temporarilyClosed && (!settings.pauseUntil || settings.pauseUntil > ts)) {
    return { open: false, reason: settings.pauseReason || '店铺临时暂停接单，请稍后再来' };
  }
  const switches = { dinein: 'dineinOpen', pickup: 'pickupOpen', courier: 'deliveryOpen' };
  if (fulfillment === 'express') return { open: false, reason: '普通点单不支持快递邮寄，请通过团购下单' };
  if (switches[fulfillment] && settings[switches[fulfillment]] === false) {
    return { open: false, reason: { dinein: '堂食', pickup: '自取', courier: '跑腿配送' }[fulfillment] + '暂停接单啦' };
  }
  if (!settings.scheduleEnabled) return { open: true, reason: '' };
  const day = new Date(ts + 8 * 3600e3).getUTCDay();
  const hm = cnHM(ts);
  const schedule = Array.isArray(settings.openingHours) ? settings.openingHours : [];
  const today = schedule.find((d) => d.day === day);
  const yesterday = schedule.find((d) => d.day === (day + 6) % 7);
  const open =
    ((today && today.slots) || []).some((s) => (s.start < s.end ? hm >= s.start && hm < s.end : hm >= s.start)) ||
    ((yesterday && yesterday.slots) || []).some((s) => s.start > s.end && hm < s.end);
  return { open: !!open, reason: open ? '' : '现在不在营业接单时间，请在营业时间再来' };
}

function assertOrderingOpen(settings, selection, ts) {
  const status = orderingStatus(settings, selection, ts);
  if (!status.open) bad(status.reason);
}

/** 某个时刻是否落在每周营业时段内（含结束时刻，用于预约取货）；跨午夜的时段由前一天的条目覆盖凌晨部分。 */
function inSchedule(settings, ts, { overnightOnly = false } = {}) {
  const day = new Date(ts + 8 * 3600e3).getUTCDay(),
    hm = cnHM(ts);
  const schedule = Array.isArray(settings.openingHours) ? settings.openingHours : [];
  const today = schedule.find((d) => d.day === day),
    yesterday = schedule.find((d) => d.day === (day + 6) % 7);
  const fromYesterday = ((yesterday && yesterday.slots) || []).some((s) => s.start > s.end && hm <= s.end);
  if (overnightOnly) return fromYesterday;
  return (
    fromYesterday ||
    ((today && today.slots) || []).some((s) => (s.start < s.end ? hm >= s.start && hm <= s.end : hm >= s.start))
  );
}

/**
 * 普通自取的预约时间（O16 / RO20）：顾客选 HH:MM，换算成完整的北京时间时间戳 at 一并存单。
 * - 先按今天（北京时间）理解；不早于现在 10 分钟（宽限）即可；
 * - 早于现在时，只有今天开始、跨过午夜的营业时段才允许约到次日凌晨（如 18:00–02:00，23:30 选 01:00）；
 *   其他情况仍提示“已经过了 / 只能约今天”，不擅自接受次日预约（次日预订是否开放待店主决定）；
 * - 开了每周营业时段时，预约时刻须在营业时段内（跨午夜时段的凌晨部分算前一天的时段）。
 * 返回 { problem, at }：problem 为空表示通过。
 */
function pickupPlan(settings, hm, ts = now()) {
  if (!isHM(hm)) return { problem: '请选择有效的取货时间', at: 0 };
  const toM = (v) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
  const scheduled = !!(settings && settings.scheduleEnabled);
  const sameDay = cnDayStart(ts) + toM(hm) * 60e3;
  if (sameDay >= ts - 10 * 60e3) {
    return !scheduled || inSchedule(settings, sameDay)
      ? { problem: '', at: sameDay }
      : { problem: '所选取货时间不在今天的营业时间内，请换一个时间', at: 0 };
  }
  const nextDay = sameDay + 86400e3;
  if (scheduled && inSchedule(settings, nextDay, { overnightOnly: true }) && inSchedule(settings, ts))
    return { problem: '', at: nextDay };
  const nowM = toM(cnHM(ts));
  return {
    problem:
      nowM >= 23 * 60 && toM(hm) < 60
        ? '自取只能预约今天的时间，过了零点请明天再下单'
        : '这个时间已经过了，换个晚一点的时间吧',
    at: 0,
  };
}
const pickupTimeProblem = (settings, hm, ts = now()) => pickupPlan(settings, hm, ts).problem;

module.exports = { MAIL_CLOSED, orderingStatus, assertOrderingOpen, pickupPlan, pickupTimeProblem };
