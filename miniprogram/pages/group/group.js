const api = require('../../utils/api');
const cart = require('../../utils/cart');
const { countdown, time } = require('../../utils/util');

Page({
  data: { g: null, state: '', cd: '', sum: { count: 0, total: 0, bySku: {} }, startText: '', endText: '' },

  onLoad(q) {
    this.id = q.id || (q.scene && decodeURIComponent(q.scene).replace(/^g=/, ''));
    this.scope = 'group:' + this.id;
  },
  onShow() { this.load(); },
  onHide() { clearInterval(this.timer); },
  onUnload() { clearInterval(this.timer); },
  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()); },

  async load() {
    try {
      const g = await api.call('group', { id: this.id });
      wx.setNavigationBarTitle({ title: g.title });
      // 购物车里的数量不能超过团剩余量
      cart.sync(this.scope, [{ _id: '', skus: [] }].concat(g.items.map((i) => ({ _id: i.productId, name: i.name, skus: [{ id: i.skuId, name: i.skuName, price: i.price, stock: i.stock == null ? null : i.stock - i.sold }] }))));
      this.setData({ g, startText: time(g.startAt), endText: time(g.endAt) });
      this.refreshCart();
      clearInterval(this.timer);
      this.tick();
      this.timer = setInterval(() => this.tick(), 1000);
    } catch (e) {}
  },

  tick() {
    const g = this.data.g;
    const t = Date.now();
    const state = g.state === 'ended' || t >= g.endAt ? 'ended' : t < g.startAt ? 'upcoming' : 'active';
    this.setData({ state, cd: state === 'upcoming' ? countdown(g.startAt - t) : state === 'active' ? countdown(g.endAt - t) : '' });
  },

  refreshCart() { this.setData({ sum: cart.summary(this.scope) }); },

  change(e) {
    const it = this.data.g.items[e.currentTarget.dataset.i];
    cart.change(this.scope, {
      productId: it.productId, skuId: it.skuId, name: it.name, skuName: it.skuName, price: it.price, image: it.image,
      max: it.stock == null ? null : it.stock - it.sold,
    }, e.detail.delta);
    this.refreshCart();
  },

  preview(e) {
    const urls = this.data.g.items.map((i) => i.image).filter(Boolean);
    if (e.currentTarget.dataset.src) wx.previewImage({ current: e.currentTarget.dataset.src, urls });
  },

  join() {
    if (this.data.state !== 'active') return;
    if (!this.data.sum.count) { wx.showToast({ title: '先选一下要几份', icon: 'none' }); return; }
    wx.navigateTo({ url: `/pages/checkout/checkout?type=group&groupId=${this.id}` });
  },

  onShareAppMessage() {
    const g = this.data.g;
    return { title: g ? `${g.title}｜十一的面包开团啦` : '十一的面包开团啦', path: '/pages/group/group?id=' + this.id, imageUrl: g && (g.cover || (g.items[0] && g.items[0].image)) };
  },
});
