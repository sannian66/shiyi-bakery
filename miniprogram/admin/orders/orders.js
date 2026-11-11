const api = require('../../utils/api');
const { decorateOrder } = require('../../utils/util');

const TABS = [
  { key: 'dinein', name: '待出餐' },
  { key: 'ship', name: '待发货' },
  { key: 'shipped', name: '已发货' },
  { key: 'all', name: '全部' },
];

Page({
  data: { tabs: TABS, tab: 'dinein', list: [], loading: false, noMore: false, autoRefresh: true },

  onLoad(q) { if (q.tab) this.setData({ tab: q.tab }); },
  onShow() {
    this.reload();
    // 待出餐页面每 20 秒自动刷新，有新单就震动提醒
    this.timer = setInterval(() => this.data.tab === 'dinein' && this.checkNew(), 20000);
  },
  onHide() { clearInterval(this.timer); },
  onUnload() { clearInterval(this.timer); },
  onPullDownRefresh() { this.reload().then(() => wx.stopPullDownRefresh()); },
  onReachBottom() { if (!this.data.noMore && !this.data.loading) this.fetch(); },

  switchTab(e) { this.setData({ tab: e.currentTarget.dataset.k }); this.reload(); },

  reload() { this.page = 0; this.setData({ list: [], noMore: false }); return this.fetch(); },

  async fetch() {
    this.setData({ loading: true });
    try {
      const r = await api.call('adminOrders', { tab: this.data.tab, page: this.page });
      this.page++;
      this.setData({ list: this.data.list.concat(r.map(decorateOrder)), noMore: r.length < 20 });
    } catch (e) {}
    this.setData({ loading: false });
  },

  async checkNew() {
    try {
      const r = await api.call('adminOrders', { tab: 'dinein', page: 0 }, { silent: true });
      const known = new Set(this.data.list.map((o) => o._id));
      if (r.some((o) => !known.has(o._id))) {
        wx.vibrateLong();
        wx.showToast({ title: '有新的堂食订单', icon: 'none' });
        this.setData({ list: r.map(decorateOrder), noMore: r.length < 20 });
        this.page = 1;
      }
    } catch (e) {}
  },

  open(e) { wx.navigateTo({ url: '/admin/order/order?id=' + e.currentTarget.dataset.id }); },

  serve(e) {
    const id = e.currentTarget.dataset.id;
    api.call('serveOrder', { id }).then(() => {
      wx.showToast({ title: '已出餐', icon: 'success' });
      this.setData({ list: this.data.list.filter((o) => o._id !== id) });
    }).catch(() => {});
  },
});
