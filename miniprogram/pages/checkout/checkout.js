const app = getApp();
const api = require('../../utils/api');
const cart = require('../../utils/cart');
const pay = require('../../utils/pay');
const notify = require('../../utils/notify');
const { pad, time, parseScene } = require('../../utils/util');
const LABELS = { dinein: '堂食', pickup: '到店自取', courier: '跑腿配送', express: '快递邮寄' };
const requestId = () => 'order-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const postalAddress = (a) =>
  a
    ? {
        name: a.name || a.userName || '',
        phone: a.phone || a.telNumber || '',
        province: a.province || a.provinceName || '',
        city: a.city || a.cityName || '',
        district: a.district || a.countyName || '',
        detail: a.detail || a.detailInfo || '',
        postalCode: a.postalCode || '',
      }
    : null;
Page({
  data: {
    source: 'menu',
    mode: 'dinein',
    fulfillment: 'dinein',
    groupId: '',
    group: null,
    canDinein: true,
    canTakeout: true,
    lines: [],
    goods: 0,
    quote: null,
    quoteReady: false,
    quoteError: '',
    quoting: false,
    options: [],
    tableName: '',
    address: null,
    ship: null,
    pickupTime: '',
    pickupPhone: '',
    nowTime: '',
    remark: '',
    settings: {},
    wallet: null,
    method: 'wechat',
    submitting: false,
    pickupWindow: '',
  },
  async onLoad(o) {
    const source = o.source === 'group' || o.type === 'group' ? 'group' : 'menu';
    const mode =
      o.mode === 'takeout' || ['group', 'pickup', 'delivery', 'mail'].includes(o.type) ? 'takeout' : 'dinein';
    const fulfillment = o.fulfillment || (mode === 'dinein' ? 'dinein' : 'pickup');
    this.scope = source === 'group' ? 'group:' + o.groupId : mode;
    this.token = requestId();
    this.setData({
      source,
      mode,
      fulfillment,
      groupId: o.groupId || '',
      address: postalAddress(wx.getStorageSync('last_address')),
      ship: wx.getStorageSync('last_ship') || null,
      pickupPhone: wx.getStorageSync('pickup_phone') || '',
    });
    await app.ready;
    this.setData({ settings: app.globalData.settings || {}, tableName: app.globalData.tableName || '' });
    const sum = cart.summary(this.scope);
    this.setData({ lines: sum.lines, goods: sum.total });
    this.updateClock();
    if (source === 'group') {
      try {
        const group = await api.call('group', { id: o.groupId });
        const allowed = group.allowedFulfillments || ['express'];
        const canDinein = allowed.includes('dinein'),
          canTakeout = allowed.some((f) => f !== 'dinein');
        const groupMode = mode === 'dinein' && canDinein ? 'dinein' : canTakeout ? 'takeout' : 'dinein';
        let f = fulfillment;
        if (!allowed.includes(f) || (groupMode === 'dinein' ? f !== 'dinein' : f === 'dinein'))
          f = groupMode === 'dinein' ? 'dinein' : allowed.find((x) => x !== 'dinein');
        this.setData({
          group,
          mode: groupMode,
          canDinein,
          canTakeout,
          fulfillment: f,
          pickupWindow: group.pickupStartAt ? time(group.pickupStartAt) + ' — ' + time(group.pickupEndAt) : '',
        });
      } catch (e) {}
    }
    try {
      this.setData({ wallet: await api.call('wallet', {}, { silent: true }) });
    } catch (e) {}
    this.loaded = true;
    this.updateOptions();
    this.refreshQuote();
  },
  onShow() {
    this.updateClock();
    if (this.loaded) {
      api
        .call('wallet', {}, { silent: true })
        .then((wallet) => this.setData({ wallet }))
        .catch(() => {});
      this.refreshQuote();
    }
  },
  onUnload() {
    clearTimeout(this.quoteTimer);
    this.quoteSeq = (this.quoteSeq || 0) + 1;
  },
  updateClock() {
    const d = new Date();
    this.setData({ nowTime: `${pad(d.getHours())}:${pad(d.getMinutes())}` });
  },
  updateOptions() {
    const allowed =
      this.data.source === 'group' && this.data.group
        ? this.data.group.allowedFulfillments || ['express']
        : ['dinein', 'pickup', 'courier'];
    this.setData({
      options: allowed
        .filter((f) => (this.data.mode === 'dinein' ? f === 'dinein' : f !== 'dinein'))
        .map((fulfillment) => ({ fulfillment, label: LABELS[fulfillment], available: true, reason: '' })),
    });
  },
  payload() {
    const d = this.data;
    return {
      source: d.source,
      mode: d.mode,
      fulfillment: d.fulfillment,
      groupId: d.groupId,
      tableId: app.globalData.tableId || '',
      items: d.lines.map((l) => ({ productId: l.productId, skuId: l.skuId, qty: l.qty })),
      address: d.fulfillment === 'courier' ? d.ship : d.fulfillment === 'express' ? d.address : null,
      pickupTime: d.pickupTime,
      pickupPhone: d.pickupPhone,
      remark: d.remark,
    };
  },
  async refreshQuote() {
    const seq = (this.quoteSeq = (this.quoteSeq || 0) + 1);
    this.setData({ quoting: true, quoteReady: false, quoteError: '', quote: null });
    try {
      const quote = await api.call('checkoutQuote', this.payload(), { silent: true });
      if (seq !== this.quoteSeq) return;
      const options = (quote.options || []).filter((x) =>
        this.data.mode === 'dinein' ? x.fulfillment === 'dinein' : x.fulfillment !== 'dinein',
      );
      const chosen = options.find((x) => x.fulfillment === this.data.fulfillment);
      this.setData({
        quote,
        options: options.length ? options : this.data.options,
        quoteReady: !!chosen && chosen.available !== false && quote.fulfillment === this.data.fulfillment,
        quoteError:
          chosen && !chosen.available
            ? chosen.reason || '此方式暂不可用'
            : quote.fulfillment !== this.data.fulfillment
              ? '请重新选择可用取货方式'
              : '',
        quoting: false,
      });
    } catch (e) {
      if (seq === this.quoteSeq) this.setData({ quoteError: e.message, quoteReady: false, quoting: false });
    }
  },
  scheduleQuote() {
    this.setData({ quoteReady: false });
    clearTimeout(this.quoteTimer);
    this.quoteTimer = setTimeout(() => this.refreshQuote(), 400);
  },
  switchMode(e) {
    const mode = e.currentTarget.dataset.mode;
    if (mode === this.data.mode) return;
    if (this.data.source === 'menu') {
      wx.showToast({ title: '请回菜单切换堂食或外卖', icon: 'none' });
      return;
    }
    if (!this.data.group || (mode === 'dinein' ? !this.data.canDinein : !this.data.canTakeout)) return;
    const allowed = this.data.group.allowedFulfillments || ['express'];
    const fulfillment = mode === 'dinein' ? 'dinein' : allowed.find((f) => f !== 'dinein') || 'pickup';
    this.setData({ mode, fulfillment });
    this.updateOptions();
    this.refreshQuote();
  },
  chooseFulfillment(e) {
    this.setData({ fulfillment: e.currentTarget.dataset.f });
    this.refreshQuote();
  },
  chooseAddress() {
    wx.chooseAddress({
      success: (a) => {
        wx.setStorageSync('last_address', a);
        this.setData({ address: postalAddress(a) });
        this.refreshQuote();
      },
      fail: (e) => {
        if (/auth deny|authorize/.test(e.errMsg || ''))
          wx.showModal({
            title: '需要地址权限',
            content: '请在设置里允许使用收货地址',
            confirmText: '去设置',
            success: (r) => r.confirm && wx.openSetting(),
          });
      },
    });
  },
  chooseShipLocation() {
    wx.chooseLocation({
      success: (r) => {
        const ship = {
          ...(this.data.ship || {}),
          lat: r.latitude,
          lng: r.longitude,
          poiName: r.name || '',
          detail: (r.address || '') + (r.name ? ' ' + r.name : ''),
        };
        wx.setStorageSync('last_ship', ship);
        this.setData({ ship });
        this.refreshQuote();
      },
      fail: (e) => {
        const msg = (e && e.errMsg) || '';
        if (/cancel/i.test(msg)) return;
        if (/auth deny|authorize|privacy/i.test(msg)) {
          wx.showModal({
            title: '需要位置权限',
            content: '请在小程序设置中允许使用位置信息，才能在地图上选址',
            confirmText: '去设置',
            success: (r) => r.confirm && wx.openSetting(),
          });
        } else {
          wx.showToast({ title: '地图选址暂不可用，请稍后重试', icon: 'none' });
        }
      },
    });
  },
  onShipInput(e) {
    const ship = { ...(this.data.ship || {}), [e.currentTarget.dataset.k]: e.detail.value };
    wx.setStorageSync('last_ship', ship);
    this.setData({ ship });
    this.scheduleQuote();
  },
  onPickupTime(e) {
    this.setData({ pickupTime: e.detail.value });
    this.refreshQuote();
  },
  clearPickupTime() {
    this.setData({ pickupTime: '' });
    this.refreshQuote();
  },
  onPickupPhone(e) {
    this.setData({ pickupPhone: e.detail.value });
  },
  onRemark(e) {
    this.setData({ remark: e.detail.value });
  },
  chooseMethod(e) {
    this.setData({ method: e.currentTarget.dataset.method });
  },
  goRecharge() {
    wx.navigateTo({ url: '/pages/member/member' });
  },
  openMap() {
    const s = this.data.settings;
    if (s.latitude && s.longitude)
      wx.openLocation({ latitude: s.latitude, longitude: s.longitude, name: s.shopName, address: s.address });
  },
  scanTable() {
    wx.scanCode({
      success: async (r) => {
        const m = (r.path || r.result || '').match(/scene=([^&]+)/);
        const scene = m ? parseScene(m[1]) : parseScene(r.result);
        if (!scene.t) return wx.showToast({ title: '请扫本店桌码', icon: 'none' });
        try {
          const table = await api.call('table', { id: scene.t });
          app.globalData.tableId = table._id;
          app.globalData.tableName = table.name;
          this.setData({ tableName: table.name });
          this.refreshQuote();
        } catch (e) {}
      },
    });
  },
  async submit() {
    if (this.data.submitting || !this.data.quoteReady) return;
    if (
      this.data.method === 'balance' &&
      (!this.data.wallet || this.data.wallet.availableBalance < this.data.quote.total)
    )
      return wx.showToast({ title: '余额不足，请选微信或先充值', icon: 'none' });
    this.setData({ submitting: true });
    try {
      const kind = ['dinein', 'pickup'].includes(this.data.fulfillment) ? 'ready' : 'shipped';
      await notify.ask(kind);
      // 同一内容重试沿用同一下单编号（防重复下单）；内容改了（如改备注）就换新编号，避免被判为不一致
      const payload = this.payload();
      const sig = JSON.stringify(payload);
      if (this.tokenSig && this.tokenSig !== sig) this.token = requestId();
      this.tokenSig = sig;
      const order = await api.call('createOrder', { ...payload, requestId: this.token }, { loading: '下单中' });
      cart.clear(this.scope);
      wx.setStorageSync('pickup_phone', this.data.pickupPhone);
      // 下单时后端按最新价格/运费重算；与页面报价不一致时先让顾客确认再付款（订单已创建，可在订单页继续付款或取消）
      if (this.data.quote && order.total !== this.data.quote.total) {
        const ok = await new Promise((resolve) =>
          wx.showModal({
            title: '金额有变化',
            content: `价格或运费刚刚更新，实付 ¥${(order.total / 100).toFixed(2)}，是否继续付款？`,
            confirmText: '继续付款',
            cancelText: '稍后再说',
            success: (r) => resolve(r.confirm),
            fail: () => resolve(false),
          }),
        );
        if (!ok) {
          wx.redirectTo({ url: '/pages/order/order?id=' + (order._id || order.id || order.orderNo) });
          return;
        }
      }
      await pay.payOrder(order._id || order.id || order.orderNo, this.data.method);
      wx.redirectTo({ url: '/pages/order/order?id=' + (order._id || order.id || order.orderNo) + '&fresh=1' });
    } catch (e) {
    } finally {
      this.setData({ submitting: false });
    }
  },
});
