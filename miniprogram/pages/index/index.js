const app = getApp();
const api = require('../../utils/api');
const cart = require('../../utils/cart');
const { countdown, cnParts, navigate, dial } = require('../../utils/util');
const { lowest } = require('../../utils/price-range');
const { menuStatus } = require('../../utils/shop-status');

const HOME_CACHE = 'home_cache_v1';
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
const groupClock = (g, t) => ({
  state: t < g.startAt ? 'upcoming' : t >= g.endAt ? 'ended' : 'active',
  cd: t < g.startAt ? countdown(g.startAt - t) : countdown(g.endAt - t),
});
/** 只返回有变化的路径，例如 { 'groups[0].cd': '03:12' }；没有变化返回 null */
function clockPatch(key, raw, shown, t) {
  const patch = {};
  raw.forEach((g, i) => {
    const next = groupClock(g, t),
      cur = shown[i] || {};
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
    dateText: '', // 月日，如“11 月 26 日”；星期另放 weekText，间隔号用系统字体（评审5-UI P3-8）
    weekText: '',
    // 两扇门的营业状态，与点单页 menuStatus 同一判定（评审5-UI P3-2）
    doors: { dinein: { open: true, text: '', short: '' }, takeout: { open: true, text: '', short: '' } },
    homeError: false,
    homeLoaded: false,
    heroAutoplay: true,
  },

  onLoad() {
    const { statusBarHeight, windowWidth } = wx.getWindowInfo();
    const capsule =
      typeof wx.getMenuButtonBoundingClientRect === 'function' ? wx.getMenuButtonBoundingClientRect() : null;
    this.setData({
      statusBar: statusBarHeight,
      capsuleInset: capsule && capsule.left > 0 && windowWidth ? windowWidth - capsule.left + 12 : 100,
      ...this.datePatch(),
    });
    // 冷启动登录重试成功后刷新店铺状态（评审6-UI P3-3）：门状态、电话地址不再错到切走再回来
    if (typeof app.onLogin === 'function') this.stopLoginWatch = app.onLogin(() => this.onLoginDone());
    // 先用上次的首页内容渲染（评审3-UI P2-4）：特色商品和开团不再晚到后把两扇门推下去；随后静默刷新
    const cached = wx.getStorageSync(HOME_CACHE);
    if (cached && typeof cached === 'object') {
      try {
        this.apply(cached);
      } catch (e) {
        console.warn('home cache', e);
      }
    }
  },

  async onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar())
      this.getTabBar().setData({ selected: 0, badge: cart.trayCount(getApp().globalData.menuMode) });
    // 代次号：await 期间切走或返回，回来的旧流程不再建定时器（F3/C26）
    const gen = (this.showGen = (this.showGen || 0) + 1);
    this.visible = true;
    // 后台保活跨过零点再回来：日期重新算，没变不提交（评审5-UI P3-15）
    const date = this.datePatch();
    if (date) this.setData(date);
    await app.ensureLogin();
    if (gen !== this.showGen || !this.visible) return;
    this.setData({ settings: app.globalData.settings, ...this.doorsPatch(app.globalData.settings, true) });
    this.load();
    this.stopTimer();
    this.timer = setInterval(() => this.tick(), 1000);
  },
  onHide() {
    this.visible = false;
    this.showGen = (this.showGen || 0) + 1;
    this.stopTimer();
  },
  onUnload() {
    this.onHide();
    if (this.stopLoginWatch) this.stopLoginWatch();
  },
  onLoginDone() {
    if (!this.visible) return; // 不在前台：下次 onShow 会读最新设置
    const s = app.globalData.settings;
    this.setData({ settings: s, ...this.doorsPatch(s, true) });
    if (this.data.homeError) this.load();
  },
  stopTimer() {
    clearInterval(this.timer);
    this.timer = null;
  },

  async onPullDownRefresh() {
    await Promise.all([
      this.load(),
      app.refreshSettings().then((s) => this.setData({ settings: s, ...this.doorsPatch(s, true) })),
    ]);
    wx.stopPullDownRefresh();
  },

  async load() {
    try {
      const r = await api.call('home', {}, { silent: true });
      this.apply(r);
      wx.setStorageSync(HOME_CACHE, {
        heroProducts: r.heroProducts,
        heroProduct: r.heroProduct,
        featured: r.featured,
        groups: r.groups,
      });
    } catch (e) {
      // 失败不再静默（RU3）：已有内容时保留，只在门下方给一行可点的重试；没有内容时收起骨架
      this.setData({ homeError: true, homeLoaded: true });
    }
  },

  /** 把 home 接口结果（或缓存）整理成页面数据 */
  apply(r) {
    this.groupsRaw = (r.groups || []).map((g) => {
      const lo = lowest(g.items);
      return { ...g, fromPrice: lo.price, fromOrigin: lo.origin, priceVaries: lo.varies };
    });
    // “起”价统一取可售规格最低价（评审2-UI #5）
    const featured = (r.featured || []).map((p) => {
      const lo = lowest(p.skus);
      return { ...p, fromPrice: lo.price, priceVaries: lo.varies };
    });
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
    const t = Date.now();
    // 团列表只在加载时整体提交一次，之后每秒只改变化的倒计时字段
    const heroIndex = Math.max(
      0,
      heroProducts.findIndex((p) => p._id === currentId),
    );
    this.setData({
      homeError: false,
      homeLoaded: true,
      featured,
      heroProducts,
      heroIndex,
      groups: this.groupsRaw.map((g) => ({ ...g, ...groupClock(g, t) })),
    });
  },

  /** 顾客触摸轮播后不再自动轮换（评审3-UI P3-6） */
  pauseHero() {
    if (this.data.heroAutoplay) this.setData({ heroAutoplay: false });
  },

  /** 首页日期（北京时间）；与当前显示相同返回 null */
  datePatch() {
    const d = cnParts();
    const dateText = `${d.m} 月 ${d.d} 日`,
      weekText = `星期${WEEK[d.wd]}`;
    return dateText === this.data.dateText && weekText === this.data.weekText ? null : { dateText, weekText };
  },
  /** 两扇门的营业状态补丁：只返回变化的门；force 时总返回（换了设置） */
  doorsPatch(settings, force) {
    const t = Date.now(),
      patch = {};
    for (const mode of ['dinein', 'takeout']) {
      const next = menuStatus(settings, mode, t),
        cur = this.data.doors[mode];
      if (force || cur.open !== next.open || cur.text !== next.text || cur.short !== next.short)
        patch['doors.' + mode] = next;
    }
    return patch;
  },

  tick() {
    // 营业时段到点开门/关门：每秒比较，变化才提交
    const doors = this.doorsPatch(this.data.settings);
    if (Object.keys(doors).length) this.setData(doors);
    if (!this.groupsRaw) return;
    const patch = clockPatch('groups', this.groupsRaw, this.data.groups, Date.now());
    if (patch) this.setData(patch);
  },

  goMenu(e) {
    app.globalData.menuMode = e.currentTarget.dataset.mode;
    wx.switchTab({ url: '/pages/menu/menu' });
  },
  goGroups() {
    navigate('/pages/groups/groups');
  },
  goGroup(e) {
    navigate('/pages/group/group?id=' + e.currentTarget.dataset.id);
  },
  onHeroChange(e) {
    this.setData({ heroIndex: Number(e.detail.current) || 0 });
  },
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
    if (s && s.latitude && s.longitude)
      wx.openLocation({ latitude: s.latitude, longitude: s.longitude, name: s.shopName, address: s.address });
  },
  retryHome() {
    this.setData({ homeError: false });
    this.load();
  },
  call() {
    this.setData({ contactOpen: true });
  },
  dial() {
    const phone = this.data.settings && this.data.settings.phone;
    if (!phone) return this.call();
    dial(phone);
  },
  closeContact() {
    this.setData({ contactOpen: false });
  },
  goStory() {
    navigate('/pages/story/story');
  },

  onShareAppMessage() {
    return { title: '十一的面包 · 每天只烤一炉', path: '/pages/index/index' };
  },
  onShareTimeline() {
    return { title: '十一的面包 · 每天只烤一炉' };
  },
});
