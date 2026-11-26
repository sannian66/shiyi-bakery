// 营业数据：近 7 天 / 近 30 天每天的收入和单数，以及卖得最好的面包
const api = require('../../utils/api');
const { back } = require('../../utils/util');

const RANGES = [
  { days: 7, name: '近 7 天' },
  { days: 30, name: '近 30 天' },
];

/** 纵轴上限：比最大值大一点的整数（1 / 2 / 5 × 10ⁿ 元），刻度好读 */
function niceMax(fen) {
  const yuan = Math.max(1, fen / 100);
  const pow = Math.pow(10, Math.floor(Math.log10(yuan)));
  const m = [1, 2, 5, 10].find((x) => x * pow >= yuan);
  return m * pow * 100;
}

Page({
  data: {
    ranges: RANGES,
    days: 7,
    s: null, // 云端返回的汇总
    bars: [], // 每天一根柱子：{ date, income, count, h 高度百分比, label 横轴上要不要写日期 }
    ticks: [], // 纵轴刻度（分），从上到下
    sel: -1, // 当前点中的是哪一天
    best: [], // 卖得最好的面包：{ name, qty, amount, w 横条长度百分比 }
    table: [], // 每天明细（新的在上）
    showTable: false,
    loading: false,
    loadError: '',
  },

  onShow() {
    this.load();
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },

  switchRange(e) {
    const days = e.currentTarget.dataset.d;
    if (days === this.data.days) return;
    this.setData({ days });
    this.load();
  },

  async load() {
    // 重新加载时保留上一次的图（变淡一点），不闪、不跳
    this.setData({ loading: true });
    try {
      const s = await api.call('stats', { days: this.data.days }, { silent: true });
      const n = s.days.length;
      const max = niceMax(
        Math.max.apply(
          null,
          s.days.map((d) => d.income),
        ),
      );
      const every = n > 10 ? 5 : 1; // 天数多时横轴隔 5 天写一个日期，最后一天（今天）一定写
      const bars = s.days.map((d, i) => ({
        ...d,
        h: d.income > 0 ? Math.max(1.5, (d.income / max) * 100) : 0,
        label: (n - 1 - i) % every === 0,
      }));
      const maxQty = Math.max.apply(null, s.top.map((t) => t.qty).concat(1));
      this.setData({
        s: { ...s, avg: s.averageOrder == null ? (s.count ? Math.round(s.income / s.count) : 0) : s.averageOrder },
        bars,
        ticks: [max, max / 2, 0],
        sel: n - 1,
        best: s.top.map((t) => ({ ...t, w: Math.round((t.qty / maxQty) * 1000) / 10 })),
        table: s.days.slice().reverse(),
        loadError: '',
      });
    } catch (e) {
      if (e.code === 403) return back('/admin/index/index');
      this.setData({ loadError: (e && e.message) || '网络不太好' });
    }
    this.setData({ loading: false });
  },

  pick(e) {
    this.setData({ sel: e.currentTarget.dataset.i });
  },
  step(e) {
    const sel = Math.max(0, Math.min(this.data.bars.length - 1, this.data.sel + Number(e.currentTarget.dataset.d)));
    if (sel !== this.data.sel) this.setData({ sel });
  },
  toggleTable() {
    this.setData({ showTable: !this.data.showTable });
  },
});
