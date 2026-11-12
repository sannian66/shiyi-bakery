const api = require('../../utils/api');
const pay = require('../../utils/pay');
const { decorateOrder, countdown } = require('../../utils/util');

Page({
  data: { o: null, left: '', shop: null },

  onLoad(q) {
    this.id = q.id;
    this.fresh = q.fresh === '1';
  },
  onShow() { this.load(); },
  onHide() { clearInterval(this.timer); },
  onUnload() { clearInterval(this.timer); },
  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()); },

  async load() {
    try {
      const app = getApp();
      await app.ready; // 从微信通知直接点进来时，要等登录完成才有店铺信息
      const o = decorateOrder(await api.call('order', { id: this.id }));
      this.setData({ o, shop: app.globalData.settings });
      clearInterval(this.timer);
      if (o.status === 'unpaid') {
        this.tick();
        this.timer = setInterval(() => this.tick(), 1000);
      }
      // 堂食 / 自取订单：轮询一下，店员出餐或备好时自动刷新
      if (o.inStore && o.status === 'paid') {
        this.timer = setInterval(() => this.poll(), 15000);
      }
    } catch (e) {}
  },

  tick() {
    const ms = this.data.o.expireAt - Date.now();
    if (ms <= 0) { clearInterval(this.timer); this.load(); return; }
    this.setData({ left: countdown(ms) });
  },

  async poll() {
    try {
      const o = await api.call('order', { id: this.id }, { silent: true });
      const cur = this.data.o;
      const becameReady = !!o.readyAt && !cur.readyAt;
      if (o.status !== cur.status || becameReady) {
        this.load();
        // 堂食出餐了 / 自取的面包备好了：震一下提醒
        if (becameReady || (o.type === 'dinein' && o.status === 'completed')) wx.vibrateLong();
      }
    } catch (e) {}
  },

  async pay() {
    await pay.payOrder(this.id);
    this.load();
  },

  cancel() {
    wx.showModal({
      title: '取消这个订单？', confirmText: '取消订单', cancelText: '再想想', confirmColor: '#c9573d',
      success: async (r) => {
        if (!r.confirm) return;
        try { await api.call('cancelOrder', { id: this.id }, { loading: true }); } catch (e) {}
        this.load();
      },
    });
  },

  receive() {
    wx.showModal({
      title: '确认收到面包了吗？',
      success: async (r) => {
        if (!r.confirm) return;
        try { await api.call('confirmReceive', { id: this.id }, { loading: true }); } catch (e) {}
        this.load();
      },
    });
  },

  copy(e) {
    wx.setClipboardData({ data: e.currentTarget.dataset.v });
  },

  again() {
    const o = this.data.o;
    if (o.type === 'group') wx.redirectTo({ url: '/pages/group/group?id=' + o.groupId });
    else {
      getApp().globalData.menuMode = o.type;
      wx.switchTab({ url: '/pages/menu/menu' });
    }
  },

  openMap() {
    const s = this.data.shop;
    if (s && s.latitude) wx.openLocation({ latitude: s.latitude, longitude: s.longitude, name: s.shopName, address: s.address });
  },

  contact() {
    const s = getApp().globalData.settings;
    if (s && s.phone) wx.makePhoneCall({ phoneNumber: s.phone });
    else wx.showToast({ title: '请到店里找我们', icon: 'none' });
  },
});
