// 预加载：把 Date.now 平移到北京时间 SHIYI_CN_HOUR 点（默认 10），保留流逝。用于复现时刻相关的脆弱用例。
const h = Number(process.env.SHIYI_CN_HOUR || 10);
const mi = Number(process.env.SHIYI_CN_MIN || 30);
const real = Date.now.bind(Date);
const t0 = real();
const d = new Date(t0 + 8 * 3600e3);
d.setUTCHours(h, mi, 0, 0);
const target = d.getTime() - 8 * 3600e3;
const off = target - t0;
Date.now = () => real() + off;
