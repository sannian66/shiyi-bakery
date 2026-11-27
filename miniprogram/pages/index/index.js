const app = getApp();
const api = require('../../utils/api');
const { countdown } = require('../../utils/util');

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

Page({
  data: {
    statusBar: 20,
    capsuleInset: 100,
    settings: null,
    featured: [],
    heroProducts: [],
    heroIndex: 0,
    contactOpen: false,
    groups: [],
    dateText: '',
  },

  onLoad() {
    const { statusBarHeight, windowWidth } = wx.getWindowInfo();
    const capsule =
      typeof wx.getMenuButtonBoundingClientRect === 'function' ? wx.getMenuButtonBoundingClientRect() : null;
    const d = new Date();
    this.setData({
      statusBar: statusBarHeight,
      capsuleInset: capsule && capsule.left > 0 && windowWidth ? windowWidth - capsule.left + 12 : 100,
      dateText: `${d.getMonth() + 1} 月 ${d.getDate()} 日 · 星期${WEEK[d.getDay()]}`,
    });
  },

  async onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 0 });
    await app.ready;
    this.setData({ settings: app.globalData.settings });
    this.load();
    this.timer = setInterval(() => this.tick(), 1000);
  },
  onHide() {
    clearInterval(this.timer);
  },
  onUnload() {
    clearInterval(this.timer);
  },

  async onPullDownRefresh() {
    await Promise.all([this.load(), app.refreshSettings().then((s) => this.setData({ settings: s }))]);
    wx.stopPullDownRefresh();
  },

  async load() {
    try {
      const r = await api.call('home', {}, { silent: true });
      this.groupsRaw = r.groups || [];
      const featured = r.featured || [];
      const candidates = Array.isArray(r.heroProducts) ? r.heroProducts : [r.heroProduct].concat(featured);
      const seen = new Set(),
        heroProducts = [];
      candidates.forEach((p) => {
        if (
          !p ||
          !p._id ||
          seen.has(p._id) ||
          p.archived ||
          p.deleted ||
          p.onSale === false ||
          !(p.dinein || p.pickup || p.delivery)
        )
          return;
        const skus = (p.skus || []).filter(
          (s) =>
            !s.archived && (s.stock == null || s.stock > 0) && Number.isFinite(Number(s.price)) && Number(s.price) >= 0,
        );
        if (!skus.length) return;
        seen.add(p._id);
        heroProducts.push({
          ...p,
          heroImage: (p.images || [])[0] || '',
          displayPrice: skus.reduce((price, s) => Math.min(price, Number(s.price)), Infinity),
          priceFrom: skus.length > 1,
        });
      });
      const currentId = (this.data.heroProducts[this.data.heroIndex] || {})._id;
      this.setData({
        featured,
        heroProducts,
        heroIndex: Math.max(
          0,
          heroProducts.findIndex((p) => p._id === currentId),
        ),
      });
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
  goGroups() {
    wx.navigateTo({ url: '/pages/groups/groups' });
  },
  goGroup(e) {
    wx.navigateTo({ url: '/pages/group/group?id=' + e.currentTarget.dataset.id });
  },
  onHeroChange(e) {
    this.setData({ heroIndex: Number(e.detail.current) || 0 });
  },
  goProduct(e) {
    const products = e.currentTarget.dataset.shelf === 'hero' ? this.data.heroProducts : this.data.featured;
    const p = products[e.currentTarget.dataset.i];
    if (!p) return;
    app.globalData.menuMode = p.dinein ? 'dinein' : 'takeout';
    wx.switchTab({ url: '/pages/menu/menu' });
  },
  openMap() {
    const s = this.data.settings;
    if (s && s.latitude)
      wx.openLocation({ latitude: s.latitude, longitude: s.longitude, name: s.shopName, address: s.address });
  },
  call() {
    this.setData({ contactOpen: true });
  },
  closeContact() {
    this.setData({ contactOpen: false });
  },
  goStory() {
    wx.navigateTo({ url: '/pages/story/story' });
  },

  onShareAppMessage() {
    return { title: '十一的面包 · 每天只烤一炉', path: '/pages/index/index' };
  },
  onShareTimeline() {
    return { title: '十一的面包 · 每天只烤一炉' };
  },
});
