const api = require('../../utils/api');

Page({
  data: { s: null, shippingFee: '', freeShippingOver: '' },
  async onLoad() {
    try {
      const s = await api.call('settings', {}, { loading: true });
      this.setData({ s, shippingFee: String(s.shippingFee / 100), freeShippingOver: s.freeShippingOver ? String(s.freeShippingOver / 100) : '' });
    } catch (e) {}
  },
  onInput(e) { this.setData({ ['s.' + e.currentTarget.dataset.k]: e.detail.value }); },
  onMoney(e) { this.setData({ [e.currentTarget.dataset.k]: e.detail.value }); },
  onRestockTime(e) { this.setData({ 's.autoRestockTime': e.detail.value }); },
  clearRestockTime() { this.setData({ 's.autoRestockTime': '' }); },
  chooseLocation() {
    wx.chooseLocation({
      success: (r) => this.setData({ 's.address': r.address + (r.name ? ' ' + r.name : ''), 's.latitude': r.latitude, 's.longitude': r.longitude }),
    });
  },
  async save() {
    const { s, shippingFee, freeShippingOver } = this.data;
    const settings = { ...s, shippingFee: Math.round((parseFloat(shippingFee) || 0) * 100), freeShippingOver: Math.round((parseFloat(freeShippingOver) || 0) * 100) };
    try {
      const r = await api.call('saveSettings', { settings }, { loading: '保存中' });
      getApp().globalData.settings = r;
      wx.showToast({ title: '已保存', icon: 'success' });
    } catch (e) {}
  },
});
