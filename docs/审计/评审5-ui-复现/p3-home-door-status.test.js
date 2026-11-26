// P3 首页“两扇门”的休息/暂停印章只看 dineinOpen / pickupOpen+deliveryOpen 开关（index.wxml:86、93），
// 不看临时暂停与每周营业时段；点单页用 menuStatus 判定已关门。首页说开着、进去说休息中。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

test('临时暂停 / 营业时段外：首页门不盖章，点单页显示关门', () => {
  const ss = require(path.resolve(__dirname, '../../../miniprogram/utils/shop-status.js'));
  const now = Date.UTC(2026, 10, 26, 16, 0, 0); // 北京时间 00:00
  const cases = [
    { temporarilyClosed: true, dineinOpen: true, pickupOpen: true, deliveryOpen: true },
    {
      scheduleEnabled: true,
      openingHours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, slots: [{ start: '08:00', end: '20:00' }] })),
      dineinOpen: true,
      pickupOpen: true,
      deliveryOpen: true,
    },
  ];
  for (const s of cases) {
    const doorDineinClosed = !!(s && !s.dineinOpen); // index.wxml:86 的条件
    const doorTakeoutClosed = !!(s && !s.deliveryOpen && !s.pickupOpen); // index.wxml:93
    assert.equal(doorDineinClosed, false);
    assert.equal(doorTakeoutClosed, false);
    assert.equal(ss.menuStatus(s, 'dinein', now).open, false, '点单页堂食已关');
    assert.equal(ss.menuStatus(s, 'takeout', now).open, false, '点单页外卖已关');
  }
});
