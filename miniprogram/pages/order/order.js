const api = require('../../utils/api');
const pay = require('../../utils/pay');
const { decorateOrder, countdown, time, refundLabel, parseScene } = require('../../utils/util');
Page({
  data: {
    o: null,
    left: '',
    changeLeft: '',
    shop: {},
    wallet: null,
    method: 'wechat',
    contactOpen: false,
    qr: '',
    busy: false,
    refunds: [],
    paymentRecords: [],
    canSupplement: false,
  },
  async onLoad(q) {
    this.id = q.id;
    this.fresh = q.fresh === '1';
    if (q.scene) {
      const scene = parseScene(q.scene);
      await getApp().ready;
      if (scene.v && getApp().globalData.isAdmin) {
        wx.redirectTo({ url: '/admin/verification/verification?code=' + encodeURIComponent(scene.v) });
        return;
      }
      if (!this.id) wx.showToast({ title: '取货时请向店员出示凭证', icon: 'none' });
    }
  },
  onShow() {
    this.alive = true;
    this.expireRetries = 0;
    this.pollCount = 0;
    if (this.id) this.load();
  },
  onHide() {
    this.alive = false;
    clearInterval(this.timer);
    clearTimeout(this.expireTimer);
  },
  onUnload() {
    this.alive = false;
    clearInterval(this.timer);
    clearTimeout(this.expireTimer);
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },
  async load() {
    if (!this.id) return;
    try {
      await getApp().ready;
      const o = decorateOrder(await api.call('order', { id: this.id }));
      const pending = o.pendingChange;
      const canSupplement =
        !!pending &&
        pending.difference > 0 &&
        ['awaiting_payment', 'pending_payment', 'unpaid'].includes(pending.status);
      this.setData({
        o,
        shop: getApp().globalData.settings || {},
        canSupplement,
        refunds: (o.refunds || []).map((r) => ({ ...r, label: refundLabel(r.status), timeText: time(r.createdAt) })),
        paymentRecords: (o.paymentRecords || o.payments || []).map((p) => ({
          ...p,
          timeText: time(p.paidAt || p.createdAt),
          methodText: (p.method || p.paymentMethod) === 'balance' ? '余额' : '微信',
          purposeText: p.purpose === 'change' || p.kind === 'change' ? '改单补款' : '订单付款',
        })),
      });
      try {
        this.setData({ wallet: await api.call('wallet', {}, { silent: true }) });
      } catch (e) {}
      clearInterval(this.timer);
      clearTimeout(this.expireTimer);
      if (this.alive === false) return;
      const expiring = this.tick();
      if (!expiring) {
        if (o.status === 'unpaid' || canSupplement) this.timer = setInterval(() => this.tick(), 1000);
        else if ((o.status === 'paid' && o.inStore) || o.locked) this.timer = setInterval(() => this.poll(), 20000);
      }
    } catch (e) {}
  },
  scheduleExpireRefresh() {
    clearTimeout(this.expireTimer);
    if (this.alive === false) return;
    const delays = [5000, 10000, 15000, 20000, 30000];
    const idx = this.expireRetries || 0;
    if (idx >= delays.length) return;
    this.expireRetries = idx + 1;
    this.expireTimer = setTimeout(() => {
      if (this.alive !== false) this.load();
    }, delays[idx]);
  },
  tick() {
    const o = this.data.o;
    if (!o) return false;
    const pending = o.pendingChange;
    if (o.status === 'unpaid') {
      const left = o.expireAt - Date.now();
      if (left <= 0) {
        clearInterval(this.timer);
        this.setData({ left: '00:00' });
        this.scheduleExpireRefresh();
        return true;
      }
      this.setData({ left: countdown(left) });
    }
    if (pending && this.data.canSupplement) {
      const left = pending.expireAt - Date.now();
      if (left <= 0) {
        clearInterval(this.timer);
        this.setData({ changeLeft: '00:00' });
        this.scheduleExpireRefresh();
        return true;
      }
      this.setData({ changeLeft: countdown(left) });
    }
    return false;
  },
  async poll() {
    if ((this.pollCount = (this.pollCount || 0) + 1) > 60) {
      clearInterval(this.timer);
      return;
    }
    try {
      const next = await api.call('order', { id: this.id }, { silent: true });
      const current = this.data.o;
      if (
        next.status !== current.status ||
        next.preparationStatus !== current.preparationStatus ||
        !!next.readyAt !== !!current.readyAt ||
        (next.verifiedAt || next.verificationAt || 0) !== (current.verifiedAt || current.verificationAt || 0) ||
        next.shipmentStatus !== current.shipmentStatus ||
        next.expressNo !== current.expressNo ||
        JSON.stringify(next.pendingChange) !== JSON.stringify(current.pendingChange) ||
        next.pendingRefundId !== current.pendingRefundId ||
        next.refundAmount !== current.refundAmount
      ) {
        if (next.readyAt && !current.readyAt) wx.vibrateLong();
        await this.load();
      }
    } catch (e) {}
  },
  chooseMethod(e) {
    this.setData({ method: e.currentTarget.dataset.method });
  },
  async pay() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      await pay.payOrder(this.id, this.data.method);
      await this.load();
    } finally {
      this.setData({ busy: false });
    }
  },
  async paySupplement() {
    if (this.data.busy || !this.data.canSupplement) return;
    this.setData({ busy: true });
    try {
      const c = this.data.o.pendingChange;
      await pay.payChange(c._id || c.id, this.data.method);
      await this.load();
    } finally {
      this.setData({ busy: false });
    }
  },
  cancel() {
    wx.showModal({
      title: '取消这个订单？',
      confirmText: '取消订单',
      cancelText: '再想想',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.call('cancelOrder', { id: this.id }, { loading: true });
          await this.load();
        } catch (e) {}
      },
    });
  },
  receive() {
    wx.showModal({
      title: '确认已经收到商品？',
      success: async (r) => {
        if (!r.confirm) return;
        try {
          await api.call('confirmReceive', { id: this.id }, { loading: true });
          await this.load();
        } catch (e) {}
      },
    });
  },
  copy(e) {
    wx.setClipboardData({ data: e.currentTarget.dataset.v });
  },
  again() {
    const o = this.data.o;
    if (o.source === 'group') wx.redirectTo({ url: '/pages/group/group?id=' + o.groupId });
    else {
      getApp().globalData.menuMode = o.fulfillment === 'dinein' ? 'dinein' : 'takeout';
      wx.switchTab({ url: '/pages/menu/menu' });
    }
  },
  openMap() {
    const s = this.data.shop;
    if (s.latitude && s.longitude)
      wx.openLocation({ latitude: s.latitude, longitude: s.longitude, name: s.shopName, address: s.address });
  },
  contact() {
    this.setData({ contactOpen: true });
  },
  closeContact() {
    this.setData({ contactOpen: false });
  },
  goRecharge() {
    wx.navigateTo({ url: '/pages/member/member' });
  },
  async showQr() {
    if (this.data.busy) return;
    try {
      const qr = await api.call('verificationQrcode', { id: this.id }, { loading: '加载凭证' });
      this.setData({ qr: qr.fileID || '' });
    } catch (e) {}
  },
});
