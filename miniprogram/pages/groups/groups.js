const api = require('../../utils/api');
const { countdown, time } = require('../../utils/util');

Page({
  data: { list: [], loaded: false },
  onShow() {
    this.load();
    this.timer = setInterval(() => this.tick(), 1000);
  },
  onHide() {
    clearInterval(this.timer);
  },
  onUnload() {
    clearInterval(this.timer);
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },
  async load() {
    try {
      this.raw = await api.call('groups');
      this.tick();
    } catch (e) {}
    this.setData({ loaded: true });
  },
  tick() {
    if (!this.raw) return;
    const t = Date.now();
    this.setData({
      list: this.raw.map((g) => ({
        ...g,
        state: g.state === 'ended' || t >= g.endAt ? 'ended' : t < g.startAt ? 'upcoming' : 'active',
        cd: t < g.startAt ? countdown(g.startAt - t) : countdown(g.endAt - t),
        endText: time(g.endAt),
      })),
    });
  },
  open(e) {
    wx.navigateTo({ url: '/pages/group/group?id=' + e.currentTarget.dataset.id });
  },
  onShareAppMessage() {
    return { title: '十一的面包 · 开团啦', path: '/pages/groups/groups' };
  },
});
