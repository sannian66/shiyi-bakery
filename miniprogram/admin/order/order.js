const api = require('../../utils/api');
const { decorateOrder, money, time } = require('../../utils/util');

const EXPRESS = ['顺丰速运', '京东快递', '中通快递', '圆通速递', '韵达快递', 'EMS', '其他'];
// 只有已经结束的单能删（和云端的规则一致）：已取消 / 已完成 / 已退款
const DELETABLE = ['cancelled', 'completed', 'refunded'];

Page({
  data: { o: null, express: EXPRESS, expIndex: 0, expressNo: '', shipOpen: false },

  onLoad(q) { this.id = q.id; this.load(); },

  async load() {
    try {
      const o = decorateOrder(await api.call('adminOrder', { id: this.id }));
      o.deletable = DELETABLE.includes(o.status);
      o.readyText = time(o.readyAt);
      this.setData({ o, expressNo: o.expressNo || '', expIndex: Math.max(0, EXPRESS.indexOf(o.expressCompany)) });
    } catch (e) {}
  },

  copy(e) { wx.setClipboardData({ data: e.currentTarget.dataset.v }); },
  copyAddress() {
    const a = this.data.o.address;
    wx.setClipboardData({ data: `${a.name} ${a.phone} ${a.province}${a.city}${a.district}${a.detail}` });
  },
  callBuyer() { wx.makePhoneCall({ phoneNumber: this.data.o.address.phone }); },
  callPickup() { wx.makePhoneCall({ phoneNumber: this.data.o.pickupPhone }); },

  // 堂食：已出餐；自取：顾客已取走
  async serve() {
    const pickup = this.data.o.type === 'pickup';
    try {
      const r = await api.call('serveOrder', { id: this.id }, { loading: true });
      wx.showToast({ title: pickup ? '已取走' : r.notified ? '已出餐，已通知顾客' : '已出餐', icon: 'none' });
      this.load();
    } catch (e) {}
  },
  // 自取：面包备好了，通知顾客来拿
  async ready() {
    try {
      const r = await api.call('readyOrder', { id: this.id }, { loading: true });
      wx.showToast({ title: r.notified ? '已通知顾客来取' : '已标记备好', icon: 'none' });
      this.load();
    } catch (e) {}
  },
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
      const r = await api.call('shipOrder', { id: this.id, expressCompany: EXPRESS[expIndex], expressNo }, { loading: true });
      this.setData({ shipOpen: false });
      wx.showToast({ title: r.notified ? '已发货，已通知顾客' : '已发货', icon: 'none' });
      this.load();
    } catch (e) {}
  },

  async refund() {
    const o = this.data.o;
    const ask = (opts) => new Promise((res) => wx.showModal({ ...opts, success: res }));
    const r = await ask({ title: '退款金额（元）', editable: true, content: money(o.total), placeholderText: `最多 ${money(o.total)}` });
    if (!r.confirm) return;
    const amount = Math.round(parseFloat(r.content) * 100);
    if (!(amount > 0 && amount <= o.total)) return wx.showToast({ title: '金额不对', icon: 'none' });
    // 整单退款时问一句库存要不要还回去。部分退款不还；「超时取消后又付款」的单库存早就还过了，也不问
    let restock = false;
    if (amount === o.total && !o.paidAfterCancel) {
      const q = await ask({ title: '库存要还回去吗？', content: '面包还没给顾客：还回去，可以接着卖。已经给顾客了：不用还。', confirmText: '还回去', cancelText: '不用还' });
      restock = q.confirm;
    }
    const r2 = await ask({
      title: `确认退 ¥${money(amount)}？`,
      content: '钱会原路退回顾客的微信，不能撤销。' + (restock ? '库存会还回去。' : ''),
      confirmText: '退款', confirmColor: '#c9573d',
    });
    if (!r2.confirm) return;
    try {
      const res = await api.call('refundOrder', { id: this.id, amount, restock }, { loading: '退款中' });
      wx.showToast({ title: res.stockReturned ? '已退款，库存已还回' : '已退款', icon: 'none' });
      this.load();
    } catch (e) {}
  },

  // 删除订单：只有已结束的单才有这个按钮；进行中的单云端也会拦住
  remove() {
    wx.showModal({
      title: '删除这个订单？',
      content: '删除后不能恢复，顾客那边也看不到了；今天的收入统计里也会去掉这一单。',
      confirmText: '删除', confirmColor: '#c9573d',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.call('deleteOrder', { id: this.id }, { loading: true });
          wx.showToast({ title: '已删除', icon: 'success' });
          setTimeout(() => wx.navigateBack({ fail: () => wx.redirectTo({ url: '/admin/orders/orders?tab=all' }) }), 600);
        } catch (e) {}
      },
    });
  },
});
