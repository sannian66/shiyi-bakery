const api = require('../../utils/api');
const { decorateOrder, money } = require('../../utils/util');

Page({
  data: { s: null, onlyUnshipped: true },
  onLoad(q) { this.id = q.id; },
  onShow() { this.load(); },
  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()); },
  async load() {
    try {
      const s = await api.call('groupSummary', { id: this.id });
      s.orders = s.orders.map(decorateOrder);
      this.setData({ s });
      wx.setNavigationBarTitle({ title: s.title });
    } catch (e) {}
  },
  toggle() { this.setData({ onlyUnshipped: !this.data.onlyUnshipped }); },
  open(e) { wx.navigateTo({ url: '/admin/order/order?id=' + e.currentTarget.dataset.id }); },

  // 复制成文本，方便发给快递员或贴到表格
  copyAll() {
    const { s, onlyUnshipped } = this.data;
    const list = s.orders.filter((o) => !onlyUnshipped || o.status === 'paid');
    const bake = s.bake.map((b) => `${b.name.replace('｜默认', '')} × ${b.qty}`).join('\n');
    const lines = list.map((o, i) => {
      const goods = o.items.map((it) => `${it.name}${it.skuName !== '默认' ? '(' + it.skuName + ')' : ''}×${it.qty}`).join('，');
      return `${i + 1}. ${o.address.name} ${o.address.phone}\n${o.addressText}\n${goods}${o.remark ? '\n备注：' + o.remark : ''}`;
    });
    wx.setClipboardData({ data: `【${s.title}】\n共 ${s.orderCount} 单，¥${money(s.income)}\n\n— 备货 —\n${bake}\n\n— 发货 —\n${lines.join('\n\n')}` });
  },
});
