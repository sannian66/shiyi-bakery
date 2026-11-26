// 复现 G-1 用：把 Date.now 固定到 FAKE_AT 指定的时刻起走（只用于子进程，不影响正式测试）。
const real = Date.now.bind(Date);
const start = real();
const at = Date.parse(process.env.FAKE_AT || '');
if (Number.isFinite(at)) Date.now = () => at + (real() - start);
