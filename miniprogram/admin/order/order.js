const api = require('../../utils/api');
const { decorateOrder, money } = require('../../utils/util');

const EXPRESS = ['顺丰速运', '京东快递', '中通快递', '圆通速递', '韵达快递', 'EMS', '其他'];

Page({
  data: { o: null, express: EXPRESS, expIndex: 0, expressNo: '', shipOpen: false },

  onLoad(q) { this.id = q.id; this.load(); },

  async load() {
    try {
      const o = decorateOrder(await api.call('adminOrder', { id: this.id }));
      this.setData({ o, expressNo: o.expressNo || '', expIndex: Math.max(0, EXPRESS.indexOf(o.expressCompany)) });
    } catch (e) {}
  },

  copy(e) { wx.setClipboardData({ data: e.currentTarget.dataset.v }); },
  copyAddress() {
    const a = this.data.o.address;
    wx.setClipboardData({ data: `${a.name} ${a.phone} ${a.province}${a.city}${a.district}${a.detail}` });
  },
  callBuyer() { wx.makePhoneCall({ phoneNumber: this.data.o.address.phone }); },

  serve() { this.act('serveOrder', '已出餐'); },
  complete() { this.act('completeOrder', '已完成'); },
  async act(action, msg) {
    try { await api.call(action, { id: this.id }, { loading: true }); wx.showToast({ title: msg, icon: 'success' }); this.load(); } catch (e) {}
  },

  openShip() { this.setData({ shipOpen: true }); },
  closeShip() { this.setData({ shipOpen: false }); },
  onExp(e) { this.setData({ expIndex: Number(e.detail.value) }); },
  onNo(e) { this.setData({ expressNo: e.detail.value.trim() }); },
  scanNo() { wx.scanCode({ scanType: ['barCode'], success: (r) => this.setData({ expressNo: r.result }) }); },
  async ship() {
    const { expressNo, expIndex } = this.data;
    if (!expressNo) return wx.showToast({ title: '请填写快递单号', icon: 'none' });
    try {
      await api.call('shipOrder', { id: this.id, expressCompany: EXPRESS[expIndex], expressNo }, { loading: true });
      this.setData({ shipOpen: false });
      wx.showToast({ title: '已发货', icon: 'success' });
      this.load();
    } catch (e) {}
  },

  async refund() {
    const o = this.data.o;
    const r = await new Promise((res) => wx.showModal({
      title: '退款金额（元）', editable: true, content: money(o.total), placeholderText: `最多 ${money(o.total)}`, success: res,
    }));
    if (!r.confirm) return;
    const amount = Math.round(parseFloat(r.content) * 100);
    if (!(amount > 0 && amount <= o.total)) return wx.showToast({ title: '金额不对', icon: 'none' });
    const r2 = await new Promise((res) => wx.showModal({ title: `确认退 ¥${money(amount)}？`, content: '钱会原路退回顾客的微信，不能撤销', editable: true, placeholderText: '退款原因（选填）', confirmColor: '#c9573d', success: res }));
    if (!r2.confirm) return;
    try {
      await api.call('refundOrder', { id: this.id, amount, reason: r2.content }, { loading: '退款中' });
      wx.showToast({ title: '已退款', icon: 'success' });
      this.load();
    } catch (e) {}
  },
});
