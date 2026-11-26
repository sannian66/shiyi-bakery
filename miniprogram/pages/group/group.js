const api = require('../../utils/api');
const cart = require('../../utils/cart');
const { countdown, time, navigate } = require('../../utils/util');

Page({
  data: {
    g: null,
    loadError: '',
    state: '',
    cd: '',
    sum: { count: 0, total: 0, bySku: {} },
    startText: '',
    endText: '',
    categories: [],
    activeCat: '__all__',
    visibleItems: [],
  },

  onLoad(q) {
    this.id = q.id || (q.scene && decodeURIComponent(q.scene).replace(/^g=/, ''));
    this.scope = 'group:' + this.id;
  },
  onShow() {
    this.hidden = false;
    this.load();
  },
  onHide() {
    this.hidden = true;
    this.loadSeq = (this.loadSeq || 0) + 1;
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
    if (!this.data.g) this.setData({ loadError: '' });
    try {
      const g = await api.call('group', { id: this.id }, { silent: true });
      // 请求返回时页面已隐藏/卸载或又发起了新加载：丢弃，避免泄漏定时器（F3）
      if (seq !== this.loadSeq || this.hidden) return;
      wx.setNavigationBarTitle({ title: g.title });
      const products = new Map();
      g.items.forEach((i) => {
        if (!products.has(i.productId)) products.set(i.productId, { _id: i.productId, name: i.name, skus: [] });
        products.get(i.productId).skus.push({
          id: i.skuId,
          name: i.skuName,
          price: i.price,
          stock: i.stock == null ? null : Math.max(0, i.stock - i.sold),
        });
      });
      cart.notifyChange(cart.syncNotice(cart.sync(this.scope, Array.from(products.values()))));
      const cats = new Map();
      g.items.forEach((i) => cats.set(i.categoryId || '', i.categoryName || '其他'));
      this.setData({
        g,
        startText: time(g.startAt),
        endText: time(g.endAt),
        categories: [{ _id: '__all__', name: '全部' }].concat(Array.from(cats, ([id, name]) => ({ _id: id, name }))),
      });
      this.filterItems();
      this.refreshCart();
      clearInterval(this.timer);
      this.tick();
      this.timer = setInterval(() => this.tick(), 1000);
    } catch (e) {
      if (seq !== this.loadSeq) return;
      if (this.data.g) wx.showToast({ title: e.message || '网络不太好', icon: 'none' });
      else this.setData({ loadError: e.message || '网络不太好' });
    }
  },

  tick() {
    const g = this.data.g;
    if (!g) return;
    const t = Date.now();
    const state = g.state === 'ended' || t >= g.endAt ? 'ended' : t < g.startAt ? 'upcoming' : 'active';
    const cd = state === 'upcoming' ? countdown(g.startAt - t) : state === 'active' ? countdown(g.endAt - t) : '';
    if (state !== this.data.state || cd !== this.data.cd) this.setData({ state, cd });
  },

  filterItems() {
    this.setData({
      visibleItems: this.data.g.items
        .map((i, index) => ({ ...i, originalIndex: index }))
        .filter((i) => this.data.activeCat === '__all__' || (i.categoryId || '') === this.data.activeCat),
    });
  },
  pickCategory(e) {
    this.setData({ activeCat: e.currentTarget.dataset.id });
    this.filterItems();
  },

  refreshCart() {
    this.setData({ sum: cart.summary(this.scope) });
  },

  change(e) {
    const it = this.data.g.items[e.currentTarget.dataset.i];
    cart.change(
      this.scope,
      {
        productId: it.productId,
        skuId: it.skuId,
        name: it.name,
        skuName: it.skuName,
        price: it.price,
        image: it.image,
        max: it.stock == null ? null : it.stock - it.sold,
      },
      e.detail.delta,
    );
    this.refreshCart();
  },

  preview(e) {
    const urls = this.data.g.items.map((i) => i.image).filter(Boolean);
    if (e.currentTarget.dataset.src) wx.previewImage({ current: e.currentTarget.dataset.src, urls });
  },

  join() {
    if (this.data.state !== 'active') return;
    if (!this.data.sum.count) {
      wx.showToast({ title: '先选一下要几份', icon: 'none' });
      return;
    }
    const allowed = this.data.g.allowedFulfillments || ['express'];
    const mode = allowed.some((f) => f !== 'dinein') ? 'takeout' : 'dinein';
    navigate(`/pages/checkout/checkout?source=group&mode=${mode}&groupId=${this.id}`);
  },

  onShareAppMessage() {
    const g = this.data.g;
    return {
      title: g ? `${g.title}｜十一的面包开团啦` : '十一的面包开团啦',
      path: '/pages/group/group?id=' + this.id,
      imageUrl: g && (g.cover || (g.items[0] && g.items[0].image)),
    };
  },
});
