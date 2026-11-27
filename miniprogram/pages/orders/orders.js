const api = require('../../utils/api');
const { decorateOrder } = require('../../utils/util');

const TABS = [
  { key: 'all', name: '全部' },
  { key: 'unpaid', name: '待付款' },
  { key: 'ongoing', name: '进行中' },
  { key: 'done', name: '已完成' },
];

Page({
  data: { tabs: TABS, tab: 'all', list: [], loading: false, noMore: false },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 2 });
    this.reload();
  },
  onPullDownRefresh() {
    this.reload().then(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (!this.data.noMore && !this.data.loading) this.fetch();
  },

  switchTab(e) {
    this.setData({ tab: e.currentTarget.dataset.k });
    this.reload();
  },

  reload() {
    this.page = 0;
    this.setData({ list: [], noMore: false });
    return this.fetch();
  },

  async fetch() {
    this.setData({ loading: true });
    try {
      const r = await api.call('myOrders', { tab: this.data.tab, page: this.page });
      this.page++;
      this.setData({ list: this.data.list.concat(r.map(decorateOrder)), noMore: r.length < 20 });
    } catch (e) {}
    this.setData({ loading: false });
  },

  open(e) {
    wx.navigateTo({ url: '/pages/order/order?id=' + e.currentTarget.dataset.id });
  },
  goMenu() {
    wx.switchTab({ url: '/pages/menu/menu' });
  },
});
