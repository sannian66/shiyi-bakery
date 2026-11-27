const api = require('../../utils/api');
const cart = require('../../utils/cart');
const { decorateOrder, navigate } = require('../../utils/util');

const TABS = [
  { key: 'all', name: '全部' },
  { key: 'unpaid', name: '待付款' },
  { key: 'ongoing', name: '进行中' },
  { key: 'done', name: '已完成' },
];

Page({
  data: { tabs: TABS, tab: 'all', list: [], loading: false, noMore: false, stale: false, loadError: '' },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar())
      this.getTabBar().setData({ selected: 2, badge: cart.trayCount(getApp().globalData.menuMode) });
    // 从详情返回时只刷新已加载的范围，不把翻到第 3 页的列表截回第 1 页（评审2-UI #23）
    if ((this.page || 0) > 1 && this.listTab === this.data.tab && this.data.list.length) this.refreshLoaded();
    else this.reload();
  },
  /** 按已加载的页数重新拉取并整体替换（状态更新），保留分页位置 */
  async refreshLoaded() {
    const seq = this.invalidate(),
      tab = this.data.tab,
      pages = this.page;
    try {
      const all = await Promise.all(
        Array.from({ length: pages }, (_, page) => api.call('myOrders', { tab, page }, { silent: true })),
      );
      if (seq !== this.fetchSeq || tab !== this.data.tab) return;
      const last = all[all.length - 1] || [];
      this.setData({
        list: [].concat(...all).map(decorateOrder),
        noMore: last.length < 20,
        stale: false,
        loadError: '',
      });
    } catch (e) {
      if (seq === this.fetchSeq) this.setData({ loadError: (e && e.message) || '网络不太好' }); // 保留旧列表，显示可点的失败条
    }
  },
  /** 作废进行中的翻页请求时一并放下 loading（评审6-UI P2-2），否则触底加载永远等一个被丢弃的结果 */
  invalidate() {
    this.fetchSeq = (this.fetchSeq || 0) + 1;
    if (this.data.loading) this.setData({ loading: false });
    return this.fetchSeq;
  },
  onPullDownRefresh() {
    this.reload().then(() => wx.stopPullDownRefresh());
  },
  retry() {
    if (!this.data.loading) this.reload();
  },
  onReachBottom() {
    if (!this.data.noMore && !this.data.loading && !this.data.loadError) this.fetch();
  },

  switchTab(e) {
    const tab = e.currentTarget.dataset.k;
    if (tab === this.data.tab) return;
    this.setData({ tab });
    this.reload();
  },

  // 切 tab 时保留旧列表并变淡（dim），新结果回来再替换，避免先清空闪一下
  reload() {
    this.page = 0;
    this.setData({ noMore: false, stale: this.data.list.length > 0 });
    return this.fetch(true);
  },

  // 请求序号：快速切 tab 时，过期响应直接丢弃，page 也只在采纳结果时递增（F5）
  async fetch(reset) {
    const seq = (this.fetchSeq = (this.fetchSeq || 0) + 1),
      tab = this.data.tab,
      page = reset ? 0 : this.page;
    this.setData({ loading: true });
    try {
      const r = await api.call('myOrders', { tab, page }, { silent: true }); // 失败在页内显示（空态或刷新条），不再另外弹窗（评审4-UI P3-5）
      if (seq !== this.fetchSeq || tab !== this.data.tab) return;
      this.page = page + 1;
      const rows = r.map(decorateOrder);
      this.listTab = tab;
      if (reset) this.setData({ list: rows, noMore: r.length < 20, stale: false, loading: false, loadError: '' });
      else {
        const n = this.data.list.length,
          patch = { noMore: r.length < 20, loading: false, loadError: '' };
        rows.forEach((o, i) => {
          patch[`list[${n + i}]`] = o;
        });
        this.setData(patch);
      }
    } catch (e) {
      // 失败不能落进“还没有订单”（RU1）：切 tab 失败时旧列表属于别的 tab，清掉并显示失败态和重试；同 tab 刷新失败保留旧列表
      if (seq !== this.fetchSeq) return;
      const msg = (e && e.message) || '网络不太好';
      if (reset && this.listTab !== tab) this.setData({ list: [], loading: false, stale: false, loadError: msg });
      else this.setData({ loading: false, stale: false, loadError: msg });
    }
  },

  open(e) {
    navigate('/pages/order/order?id=' + e.currentTarget.dataset.id);
  },
  goMenu() {
    wx.switchTab({ url: '/pages/menu/menu' });
  },
});
