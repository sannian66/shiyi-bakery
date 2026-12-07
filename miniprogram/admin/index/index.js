const api = require('../../utils/api');

Page({
  data: { d: null, settings: null, isOwner: false },
  onShow() {
    this.load();
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },
  async load() {
    try {
      await getApp().ready;
      const [d, login] = await Promise.all([api.call('dashboard'), getApp().login()]);
      const settings = (login && login.settings) || getApp().globalData.settings || (await api.call('settings'));
      this.setData({ d, settings, isOwner: !!login && login.isOwner });
    } catch (e) {
      if (e.code === 403) wx.navigateBack();
    }
  },
  go(e) {
    wx.navigateTo({ url: e.currentTarget.dataset.url });
  },
  async showAlerts() {
    if (!this.data.isOwner) return wx.showToast({ title: '请店主查看并处理资金异常', icon: 'none' });
    try {
      const { items } = await api.call('financeAlerts', {}, { loading: true });
      const text =
        items
          .slice(0, 6)
          .map((x) => x.text)
          .join('\n') || '暂无待处理项';
      const hasPayment = items.some((x) => x.kind === 'payment');
      wx.showModal({
        title: '资金异常',
        content: text,
        confirmText: hasPayment ? '付款已核对' : '知道了',
        showCancel: hasPayment,
        success: async (r) => {
          if (!r.confirm || !hasPayment) return;
          try {
            await api.call('resolvePaymentAlerts', { note: '店主已在商户平台核对' }, { loading: true });
            await this.load();
          } catch (e) {}
        },
      });
    } catch (e) {}
  },
  async toggle(e) {
    const key = e.currentTarget.dataset.key;
    const v = e.detail.value;
    try {
      const s = await api.call('saveSettings', { settings: { [key]: v } });
      getApp().globalData.settings = s;
      this.setData({ settings: s });
      wx.showToast({ title: v ? '已开始接单' : '已暂停', icon: 'none' });
    } catch (err) {
      this.load();
    }
  },
});
