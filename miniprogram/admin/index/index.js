const api = require('../../utils/api');

Page({
  data: { d: null, settings: null, isOwner: false },
  onShow() { this.load(); },
  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()); },
  async load() {
    try {
      await getApp().ensureLogin();
      const [d, settings, login] = await Promise.all([api.call('dashboard'), api.call('settings'), getApp().login()]);
      this.setData({ d, settings, isOwner: !!login && login.isOwner });
    } catch (e) {
      if (e.code === 403) wx.navigateBack();
    }
  },
  go(e) { wx.navigateTo({ url: e.currentTarget.dataset.url }); },
  async toggle(e) {
    const key = e.currentTarget.dataset.key;
    const v = e.detail.value;
    try {
      const s = await api.call('saveSettings', { settings: { [key]: v } });
      getApp().globalData.settings = s;
      this.setData({ settings: s });
      wx.showToast({ title: v ? '已开始接单' : '已暂停', icon: 'none' });
    } catch (err) { this.load(); }
  },
});
