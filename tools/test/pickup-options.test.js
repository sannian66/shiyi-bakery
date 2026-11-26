// 结算页取货时间选项（miniprogram/utils/shop-status.js 的 pickupOptions）与云函数 rules.pickupPlan 同口径：
// 前端列出的每个时刻，后端都接受并换算到同一个时间戳（订单分支 O16 反馈，fix/ui3）。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const rules = require('../../cloudfunctions/api/lib/rules');
const util = require('../../miniprogram/utils/util');
const status = require('../../miniprogram/utils/shop-status');

const everyDay = (slots) => ({
  scheduleEnabled: true,
  openingHours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, slots })),
});
const cases = [
  ['跨午夜 18:00–02:00', everyDay([{ start: '18:00', end: '02:00' }])],
  [
    '两段 09:00–14:00、17:00–23:30',
    everyDay([
      { start: '09:00', end: '14:00' },
      { start: '17:00', end: '23:30' },
    ]),
  ],
  ['未开营业时段', {}],
];
const moments = [
  '2026-11-26 08:00',
  '2026-11-26 12:07',
  '2026-11-26 15:00',
  '2026-11-26 19:00',
  '2026-11-26 23:30',
  '2026-11-26 23:55',
  '2026-11-27 00:20',
  '2026-11-27 01:05',
];

test('前端取货时间选项都被后端 pickupPlan 接受，时间戳一致', () => {
  for (const [name, settings] of cases) {
    for (const m of moments) {
      const ts = util.cnTs(...m.split(' '));
      for (const o of status.pickupOptions(settings, ts)) {
        const plan = rules.pickupPlan(settings, o.hm, ts);
        assert.equal(plan.problem, '', `${name} @${m} ${o.label} 被后端拒绝：${plan.problem}`);
        assert.equal(plan.at, o.at, `${name} @${m} ${o.label} 时间戳不一致`);
      }
    }
  }
});

test('跨午夜营业时可约次日凌晨，选项到时段结束为止', () => {
  const night = cases[0][1];
  const labels = status.pickupOptions(night, util.cnTs('2026-11-26', '23:30')).map((o) => o.label);
  assert.ok(labels.includes('次日 01:00') && labels.includes('次日 02:00') && !labels.includes('次日 02:15'));
  assert.ok(rules.pickupPlan(night, '01:00', util.cnTs('2026-11-26', '23:30')).at === util.cnTs('2026-11-27', '01:00'));
});
