const { bad, cnHM, now } = require('./common');

function orderingStatus(settings, { source = 'menu', mode = 'dinein', fulfillment = 'dinein' } = {}, ts = now()) {
  // 团购按开团时间售卖；开团窗口、预约时间由订单模块单独校验。
  if (source === 'group') return { open: true, reason: '' };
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

module.exports = { orderingStatus, assertOrderingOpen };
