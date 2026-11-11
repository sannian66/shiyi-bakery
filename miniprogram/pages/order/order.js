const api = require('../../utils/api');
const pay = require('../../utils/pay');
const { decorateOrder, countdown } = require('../../utils/util');

Page({
  data: { o: null, left: '' },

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
      const o = decorateOrder(await api.call('order', { id: this.id }));
      this.setData({ o });
      clearInterval(this.timer);
      if (o.status === 'unpaid') {
        this.tick();
        this.timer = setInterval(() => this.tick(), 1000);
      }
      // 刚下完单的堂食订单：轮询一下，等店员出餐时自动刷新
      if (o.type === 'dinein' && o.status === 'paid') {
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
      if (o.status !== this.data.o.status) {
        this.load();
        if (o.status === 'completed') wx.vibrateLong();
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

  contact() {
    const s = getApp().globalData.settings;
    if (s && s.phone) wx.makePhoneCall({ phoneNumber: s.phone });
    else wx.showToast({ title: '请到店里找我们', icon: 'none' });
  },
});
