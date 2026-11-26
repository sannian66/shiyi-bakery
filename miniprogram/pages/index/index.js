const app = getApp();
const api = require('../../utils/api');
const cart = require('../../utils/cart');
const { countdown, cnParts } = require('../../utils/util');
const { lowest } = require('../../utils/price-range');

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const groupClock = (g, t) => ({ state: t < g.startAt ? 'upcoming' : t >= g.endAt ? 'ended' : 'active', cd: t < g.startAt ? countdown(g.startAt - t) : countdown(g.endAt - t) });
/** 只返回有变化的路径，例如 { 'groups[0].cd': '03:12' }；没有变化返回 null */
function clockPatch(key, raw, shown, t) {
  const patch = {};
  raw.forEach((g, i) => {
    const next = groupClock(g, t), cur = shown[i] || {};
    if (cur.state !== next.state) patch[`${key}[${i}].state`] = next.state;
    if (cur.cd !== next.cd) patch[`${key}[${i}].cd`] = next.cd;
  });
  return Object.keys(patch).length ? patch : null;
}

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
    homeError: false,
  },

  onLoad() {
    const { statusBarHeight, windowWidth } = wx.getWindowInfo();
    const capsule = typeof wx.getMenuButtonBoundingClientRect === 'function' ? wx.getMenuButtonBoundingClientRect() : null;
    const d = cnParts();
    this.setData({
      statusBar: statusBarHeight,
      capsuleInset: capsule && capsule.left > 0 && windowWidth ? windowWidth - capsule.left + 12 : 100,
      dateText: `${d.m} 月 ${d.d} 日 · 星期${WEEK[d.wd]}`,
    });
  },

  async onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 0, badge: cart.trayCount(getApp().globalData.menuMode) });
    // 代次号：await 期间切走或返回，回来的旧流程不再建定时器（F3/C26）
    const gen = this.showGen = (this.showGen || 0) + 1;
    this.visible = true;
    await app.ensureLogin();
    if (gen !== this.showGen || !this.visible) return;
    this.setData({ settings: app.globalData.settings });
    this.load();
    this.stopTimer();
    this.timer = setInterval(() => this.tick(), 1000);
  },
  onHide() { this.visible = false; this.showGen = (this.showGen || 0) + 1; this.stopTimer(); },
  onUnload() { this.onHide(); },
  stopTimer() { clearInterval(this.timer); this.timer = null; },

  async onPullDownRefresh() {
    await Promise.all([this.load(), app.refreshSettings().then((s) => this.setData({ settings: s }))]);
    wx.stopPullDownRefresh();
  },

  async load() {
    try {
      const r = await api.call('home', {}, { silent: true });
      this.groupsRaw = (r.groups || []).map((g) => {
        const lo = lowest(g.items);
        return { ...g, fromPrice: lo.price, fromOrigin: lo.origin, priceVaries: lo.varies };
      });
      // “起”价统一取可售规格最低价（评审2-UI #5）
      const featured = (r.featured || []).map((p) => { const lo = lowest(p.skus); return { ...p, fromPrice: lo.price, priceVaries: lo.varies }; });
      const candidates = Array.isArray(r.heroProducts) ? r.heroProducts : [r.heroProduct].concat(featured);
      const seen = new Set(), heroProducts = [];
      candidates.forEach((p) => {
        if (!p || !p._id || seen.has(p._id) || p.archived || p.deleted || p.onSale === false || !(p.dinein || p.pickup || p.delivery)) return;
        const skus = (p.skus || []).filter((s) => !s.archived && (s.stock == null || s.stock > 0) && Number.isFinite(Number(s.price)) && Number(s.price) >= 0);
        if (!skus.length) return;
        seen.add(p._id);
        heroProducts.push({ ...p, heroImage: (p.images || [])[0] || '', displayPrice: skus.reduce((price, s) => Math.min(price, Number(s.price)), Infinity), priceFrom: skus.length > 1 });
      });
      const currentId = (this.data.heroProducts[this.data.heroIndex] || {})._id;
      const t = Date.now();
      // 团列表只在加载时整体提交一次，之后每秒只改变化的倒计时字段
      this.setData({ homeError: false, featured, heroProducts, heroIndex: Math.max(0, heroProducts.findIndex((p) => p._id === currentId)), groups: this.groupsRaw.map((g) => ({ ...g, ...groupClock(g, t) })) });
    } catch (e) {
      // 失败不再静默（RU3）：已有内容时保留，只在门下方给一行可点的重试
      this.setData({ homeError: true });
    }
  },

  tick() {
    if (!this.groupsRaw) return;
    const patch = clockPatch('groups', this.groupsRaw, this.data.groups, Date.now());
    if (patch) this.setData(patch);
  },

  goMenu(e) {
    app.globalData.menuMode = e.currentTarget.dataset.mode;
    wx.switchTab({ url: '/pages/menu/menu' });
  },
  goGroups() { wx.navigateTo({ url: '/pages/groups/groups' }); },
  goGroup(e) { wx.navigateTo({ url: '/pages/group/group?id=' + e.currentTarget.dataset.id }); },
  onHeroChange(e) { this.setData({ heroIndex: Number(e.detail.current) || 0 }); },
  goProduct(e) {
    const products = e.currentTarget.dataset.shelf === 'hero' ? this.data.heroProducts : this.data.featured;
    const p = products[e.currentTarget.dataset.i];
    if (!p) return;
    app.globalData.menuMode = p.dinein ? 'dinein' : 'takeout';
    // 首页商品点进来直接打开这款的详情（第三轮 UI P2），菜单页加载好后读取并清掉
    app.globalData.openProductId = p._id;
    wx.switchTab({ url: '/pages/menu/menu' });
  },
  openMap() {
    const s = this.data.settings;
    if (s && s.latitude) wx.openLocation({ latitude: s.latitude, longitude: s.longitude, name: s.shopName, address: s.address });
  },
  retryHome() { this.setData({ homeError: false }); this.load(); },
  call() { this.setData({ contactOpen: true }); },
  dial() {
    const phone = this.data.settings && this.data.settings.phone;
    if (!phone) return this.call();
    wx.makePhoneCall({ phoneNumber: String(phone), fail: () => {} });
  },
  closeContact() { this.setData({ contactOpen: false }); },
  goStory() { wx.navigateTo({ url: '/pages/story/story' }); },

  onShareAppMessage() {
    return { title: '十一的面包 · 每天只烤一炉', path: '/pages/index/index' };
  },
  onShareTimeline() {
    return { title: '十一的面包 · 每天只烤一炉' };
  },
});
