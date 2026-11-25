const api = require('../../utils/api');

const SWITCH_NAMES = { dineinOpen: '堂食接单', pickupOpen: '自取接单', deliveryOpen: '外卖接单', mailOpen: '团购邮寄' };

Page({
  data: { d: null, settings: null, isOwner: false, loadError: '', settingsError: false, switching: false, fundsAlert: null },
  onShow() { this.load(); },
  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()); },
  // 不再静默吞掉非 403 错误（RU2）：失败时显示错误态和“重新加载”，开关在设置到达前禁用
  async load() {
    try {
      await getApp().ensureLogin();
      let settingsError = false;
      const settingsP = api.call('settings', {}, { silent: true }).catch((e) => {
        if (e.code === 403) throw e;
        settingsError = true;
        return null;
      });
      const [d, settings, login] = await Promise.all([api.call('dashboard', {}, { silent: true }), settingsP, getApp().login()]);
      const isOwner = !!login && login.isOwner;
      this.setData({ d, settings, settingsError, isOwner, loadError: '' });
      // 资金告警只给店主看（失败待结案、长时间未完成、晚到待退、查单不一致、对账差异）；读取失败不影响首页
      if (isOwner) {
        try { this.setData({ fundsAlert: await api.call('fundsAlerts', {}, { silent: true }) }); } catch (err) { this.setData({ fundsAlert: null }); }
      } else this.setData({ fundsAlert: null });
    } catch (e) {
      if (e.code === 403) return wx.navigateBack();
      const msg = (e && e.message) || '网络不太好';
      // 已有数据（下拉刷新失败）保留旧数据，只轻提示
      if (this.data.d) wx.showToast({ title: msg, icon: 'none' });
      else this.setData({ loadError: msg });
    }
  },
  go(e) { wx.navigateTo({ url: e.currentTarget.dataset.url }); },
  // 暂停接单对顾客立即生效：关闭前确认一次，打开不确认（RU2）
  async toggle(e) {
    const key = e.currentTarget.dataset.key;
    const v = e.detail.value;
    if (!this.data.settings || this.data.switching) return;
    if (!v) {
      const name = SWITCH_NAMES[key] || '接单';
      const ok = await new Promise((resolve) => wx.showModal({ title: '暂停' + name + '？', content: '顾客马上就不能下这类单了，已付款的订单照常处理。', confirmText: '暂停', success: (r) => resolve(!!r.confirm), fail: () => resolve(false) }));
      // 取消：把开关拨回原状态（switch 已在界面上变了）
      if (!ok) return this.setData({ ['settings.' + key]: true });
    }
    this.setData({ switching: true });
    try {
      const s = await api.call('saveSettings', { settings: { [key]: v } });
      getApp().globalData.settings = s;
      this.setData({ settings: s, switching: false });
      wx.showToast({ title: v ? '已开始接单' : '已暂停', icon: 'none' });
    } catch (err) {
      this.setData({ switching: false, ['settings.' + key]: !v });
      this.load();
    }
  },
});
