const app = getApp();
const api = require('../../utils/api');
const cart = require('../../utils/cart');
const { parseScene } = require('../../utils/util');

const MODES = ['dinein', 'takeout'];
/** 老链接里的 mode=mail 已经改成外卖；未知值回退堂食 */
const normalMode = (m) => (['pickup', 'delivery', 'mail', 'takeout'].includes(m) ? 'takeout' : 'dinein');

Page({
  data: {
    mode: 'dinein',
    tableId: '',
    tableName: '',
    settings: null,
    loading: true,
    categories: [],
    sections: [], // [{ cat, products }]
    activeCat: 0,
    scrollInto: '',
    sum: { count: 0, total: 0, lines: [], byProduct: {}, bySku: {} },
    cartOpen: false,
    trayLift: false, // 托盘条临时浮在抽屉上面（展开 / 收起动画期间）
    detail: null, // 当前打开的商品
    detailSku: 0,
    detailQty: 1,
  },

  onLoad(options) {
    if (options.scene) app.applyScene({ scene: options.scene });
    if (options.mode) app.globalData.menuMode = normalMode(options.mode);
  },

  async onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 1 });
    await app.ready;
    const g = app.globalData;
    g.menuMode = normalMode(g.menuMode);
    const stale = !this.loadedAt || Date.now() - this.loadedAt > 45 * 60e3;
    const modeChanged = g.menuMode !== this.data.mode || !this.loaded || stale;
    this.setData({ mode: g.menuMode, tableId: g.tableId, settings: g.settings });
    if (g.tableId && !g.tableName) this.loadTable(g.tableId);
    else this.setData({ tableName: g.tableName });
    if (modeChanged) this.loadMenu();
    else this.refreshCart();
  },

  onHide() {
    clearTimeout(this.liftTimer);
    if (this.data.cartOpen || this.data.trayLift) this.setData({ cartOpen: false, trayLift: false });
  },
  onUnload() {
    clearTimeout(this.liftTimer);
  },
  onPullDownRefresh() {
    this.loadMenu().then(() => wx.stopPullDownRefresh());
  },

  async loadTable(id) {
    try {
      const t = await api.call('table', { id }, { silent: true });
      app.globalData.tableName = t.name;
      this.setData({ tableName: t.name });
    } catch (e) {
      app.globalData.tableId = '';
      this.setData({ tableId: '', tableName: '' });
      wx.showToast({ title: '桌码无效，请重新扫码', icon: 'none' });
    }
  },

  async loadMenu() {
    const mode = this.data.mode,
      seq = (this.menuSeq = (this.menuSeq || 0) + 1);
    this.loaded = true;
    this.setData({ loading: true });
    try {
      const { categories, products } = await api.call('menu', { mode });
      if (seq !== this.menuSeq || mode !== this.data.mode) return;
      const sections = categories
        .map((c) => ({
          cat: c,
          products: products.filter(
            (p) =>
              (p.categoryId || '') === c._id || (!c._id && !categories.find((x) => x._id && x._id === p.categoryId)),
          ),
        }))
        .filter((s) => s.products.length);
      this.products = products;
      this.loadedAt = Date.now();
      cart.sync(mode, products);
      this.setData({ categories: sections.map((s) => s.cat), sections, activeCat: 0, loading: false });
      this.refreshCart();
      wx.nextTick(() => this.measure());
    } catch (e) {
      if (seq === this.menuSeq) this.setData({ loading: false });
    }
  },

  // 记录每个分类区块的位置，用于右侧滚动时联动左侧
  measure() {
    wx.createSelectorQuery()
      .in(this)
      .selectAll('.section')
      .boundingClientRect()
      .select('.goods')
      .boundingClientRect()
      .exec((r) => {
        if (!r || !r[0] || !r[1]) return;
        const base = r[1].top;
        this.tops = r[0].map((x) => x.top - base);
      });
  },

  onGoodsScroll(e) {
    if (!this.tops || this.lockScroll) return;
    const y = e.detail.scrollTop + 10;
    let i = 0;
    this.tops.forEach((t, k) => {
      if (y >= t) i = k;
    });
    if (i !== this.data.activeCat) this.setData({ activeCat: i });
  },

  tapCat(e) {
    const i = e.currentTarget.dataset.i;
    this.lockScroll = true;
    this.setData({ activeCat: i, scrollInto: 'sec-' + i });
    setTimeout(() => (this.lockScroll = false), 400);
  },

  switchMode(e) {
    const mode = e.currentTarget.dataset.mode;
    if (mode === this.data.mode) return;
    app.globalData.menuMode = mode;
    this.setData({ mode, cartOpen: false, scrollInto: 'top' });
    this.loadMenu();
  },

  scanTable() {
    // 开发版 / 体验版仅对店员开放快速选桌；普通顾客和微信审核员始终拉起真实扫桌码
    const env = wx.getAccountInfoSync().miniProgram.envVersion;
    if (env !== 'release' && app.globalData.isAdmin) {
      api
        .call('tableList')
        .then((list) => {
          if (!list.length) return wx.showToast({ title: '先在店铺管理里添加桌台', icon: 'none' });
          wx.showActionSheet({
            itemList: list.map((t) => '[测试] ' + t.name).slice(0, 6),
            success: ({ tapIndex }) => {
              const t = list[tapIndex];
              Object.assign(app.globalData, { tableId: t._id, tableName: t.name });
              this.setData({ tableId: t._id, tableName: t.name });
            },
          });
        })
        .catch(() => wx.showToast({ title: '测试选桌仅店员可用，请扫桌码', icon: 'none' }));
      return;
    }
    wx.scanCode({
      onlyFromCamera: true,
      success: (res) => {
        const path = res.path || '';
        const m = path.match(/scene=([^&]+)/);
        const s = m ? parseScene(m[1]) : {};
        if (!s.t) {
          wx.showToast({ title: '这不是本店的桌码哦', icon: 'none' });
          return;
        }
        app.globalData.tableId = s.t;
        app.globalData.tableName = '';
        this.setData({ tableId: s.t });
        this.loadTable(s.t);
      },
    });
  },

  // ---------- 购物车 ----------
  refreshCart() {
    const sum = cart.summary(this.data.mode);
    const keep = this.data.cartOpen && sum.count > 0;
    this.setData({ sum, cartOpen: keep, trayLift: keep });
    const bar = typeof this.getTabBar === 'function' && this.getTabBar();
    if (bar) bar.setData({ badge: sum.count });
  },

  lineOf(p, sku) {
    return {
      productId: p._id,
      skuId: sku.id,
      name: p.name,
      skuName: sku.name,
      price: sku.price,
      image: p.images[0] || '',
      max: sku.stock,
    };
  },

  findProduct(id) {
    return this.products.find((p) => p._id === id);
  },

  // 列表上的 +/-：单规格直接加，多规格打开详情选规格
  quickChange(e) {
    const p = this.findProduct(e.currentTarget.dataset.id);
    const { delta } = e.detail;
    if (p.skus.length > 1) {
      if (delta > 0) this.openDetail({ currentTarget: { dataset: { id: p._id } } });
      else this.setData({ cartOpen: true });
      return;
    }
    cart.change(this.data.mode, this.lineOf(p, p.skus[0]), delta);
    this.refreshCart();
  },

  cartChange(e) {
    const { pid, sid } = e.currentTarget.dataset;
    const l = this.data.sum.lines.find((x) => x.productId === pid && x.skuId === sid);
    cart.change(this.data.mode, l, e.detail.delta);
    this.refreshCart();
  },

  toggleCart() {
    if (!this.data.sum.count) return;
    if (this.data.cartOpen) return this.closeCart();
    clearTimeout(this.liftTimer);
    this.setData({ cartOpen: true, trayLift: true });
  },
  // 收起时托盘条继续压在上面，等滑下去了再放回去，动画就不会从托盘条上面滑过
  closeCart() {
    this.setData({ cartOpen: false });
    clearTimeout(this.liftTimer);
    this.liftTimer = setTimeout(() => this.setData({ trayLift: false }), 320);
  },
  clearCart() {
    wx.showModal({
      title: '清空托盘？',
      confirmText: '清空',
      confirmColor: '#c9573d',
      success: (r) => {
        if (r.confirm) {
          cart.clear(this.data.mode);
          this.refreshCart();
        }
      },
    });
  },

  // ---------- 商品详情 ----------
  openDetail(e) {
    const p = this.findProduct(e.currentTarget.dataset.id);
    const i = Math.max(
      0,
      p.skus.findIndex((s) => s.stock == null || s.stock > 0),
    );
    this.setData({ detail: p, detailSku: i, detailQty: 1 });
  },
  closeDetail() {
    this.setData({ detail: null });
  },
  pickSku(e) {
    this.setData({ detailSku: e.currentTarget.dataset.i, detailQty: 1 });
  },
  detailQtyChange(e) {
    this.setData({ detailQty: e.detail.value });
  },
  previewImg(e) {
    const urls = ((this.data.detail && this.data.detail.images) || []).filter((u) => /^https?:\/\//.test(u));
    if (!urls.length) return;
    const current = urls.includes(e.currentTarget.dataset.src) ? e.currentTarget.dataset.src : urls[0];
    wx.previewImage({ current, urls });
  },
  addDetail() {
    const { detail, detailSku, detailQty } = this.data;
    const sku = detail.skus[detailSku];
    if (cart.change(this.data.mode, this.lineOf(detail, sku), detailQty)) {
      this.setData({ detail: null });
      this.refreshCart();
      wx.vibrateShort({ type: 'light' });
    }
  },

  checkout() {
    const { mode, sum, tableId } = this.data;
    if (!sum.count) return;
    if (mode === 'dinein' && !tableId) {
      wx.showModal({
        title: '先扫一下桌码',
        content: '扫码后我们才知道把餐点送到哪张桌子',
        confirmText: '去扫码',
        success: (r) => r.confirm && this.scanTable(),
      });
      return;
    }
    this.setData({ cartOpen: false });
    wx.navigateTo({ url: `/pages/checkout/checkout?source=menu&mode=${mode}` });
  },

  onShareAppMessage() {
    return { title: '十一的面包 · 今天烤了这些', path: '/pages/menu/menu?mode=takeout' };
  },
});
