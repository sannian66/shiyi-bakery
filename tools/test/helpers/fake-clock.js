// 统一假时钟（评审5 P3-7）：新写的用例用它固定 Date.now，不再各自 `Date.now = ...`，也不依赖跑测试时的墙钟。
// 业务代码统一用 common.now()（即 Date.now()），所以改 Date.now 就能让业务、内存 SDK 看到同一个时间。
//
//   const { cnAt, freezeClock } = require('./helpers/fake-clock');
//   const clock = freezeClock(cnAt('10:00'));   // 北京时间今天（按真实日期）10:00，时间不再流逝
//   clock.advance(61 * 60e3);                   // 往后拨 61 分钟
//   clock.restore();                            // 用例结束（或 afterEach）复原
'use strict';
const CN_OFFSET_MS = 8 * 3600e3;
const DAY_MS = 24 * 3600e3;
const realNow = Date.now;
let active = null;

/**
 * 北京时间某天某刻的毫秒时间戳。hm 为 'HH:mm' 或 'HH:mm:ss'；day 为 'YYYY-MM-DD'，省略时取真实时钟下的北京日期
 * （只取日期，不取时刻，所以结果与跑测试的钟点无关）。
 */
function cnAt(hm, day) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(hm));
  if (!m) throw new Error('cnAt 时刻格式应为 HH:mm 或 HH:mm:ss：' + hm);
  const date = day || new Date(realNow() + CN_OFFSET_MS).toISOString().slice(0, 10);
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!d) throw new Error('cnAt 日期格式应为 YYYY-MM-DD：' + day);
  return Date.UTC(+d[1], +d[2] - 1, +d[3], +m[1], +m[2], +(m[3] || 0)) - CN_OFFSET_MS;
}

/** 把 Date.now 固定在 t（毫秒）。同一时刻只允许一个假时钟，忘了 restore 时再冻结会先复原上一个。 */
function freezeClock(t) {
  if (!Number.isFinite(t)) throw new Error('freezeClock 需要毫秒时间戳');
  if (active) active.restore();
  let current = t;
  const clock = {
    now: () => current,
    set(v) {
      if (!Number.isFinite(v)) throw new Error('clock.set 需要毫秒时间戳');
      current = v;
      return current;
    },
    advance(ms) {
      current += ms;
      return current;
    },
    restore() {
      if (active === clock) {
        Date.now = realNow;
        active = null;
      }
    },
  };
  Date.now = () => current;
  active = clock;
  return clock;
}

/** 复原真实时钟（afterEach 里调用，没有冻结时什么也不做）。 */
const restoreClock = () => active && active.restore();

module.exports = { cnAt, freezeClock, restoreClock, realNow, CN_OFFSET_MS, DAY_MS };
