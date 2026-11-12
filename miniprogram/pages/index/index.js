const app = getApp();
const api = require('../../utils/api');
const { countdown } = require('../../utils/util');

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

Page({
  data: {
    statusBar: 20,
    settings: null,
    featured: [],
    groups: [],
    dateText: '',
    greeting: '',
  },

  onLoad() {
    const { statusBarHeight } = wx.getWindowInfo();
    const d = new Date();
    const h = d.getHours();
    this.setData({
      statusBar: statusBarHeight,
      dateText: `${d.getMonth() + 1} 月 ${d.getDate()} 日 · 星期${WEEK[d.getDay()]}`,
      greeting: h < 10 ? '早安，第一炉刚出' : h < 14 ? '午安，来块面包吧' : h < 18 ? '下午好，配杯咖啡' : '晚上好，明天见',
    });
  },

  async onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 0 });
    await app.ready;
    this.setData({ settings: app.globalData.settings });
    this.load();
    this.timer = setInterval(() => this.tick(), 1000);
  },
  onHide() { clearInterval(this.timer); },
  onUnload() { clearInterval(this.timer); },

  async onPullDownRefresh() {
    await Promise.all([this.load(), app.refreshSettings().then((s) => this.setData({ settings: s }))]);
    wx.stopPullDownRefresh();
  },

  async load() {
    try {
      const r = await api.call('home', {}, { silent: true });
      this.groupsRaw = r.groups;
      this.setData({ featured: r.featured });
      this.tick();
    } catch (e) {}
  },

  tick() {
    if (!this.groupsRaw) return;
    const t = Date.now();
    this.setData({
      groups: this.groupsRaw.map((g) => ({
        ...g,
        state: t < g.startAt ? 'upcoming' : t >= g.endAt ? 'ended' : 'active',
        cd: t < g.startAt ? countdown(g.startAt - t) : countdown(g.endAt - t),
      })),
    });
  },

  goMenu(e) {
    app.globalData.menuMode = e.currentTarget.dataset.mode;
    wx.switchTab({ url: '/pages/menu/menu' });
  },
  goGroups() { wx.navigateTo({ url: '/pages/groups/groups' }); },
  goGroup(e) { wx.navigateTo({ url: '/pages/group/group?id=' + e.currentTarget.dataset.id }); },
  goProduct(e) {
    const p = this.data.featured[e.currentTarget.dataset.i];
    app.globalData.menuMode = p.dinein ? 'dinein' : p.pickup ? 'pickup' : 'mail';
    wx.switchTab({ url: '/pages/menu/menu' });
  },
  openMap() {
    const s = this.data.settings;
    if (s && s.latitude) wx.openLocation({ latitude: s.latitude, longitude: s.longitude, name: s.shopName, address: s.address });
  },
  call() {
    const s = this.data.settings;
    if (s && s.phone) wx.makePhoneCall({ phoneNumber: s.phone });
  },

  onShareAppMessage() {
    return { title: '十一的面包 · 每天只烤一炉', path: '/pages/index/index' };
  },
  onShareTimeline() {
    return { title: '十一的面包 · 每天只烤一炉' };
  },
});
