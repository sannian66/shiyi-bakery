const app = getApp();
const api = require('../../utils/api');
const cart = require('../../utils/cart');
const { navigate } = require('../../utils/util');
const privacy = require('../../utils/privacy');

Page({
  data: {
    isAdmin: false,
    contactOpen: false,
    settings: null,
    joinOpen: false,
    joining: false,
    code: '',
    nickname: '',
    tapCount: 0,
  },

  // 店主分享的店员邀请卡片带 ?join=1（RU26）：直接打开店员入口，隐藏手势保留
  onLoad(q) {
    if (q && q.join === '1') this.setData({ joinOpen: true });
    // 冷启动登录重试成功后刷新店员入口与店铺信息（评审6-UI P3-3）
    if (typeof app.onLogin === 'function')
      this.stopLoginWatch = app.onLogin(() =>
        this.setData({ isAdmin: app.globalData.isAdmin, settings: app.globalData.settings }),
      );
  },
  onUnload() {
    if (this.stopLoginWatch) this.stopLoginWatch();
  },

  async onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar())
      this.getTabBar().setData({ selected: 3, badge: cart.trayCount(getApp().globalData.menuMode) });
    await app.ensureLogin();
    this.setData({ isAdmin: app.globalData.isAdmin, settings: app.globalData.settings });
  },

  goOrders() {
    wx.switchTab({ url: '/pages/orders/orders' });
  },
  goGroups() {
    navigate('/pages/groups/groups');
  },
  goAdmin() {
    navigate('/admin/index/index');
  },
  /** 收货地址：选完提示已保存，失败或拒绝授权给引导（评审2-UI #9 #29） */
  address() {
    wx.chooseAddress({
      success: (a) => {
        wx.setStorageSync('last_address', a);
        wx.showToast({ title: '已保存为默认收货地址', icon: 'none' });
      },
      fail: (err) => privacy.explainFail(err, '选择收货地址'),
    });
  },
  goMember() {
    navigate('/pages/member/member');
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
    if (this.data.joining) return;
    if (!this.data.code.trim()) return wx.showToast({ title: '请输入邀请码', icon: 'none' });
    this.setData({ joining: true });
    try {
      await api.call('joinAdmin', { code: this.data.code, nickname: this.data.nickname }, { loading: true });
      await app.login();
      app.globalData.isAdmin = true;
      this.setData({ isAdmin: true, joinOpen: false });
      wx.showToast({ title: '欢迎加入', icon: 'success' });
    } catch (e) {
    } finally {
      this.setData({ joining: false });
    }
  },
});
