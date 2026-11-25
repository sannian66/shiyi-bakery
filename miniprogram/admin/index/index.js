const api = require('../../utils/api');

Page({
  data: { d: null, settings: null, isOwner: false, fundsAlert: null },
  onShow() { this.load(); },
  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()); },
  async load() {
    try {
      await getApp().ensureLogin();
      const [d, settings, login] = await Promise.all([api.call('dashboard'), api.call('settings'), getApp().login()]);
      const isOwner = !!login && login.isOwner;
      this.setData({ d, settings, isOwner });
      // 资金告警只给店主看（失败待结案、长时间未完成、晚到待退、查单不一致、对账差异）；读取失败不影响首页
      if (isOwner) { try { this.setData({ fundsAlert: await api.call('fundsAlerts', {}, { silent: true }) }); } catch (err) { this.setData({ fundsAlert: null }); } }
      else this.setData({ fundsAlert: null });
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
