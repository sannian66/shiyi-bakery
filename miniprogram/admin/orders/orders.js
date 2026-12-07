const api = require('../../utils/api');
const { decorateOrder } = require('../../utils/util');

const TABS = [
  { key: 'dinein', name: '待出餐' },
  { key: 'delivery', name: '待配送' },
  { key: 'ship', name: '待发货' },
  { key: 'shipped', name: '已发货' },
  { key: 'all', name: '全部' },
];

Page({
  data: {
    tabs: TABS,
    tab: 'dinein',
    list: [],
    loading: false,
    noMore: false,
    autoRefresh: true,
    includeArchived: false,
  },

  onLoad(q) {
    if (q.tab) this.setData({ tab: q.tab });
  },
  onShow() {
    clearInterval(this.timer);
    this.reload();
    // 待出餐 / 待配送页面每 45 秒自动检查新订单，有新单就震动提醒
    this.timer = setInterval(
      () => (this.data.tab === 'dinein' || this.data.tab === 'delivery') && this.checkNew(),
      45000,
    );
  },
  onHide() {
    clearInterval(this.timer);
  },
  onUnload() {
    clearInterval(this.timer);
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
      const r = await api.call('adminOrders', {
        tab: this.data.tab,
        page: this.page,
        includeArchived: this.data.includeArchived,
      });
      this.page++;
      this.setData({ list: this.data.list.concat(r.map(decorateOrder)), noMore: r.length < 20 });
    } catch (e) {}
    this.setData({ loading: false });
  },

  async checkNew() {
    try {
      const r = await api.call(
        'adminOrders',
        { tab: this.data.tab, page: 0, includeArchived: this.data.includeArchived },
        { silent: true },
      );
      const known = new Set(this.data.list.map((o) => o._id));
      if (r.some((o) => !known.has(o._id))) {
        wx.vibrateLong();
        wx.showToast({ title: '有新订单', icon: 'none' });
        if (this.page <= 1) {
          this.setData({ list: r.map(decorateOrder), noMore: r.length < 20 });
          this.page = 1;
        }
      }
    } catch (e) {}
  },

  open(e) {
    wx.navigateTo({
      url:
        '/admin/order/order?id=' +
        e.currentTarget.dataset.id +
        '&includeArchived=' +
        (this.data.includeArchived ? '1' : '0'),
    });
  },
  toggleArchived(e) {
    this.setData({ includeArchived: e.detail.value, tab: 'all' });
    this.reload();
  },
  async restore(e) {
    try {
      await api.call('restoreOrder', { id: e.currentTarget.dataset.id }, { loading: true });
      await this.reload();
    } catch (e) {}
  },
  async start(e) {
    try {
      await api.call('startPreparation', { id: e.currentTarget.dataset.id });
      this.patch(e.currentTarget.dataset.id, { preparationStatus: 'preparing', preparingAt: Date.now() });
    } catch (e) {}
  },
  verify(e) {
    const o = this.data.list.find((o) => o._id === e.currentTarget.dataset.id);
    wx.navigateTo({
      url:
        '/admin/verification/verification' +
        (o && o.verificationCode ? '?code=' + encodeURIComponent(o.verificationCode) : ''),
    });
  },

  // 堂食：已出餐；自取：顾客已取走。「全部」页里只更新这一条，其它页直接从待办里拿掉
  serve(e) {
    const id = e.currentTarget.dataset.id;
    const cur = this.data.list.find((o) => o._id === id);
    const pickup = cur && cur.fulfillment === 'pickup';
    api
      .call('serveOrder', { id })
      .then((r) => {
        wx.showToast({ title: pickup ? '已取走' : r.notified ? '已出餐，已通知顾客' : '已出餐', icon: 'none' });
        if (this.data.tab === 'all') this.patch(id, { status: 'completed' });
        else this.setData({ list: this.data.list.filter((o) => o._id !== id) });
      })
      .catch(() => {});
  },

  // 自取：面包备好了，通知顾客来拿（单子还留在待办里，等顾客取走）
  ready(e) {
    const id = e.currentTarget.dataset.id;
    api
      .call('readyOrder', { id })
      .then((r) => {
        wx.showToast({ title: r.notified ? '已通知顾客来取' : '已标记备好', icon: 'none' });
        this.patch(id, { readyAt: Date.now(), preparationStatus: 'ready' });
      })
      .catch(() => {});
  },

  // 外卖：骑手送到，点一下就完成
  deliver(e) {
    const id = e.currentTarget.dataset.id;
    api
      .call('completeOrder', { id })
      .then(() => {
        wx.showToast({ title: '已送达', icon: 'none' });
        if (this.data.tab === 'all') this.patch(id, { status: 'completed' });
        else this.setData({ list: this.data.list.filter((o) => o._id !== id) });
      })
      .catch(() => {});
  },

  patch(id, change) {
    this.setData({ list: this.data.list.map((o) => (o._id === id ? decorateOrder({ ...o, ...change }) : o)) });
  },
});
