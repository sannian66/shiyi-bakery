const { bad, cnHM, isHM, now } = require('./common');

function orderingStatus(settings, { source = 'menu', mode = 'dinein', fulfillment = 'dinein' } = {}, ts = now()) {
  // 团购按开团时间售卖；开团窗口、预约时间由订单模块单独校验。
  if (source === 'group') return { open: true, reason: '' };
  if (settings.temporarilyClosed && (!settings.pauseUntil || settings.pauseUntil > ts)) {
    return { open: false, reason: settings.pauseReason || '店铺临时暂停接单，请稍后再来' };
  }
  const switches = { dinein: 'dineinOpen', pickup: 'pickupOpen', courier: 'deliveryOpen' };
  if (fulfillment === 'express') return { open: false, reason: '普通点单不支持快递邮寄，请通过团购下单' };
  if (switches[fulfillment] && settings[switches[fulfillment]] === false) {
    return { open: false, reason: ({ dinein: '堂食', pickup: '自取', courier: '跑腿配送' })[fulfillment] + '暂停接单啦' };
  }
  if (!settings.scheduleEnabled) return { open: true, reason: '' };
  const day = new Date(ts + 8 * 3600e3).getUTCDay();
  const hm = cnHM(ts);
  const schedule = Array.isArray(settings.openingHours) ? settings.openingHours : [];
  const today = schedule.find((d) => d.day === day);
  const yesterday = schedule.find((d) => d.day === (day + 6) % 7);
  const open = (today && today.slots || []).some((s) => s.start < s.end ? hm >= s.start && hm < s.end : hm >= s.start)
    || (yesterday && yesterday.slots || []).some((s) => s.start > s.end && hm < s.end);
  return { open: !!open, reason: open ? '' : '现在不在营业接单时间，请在营业时间再来' };
}

function assertOrderingOpen(settings, selection, ts) {
  const status = orderingStatus(settings, selection, ts);
  if (!status.open) bad(status.reason);
}

/**
 * RO20：普通自取只约当天（北京时间）的时间点，不跨午夜。返回不通过的原因，通过返回空串。
 * - 时间早于现在 10 分钟以上：已过（23:55 选 00:10 视为“已过”，提示只能约今天）；
 * - 开了每周营业时段时，所选时间须在今天的营业时段内（跨午夜的时段按当天 start 之后计）。
 */
function pickupTimeProblem(settings, hm, ts = now()) {
  if (!isHM(hm)) return '请选择有效的取货时间';
  const toM = (v) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
  const nowM = toM(cnHM(ts));
  if (toM(hm) < nowM - 10) return nowM >= 23 * 60 && toM(hm) < 60 ? '自取只能预约今天的时间，过了零点请明天再下单' : '这个时间已经过了，换个晚一点的时间吧';
  if (!settings || !settings.scheduleEnabled) return '';
  const day = new Date(ts + 8 * 3600e3).getUTCDay();
  const today = (Array.isArray(settings.openingHours) ? settings.openingHours : []).find((d) => d.day === day);
  const inSlot = (today && today.slots || []).some((s) => (s.start < s.end ? hm >= s.start && hm <= s.end : hm >= s.start));
  return inSlot ? '' : '所选取货时间不在今天的营业时间内，请换一个时间';
}

module.exports = { orderingStatus, assertOrderingOpen, pickupTimeProblem };
