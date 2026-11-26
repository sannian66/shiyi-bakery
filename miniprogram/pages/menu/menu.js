const app = getApp();
const api = require('../../utils/api');
const cart = require('../../utils/cart');
const privacy = require('../../utils/privacy');
const { parseScene, navigate } = require('../../utils/util');
const { menuStatus } = require('../../utils/shop-status');
const { lowest } = require('../../utils/price-range');

/** 回到点单页时超过这么久就重新拉菜单（库存、售罄、上下架），评审2-UI #4 */
const STALE_MS = 60e3;

/** 老链接里的 mode=mail 已经改成外卖；未知值回退堂食 */
const normalMode = (m) => (['pickup', 'delivery', 'mail', 'takeout'].includes(m) ? 'takeout' : 'dinein');

const SAFE_KEY = /^[A-Za-z0-9_-]+$/;
/** 托盘汇总的增量 setData（P3-12）：withLines 为 true 时同步明细；结构变化（首次或 id 不能做路径）时整包提交 */
function sumPatch(prev, next, withLines) {
  if (!prev || !prev.byProduct) return { sum: next };
  const patch = {};
  if (prev.count !== next.count) patch['sum.count'] = next.count;
  if (prev.total !== next.total) patch['sum.total'] = next.total;
  const ids = Object.keys(Object.assign({}, prev.byProduct, next.byProduct));
  if (!ids.every((id) => SAFE_KEY.test(id))) return { sum: withLines ? next : { ...next, lines: prev.lines || [] } };
  ids.forEach((id) => {
    if ((prev.byProduct[id] || 0) !== (next.byProduct[id] || 0)) patch['sum.byProduct.' + id] = next.byProduct[id] || 0;
  });
  if (withLines && JSON.stringify(prev.lines || []) !== JSON.stringify(next.lines)) patch['sum.lines'] = next.lines;
  return patch;
}
Page({
  data: {
    mode: 'dinein',
    tableId: '',
    tableName: '',
    settings: null,
    loading: true,
    loadError: '', // 菜单加载失败的原因（与「没上架」区分，U4）
    refreshError: '', // 已有菜单时刷新失败：保留菜单并显示失败条（评审2-UI #2）
    refreshing: false, // 商品栏下拉刷新
    status: { open: true, text: '', short: '' }, // 当前模式的营业状态（评审2-UI #3）；short 为印章/按钮短语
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
    detailMax: 99, // 详情里还能再加的份数（库存 − 托盘已有）
    detailInCart: 0,
  },

  onLoad(options) {
    if (options.scene) app.applyScene({ scene: options.scene });
    if (options.mode) app.globalData.menuMode = normalMode(options.mode);
  },

  async onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 1 });
    await app.ensureLogin();
    const g = app.globalData;
    g.menuMode = normalMode(g.menuMode);
    const modeChanged = g.menuMode !== this.data.mode || !this.loaded;
    const stale = !this.loadedAt || Date.now() - this.loadedAt > STALE_MS;
    if (modeChanged && this.loaded) this.resetMenu(); // 首页门进来换了模式：先清掉旧模式的菜单
    this.setData({
      mode: g.menuMode,
      tableId: g.tableId,
      settings: g.settings,
      status: menuStatus(g.settings, g.menuMode),
    });
    if (g.tableId && !g.tableName) this.loadTable(g.tableId);
    else this.setData({ tableName: g.tableName });
    if (modeChanged || stale) {
      this.loadMenu();
      if (!modeChanged && app.refreshSettings) {
        app
          .refreshSettings()
          .then((s) => s && this.setData({ settings: s, status: menuStatus(s, this.data.mode) }))
          .catch((e) => console.error('refreshSettings', e)); // 设置刷新失败不影响点单，沿用旧设置
      }
    } else {
      this.refreshCart();
      this.openPendingProduct();
    }
  },

  /** 首页“特色商品 / 今日出炉”点进来：菜单就绪后打开该商品详情；当前模式下没有这款时说明原因 */
  openPendingProduct() {
    const id = app.globalData.openProductId;
    if (!id) return;
    app.globalData.openProductId = '';
    const p = this.findProduct(id);
    if (!p) {
      wx.showToast({ title: '这款现在不在当前菜单里，可能已售完', icon: 'none' });
      return;
    }
    this.openDetail({ currentTarget: { dataset: { id } } });
  },

  onHide() {
    clearTimeout(this.liftTimer);
    if (this.data.cartOpen || this.data.trayLift) this.setData({ cartOpen: false, trayLift: false });
  },
  onUnload() {
    clearTimeout(this.liftTimer);
    clearTimeout(this.bumpTimer);
    clearTimeout(this.lockTimer);
  },
  /** 商品栏下拉刷新（页面 disableScroll，用 scroll-view 的 refresher） */
  async onRefresh() {
    this.setData({ refreshing: true });
    const settings = app.refreshSettings ? app.refreshSettings().catch(() => null) : null;
    await this.loadMenu();
    const s = await settings;
    this.setData({ refreshing: false, ...(s ? { settings: s, status: menuStatus(s, this.data.mode) } : {}) });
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
    this.setData({ loading: true, loadError: '', refreshError: '' });
    try {
      const { categories, products: raw } = await api.call('menu', { mode }, { silent: true });
      if (seq !== this.menuSeq || mode !== this.data.mode) return;
      // “起”价取可售规格最低价（评审2-UI #5）
      // 所有规格都售罄（库存 0）才算整件售罄，多规格同样显示售罄印章（评审4-UI P3-15）
      const products = raw.map((p) => {
        const r = lowest(p.skus),
          soldOut = (p.skus || []).length > 0 && p.skus.every((s) => s.stock === 0);
        return { ...p, fromPrice: r.price, priceVaries: r.varies, soldOut };
      });
      const inCat = (c) => (p) =>
        (p.categoryId || '') === c._id || (!c._id && !categories.find((x) => x._id && x._id === p.categoryId));
      // key 供 wx:key 使用（评审3-UI P3-9）：分类 ID，未分类为 'none'
      const sections = categories
        .map((c) => ({ key: c._id || 'none', cat: c, products: products.filter(inCat(c)) }))
        .filter((s) => s.products.length);
      this.products = products;
      this.loadedAt = Date.now();
      const notice = cart.syncNotice(cart.sync(mode, products));
      this.setData({ categories: sections.map((s) => s.cat), sections, activeCat: 0, loading: false });
      this.refreshCart();
      cart.notifyChange(notice); // 托盘被同步修改时告诉顾客（评审2-UI #18）
      wx.nextTick(() => this.measure());
      this.openPendingProduct();
    } catch (e) {
      if (seq !== this.menuSeq) return;
      const msg = e.message || '网络不太好';
      // 已有本模式菜单：保留并显示失败条；没有（首次或刚切换模式）：显示错误态和重试（评审2-UI #2）
      this.setData(
        this.data.sections.length ? { loading: false, refreshError: msg } : { loading: false, loadError: msg },
      );
    }
  },

  /** 切换模式前清掉旧模式的菜单，旧商品不能再加进新模式的托盘（评审2-UI #2） */
  resetMenu() {
    this.menuSeq = (this.menuSeq || 0) + 1;
    this.products = [];
    this.tops = null;
    this.loadedAt = 0;
    this.setData({
      sections: [],
      categories: [],
      activeCat: 0,
      detail: null,
      cartOpen: false,
      trayLift: false,
      loadError: '',
      refreshError: '',
    });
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
    // 先置空再设值（评审3-UI P3-10）：再次点同一分类时 scroll-into-view 值有变化，才会滚回去
    this.setData({ activeCat: i, scrollInto: '' });
    wx.nextTick(() => this.setData({ scrollInto: 'sec-' + i }));
    clearTimeout(this.lockTimer);
    this.lockTimer = setTimeout(() => (this.lockScroll = false), 400);
  },

  switchMode(e) {
    const mode = e.currentTarget.dataset.mode;
    if (mode === this.data.mode) return;
    app.globalData.menuMode = mode;
    this.resetMenu();
    this.setData({ mode, scrollInto: 'top', status: menuStatus(this.data.settings, mode) });
    this.loadMenu();
  },

  scanTable() {
    // 开发版 / 体验版：桌码要发布后才能生成，店员可直接选桌号来测试（tableList 仅店员可调用，F7）；顾客照常扫码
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
        .catch((e) => console.error('tableList', e)); // api.call 已弹出失败提示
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
      fail: (err) => privacy.explainFail(err, '扫码'),
    });
  },

  // ---------- 购物车 ----------
  // 评审4-UI P3-12：只提交变化的数量路径（sum.count / sum.total / sum.byProduct.<id>）；托盘明细 lines 只在托盘打开时提交，
  // 关着时记为待同步，打开托盘再一次性提交。完整汇总留在 this.cartSum 供逻辑使用。
  refreshCart() {
    const sum = cart.summary(this.data.mode);
    sum.lines = sum.lines.map((l) => ({ ...l })); // 托盘行在 cart 里原地修改，复制一份再比较/提交
    const keep = this.data.cartOpen && sum.count > 0;
    this.cartSum = sum;
    const patch = sumPatch(this.data.sum, sum, keep);
    this.linesDirty = !keep;
    if (this.data.cartOpen !== keep) patch.cartOpen = keep;
    if (this.data.trayLift !== keep) patch.trayLift = keep;
    if (Object.keys(patch).length) this.setData(patch);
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

  /** 菜单加载中（含切换模式）或找不到商品时返回 undefined，调用方不再操作托盘 */
  findProduct(id) {
    return (this.products || []).find((p) => p._id === id);
  },

  // 列表上的 +/-：单规格直接加，多规格打开详情选规格
  quickChange(e) {
    const p = this.findProduct(e.currentTarget.dataset.id);
    if (!p) return;
    const { delta } = e.detail;
    if (p.skus.length > 1) {
      if (delta > 0) this.openDetail({ currentTarget: { dataset: { id: p._id } } });
      else this.openCart();
      return;
    }
    cart.change(this.data.mode, this.lineOf(p, p.skus[0]), delta);
    this.refreshCart();
    if (delta > 0) this.bump();
  },
  // 加购反馈：托盘图标轻轻跳一下（U30）
  bump() {
    clearTimeout(this.bumpTimer);
    this.setData({ bump: true });
    this.bumpTimer = setTimeout(() => this.setData({ bump: false }), 320);
  },

  cartChange(e) {
    const { pid, sid } = e.currentTarget.dataset;
    const l = (this.cartSum || this.data.sum).lines.find((x) => x.productId === pid && x.skuId === sid);
    cart.change(this.data.mode, l, e.detail.delta);
    this.refreshCart();
  },

  toggleCart() {
    if (!this.data.sum.count) return;
    if (this.data.cartOpen) return this.closeCart();
    this.openCart();
  },
  openCart() {
    clearTimeout(this.liftTimer);
    const patch = { cartOpen: true, trayLift: true };
    if (this.linesDirty && this.cartSum) {
      patch['sum.lines'] = this.cartSum.lines;
      this.linesDirty = false;
    }
    this.setData(patch);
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
    if (!p) return;
    const i = Math.max(
      0,
      p.skus.findIndex((s) => s.stock == null || s.stock > 0),
    );
    this.setData({ detail: p, detailSku: i, ...this.detailRoom(p, i) });
  },
  /**
   * 详情步进器上限（评审5-UI P3-1）：扣掉托盘里同规格已有的份数；不限库存时 99。
   * detailMax 为 0 表示托盘里已是全部库存，footer 改为不可点的说明
   */
  detailRoom(p, i) {
    const sku = p.skus[i];
    const inCart = cart.qtyOf(this.data.mode, p._id, sku.id);
    const detailMax = sku.stock == null ? 99 : Math.max(0, sku.stock - inCart);
    return { detailMax, detailInCart: inCart, detailQty: detailMax ? 1 : 0 };
  },
  closeDetail() {
    this.setData({ detail: null });
  },
  pickSku(e) {
    const i = e.currentTarget.dataset.i;
    this.setData({ detailSku: i, ...this.detailRoom(this.data.detail, i) });
  },
  detailQtyChange(e) {
    this.setData({ detailQty: Math.max(1, Math.min(this.data.detailMax, e.detail.value)) });
  },
  previewImg(e) {
    if (!e.currentTarget.dataset.src) return; // 没有图片时不打开空预览（评审3-UI P3-11）
    wx.previewImage({ current: e.currentTarget.dataset.src, urls: this.data.detail.images });
  },
  addDetail() {
    const { detail, detailSku, detailQty } = this.data;
    const sku = detail.skus[detailSku];
    if (!detailQty) return;
    if (cart.change(this.data.mode, this.lineOf(detail, sku), detailQty)) {
      this.setData({ detail: null });
      this.refreshCart();
      this.bump();
      wx.vibrateShort({ type: 'light' });
    }
  },

  checkout() {
    const { mode, sum, tableId, status } = this.data;
    if (!sum.count) return;
    if (status && !status.open) return wx.showToast({ title: status.text || '现在不接单', icon: 'none' });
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
    navigate(`/pages/checkout/checkout?source=menu&mode=${mode}`);
  },

  onShareAppMessage() {
    return { title: '十一的面包 · 今天烤了这些', path: '/pages/menu/menu?mode=takeout' };
  },
});
