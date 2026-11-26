const api = require('../../utils/api');
const { countdown, time, navigate } = require('../../utils/util');
const { lowest } = require('../../utils/price-range');

const clock = (g, t) => ({
  state: g.state === 'ended' || t >= g.endAt ? 'ended' : t < g.startAt ? 'upcoming' : 'active',
  cd: t < g.startAt ? countdown(g.startAt - t) : countdown(g.endAt - t),
});

Page({
  data: { list: [], loaded: false, loading: false, loadError: '' },
  onShow() {
    this.visible = true;
    this.load();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 1000);
  },
  onHide() {
    this.visible = false;
    clearInterval(this.timer);
    this.timer = null;
  },
  onUnload() {
    this.onHide();
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },
  async load() {
    const seq = (this.loadSeq = (this.loadSeq || 0) + 1);
    this.setData({ loading: true, loadError: '' });
    try {
      const raw = await api.call('groups', {}, { silent: true });
      if (seq !== this.loadSeq) return;
      this.raw = raw;
      const t = Date.now();
      // “起”价取可售商品最低价（评审2-UI #5）
      const list = raw.map((g) => {
        const r = lowest(g.items);
        return {
          ...g,
          ...clock(g, t),
          endText: time(g.endAt),
          fromPrice: r.price,
          fromOrigin: r.origin,
          priceVaries: r.varies,
        };
      });
      this.setData({ list });
    } catch (e) {
      if (seq === this.loadSeq) this.setData({ loadError: e.message || '网络不太好' });
    }
    if (seq === this.loadSeq) this.setData({ loaded: true, loading: false });
  },
  // 每秒只提交变化的倒计时字段（C26），不再整体重提 30 个团
  tick() {
    if (!this.raw) return;
    const t = Date.now(),
      patch = {};
    this.raw.forEach((g, i) => {
      const next = clock(g, t),
        cur = this.data.list[i] || {};
      if (cur.state !== next.state) patch[`list[${i}].state`] = next.state;
      if (cur.cd !== next.cd) patch[`list[${i}].cd`] = next.cd;
    });
    if (Object.keys(patch).length) this.setData(patch);
  },
  open(e) {
    navigate('/pages/group/group?id=' + e.currentTarget.dataset.id);
  },
  onShareAppMessage() {
    return { title: '十一的面包 · 开团啦', path: '/pages/groups/groups' };
  },
});
