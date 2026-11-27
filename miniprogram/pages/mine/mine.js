const app = getApp();
const api = require('../../utils/api');

Page({
  data: { isAdmin: false, contactOpen: false, settings: null, joinOpen: false, code: '', nickname: '', tapCount: 0 },

  async onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 3 });
    await app.ready;
    this.setData({ isAdmin: app.globalData.isAdmin, settings: app.globalData.settings });
  },

  goOrders() {
    wx.switchTab({ url: '/pages/orders/orders' });
  },
  goGroups() {
    wx.navigateTo({ url: '/pages/groups/groups' });
  },
  goAdmin() {
    wx.navigateTo({ url: '/admin/index/index' });
  },
  address() {
    wx.chooseAddress({ success: (a) => wx.setStorageSync('last_address', a) });
  },
  goMember() {
    wx.navigateTo({ url: '/pages/member/member' });
  },
  call() {
    this.setData({ contactOpen: true });
  },
  closeContact() {
    this.setData({ contactOpen: false });
  },
  openMap() {
    const s = this.data.settings;
    if (s && s.latitude)
      wx.openLocation({ latitude: s.latitude, longitude: s.longitude, name: s.shopName, address: s.address });
  },

  // 店员入口：连点底部小字 5 下出现（避免顾客误入）
  secret() {
    const n = this.data.tapCount + 1;
    this.setData({ tapCount: n });
    if (n >= 5) this.setData({ joinOpen: true, tapCount: 0 });
  },
  closeJoin() {
    this.setData({ joinOpen: false });
  },
  onCode(e) {
    this.setData({ code: e.detail.value });
  },
  onNick(e) {
    this.setData({ nickname: e.detail.value });
  },
  async join() {
    try {
      await api.call('joinAdmin', { code: this.data.code, nickname: this.data.nickname }, { loading: true });
      await app.login();
      app.globalData.isAdmin = true;
      this.setData({ isAdmin: true, joinOpen: false });
      wx.showToast({ title: '欢迎加入', icon: 'success' });
    } catch (e) {}
  },
});
