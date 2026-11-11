// 结算页：堂食 / 邮寄 / 团购 共用
const app = getApp();
const api = require('../../utils/api');
const cart = require('../../utils/cart');
const pay = require('../../utils/pay');

const ADDR_KEY = 'last_address';

Page({
  data: {
    type: 'dinein',
    groupId: '',
    group: null,
    lines: [],
    goods: 0,
    shippingFee: 0,
    total: 0,
    tableName: '',
    address: null,
    remark: '',
    settings: null,
    submitting: false,
    mockPay: false,
  },

  onLoad(o) {
    const type = o.type || 'dinein';
    const scope = type === 'group' ? 'group:' + o.groupId : type;
    this.scope = scope;
    const sum = cart.summary(scope);
    const g = app.globalData;
    this.setData({
      type, groupId: o.groupId || '', lines: sum.lines, goods: sum.total,
      tableName: g.tableName, settings: g.settings, mockPay: g.mockPay,
      address: type === 'dinein' ? null : wx.getStorageSync(ADDR_KEY) || null,
    });
    wx.setNavigationBarTitle({ title: { dinein: '确认堂食订单', mail: '确认邮寄订单', group: '确认接龙' }[type] });
    if (type === 'group') this.loadGroup(o.groupId);
    else this.calc();
  },

  async loadGroup(id) {
    try {
      const gr = await api.call('group', { id });
      this.setData({ group: gr });
      this.calc();
    } catch (e) {}
  },

  calc() {
    const { type, goods, settings, group } = this.data;
    let fee = 0;
    if (type !== 'dinein' && settings) {
      if (type === 'group' && group && group.freeShipping) fee = 0;
      else if (settings.freeShippingOver > 0 && goods >= settings.freeShippingOver) fee = 0;
      else fee = settings.shippingFee;
    }
    this.setData({ shippingFee: fee, total: goods + fee, freeGap: type === 'mail' && settings && settings.freeShippingOver > goods ? settings.freeShippingOver - goods : 0 });
  },

  chooseAddress() {
    wx.chooseAddress({
      success: (a) => {
        wx.setStorageSync(ADDR_KEY, a);
        this.setData({ address: a });
      },
      fail: (e) => {
        if (/auth deny|authorize/.test(e.errMsg)) {
          wx.showModal({ title: '需要地址权限', content: '请在设置里允许使用通讯地址', confirmText: '去设置', success: (r) => r.confirm && wx.openSetting() });
        }
      },
    });
  },

  onRemark(e) { this.setData({ remark: e.detail.value }); },

  async submit() {
    const { type, lines, address, remark, groupId, submitting } = this.data;
    if (submitting) return;
    if (type !== 'dinein' && !address) { this.chooseAddress(); return; }
    this.setData({ submitting: true });
    let order;
    try {
      order = await api.call('createOrder', {
        type,
        groupId,
        tableId: app.globalData.tableId,
        address,
        remark,
        items: lines.map((l) => ({ productId: l.productId, skuId: l.skuId, qty: l.qty })),
      }, { loading: '下单中' });
    } catch (e) {
      this.setData({ submitting: false });
      return;
    }
    cart.clear(this.scope);
    // 订单已创建：无论支付成功与否都进入订单详情页（未付款可以在详情页继续付）
    await pay.payOrder(order._id);
    this.setData({ submitting: false });
    wx.redirectTo({ url: `/pages/order/order?id=${order._id}&fresh=1` });
  },
});
