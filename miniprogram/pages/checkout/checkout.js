// 结算页：堂食 / 自取 / 邮寄 / 团购 共用
const app = getApp();
const api = require('../../utils/api');
const cart = require('../../utils/cart');
const pay = require('../../utils/pay');
const notify = require('../../utils/notify');
const { pad } = require('../../utils/util');

const ADDR_KEY = 'last_address';
const PHONE_KEY = 'pickup_phone';
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
/** 要快递的订单才需要地址和邮费 */
const needAddress = (type) => type === 'mail' || type === 'group';
/** 这种订单好了之后发哪种微信通知 */
const notifyKind = (type) => (needAddress(type) ? 'shipped' : 'ready');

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
    pickupTime: '',   // 自取：几点来拿，空 = 尽快
    pickupPhone: '',  // 自取：联系电话（选填）
    nowTime: '',
    remark: '',
    settings: null,
    submitting: false,
    mockPay: false,
    canNotify: false,
  },

  onLoad(o) {
    const type = o.type || 'dinein';
    const scope = type === 'group' ? 'group:' + o.groupId : type;
    this.scope = scope;
    const sum = cart.summary(scope);
    const g = app.globalData;
    const d = new Date();
    this.setData({
      type, groupId: o.groupId || '', lines: sum.lines, goods: sum.total,
      tableName: g.tableName, settings: g.settings, mockPay: g.mockPay,
      address: needAddress(type) ? wx.getStorageSync(ADDR_KEY) || null : null,
      pickupPhone: type === 'pickup' ? wx.getStorageSync(PHONE_KEY) || '' : '',
      nowTime: hm(d),
      canNotify: notify.available(notifyKind(type)),
    });
    wx.setNavigationBarTitle({ title: { dinein: '确认堂食订单', pickup: '确认自取订单', mail: '确认邮寄订单', group: '确认接龙' }[type] });
    if (type === 'group') this.loadGroup(o.groupId);
    else this.calc();
  },

  // 每次回到这一页都对一下表：选时间的滚轮从「现在」开始，过去的时间选不了
  onShow() { this.setData({ nowTime: hm(new Date()) }); },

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
    if (needAddress(type) && settings) {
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
  onPickupTime(e) { this.setData({ pickupTime: e.detail.value }); },
  clearPickupTime() { this.setData({ pickupTime: '' }); },
  onPickupPhone(e) { this.setData({ pickupPhone: e.detail.value }); },

  async submit() {
    const { type, lines, address, remark, groupId, submitting, pickupTime, pickupPhone } = this.data;
    if (submitting) return;
    if (needAddress(type) && !address) { this.chooseAddress(); return; }
    // 自取时间已经过去了（比如选好以后在这一页停了很久）：请顾客重新选。云端也会再拦一次，刚过 10 分钟以内的不算
    if (type === 'pickup' && pickupTime && pickupTime < hm(new Date(Date.now() - 10 * 60e3)) && hm(new Date()) >= '00:10') {
      this.setData({ pickupTime: '', nowTime: hm(new Date()) });
      wx.showToast({ title: '选的时间已经过了，请重新选', icon: 'none' });
      return;
    }
    this.setData({ submitting: true });
    // 请顾客允许微信通知。微信规定必须紧跟在点击之后问，所以放在下单之前；云端没配模板时不会弹窗
    await notify.ask(notifyKind(type));
    if (type === 'pickup') wx.setStorageSync(PHONE_KEY, pickupPhone);
    let order;
    try {
      order = await api.call('createOrder', {
        type,
        groupId,
        tableId: app.globalData.tableId,
        address,
        remark,
        pickupTime,
        pickupPhone,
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
