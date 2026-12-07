const api = require('../../utils/api');
const { decorateOrder, money, time, refundLabel } = require('../../utils/util');
const EXPRESS = ['顺丰速运', '京东快递', '中通快递', '圆通速递', '韵达快递', 'EMS', '其他'];
const token = (prefix) => prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const ask = (options) =>
  new Promise((resolve) => wx.showModal({ ...options, success: resolve, fail: () => resolve({ confirm: false }) }));
Page({
  data: {
    o: null,
    isOwner: false,
    express: EXPRESS,
    expIndex: 0,
    expressNo: '',
    shipOpen: false,
    busy: false,
    refunds: [],
    refundOpen: false,
    refundLines: [],
    shippingAmount: '',
    refundReason: '',
    refundEstimate: 0,
    changeOpen: false,
    changeLines: [],
    changeAddress: null,
    changeRemark: '',
    changePreview: null,
    candidates: [],
    pickOpen: false,
    stockOpen: false,
    stockLines: [],
    stockRefundId: '',
  },
  onLoad(q) {
    this.id = q.id;
    this.includeArchived = q.includeArchived === '1';
  },
  onShow() {
    if (this.id) this.load();
  },
  async load() {
    try {
      const o = decorateOrder(await api.call('adminOrder', { id: this.id, includeArchived: this.includeArchived }));
      o.deletable = ['cancelled', 'completed', 'refunded'].includes(o.status) && !o.archived;
      o.readyText = time(o.readyAt);
      o.editable =
        o.status === 'paid' &&
        !!o.pricingPolicy &&
        !o.locked &&
        !o.preparingAt &&
        !o.readyAt &&
        !o.verifiedAt &&
        !o.verificationAt &&
        !o.shipmentId &&
        !o.fulfillmentLocked &&
        (!o.preparationStatus || o.preparationStatus === 'queued');
      this.setData({
        o,
        isOwner: !!getApp().globalData.isOwner,
        refunds: (o.refunds || []).map((r) => ({
          ...r,
          label: refundLabel(r.status),
          timeText: time(r.createdAt),
          canReturn:
            ['success', 'succeeded', 'completed'].includes(r.status) &&
            r.requiresReturn &&
            !r.stockReturned &&
            (r.items || []).some((l) => l.qty > (l.returnedQty || 0)),
        })),
        expressNo: o.expressNo || '',
        expIndex: Math.max(0, EXPRESS.indexOf(o.expressCompany)),
      });
    } catch (e) {}
  },
  copy(e) {
    wx.setClipboardData({ data: e.currentTarget.dataset.v });
  },
  copyAddress() {
    const a = this.data.o.address;
    if (a)
      wx.setClipboardData({
        data: `${a.name} ${a.phone} ${a.province || ''}${a.city || ''}${a.district || ''}${a.detail}`,
      });
  },
  callBuyer() {
    const phoneNumber = this.data.o.address && this.data.o.address.phone;
    if (phoneNumber) wx.makePhoneCall({ phoneNumber });
  },
  callPickup() {
    if (this.data.o.pickupPhone) wx.makePhoneCall({ phoneNumber: this.data.o.pickupPhone });
  },
  start() {
    this.act('startPreparation', '已开始制作');
  },
  serve() {
    this.act('serveOrder', '已出餐');
  },
  ready() {
    this.act('readyOrder', '已备好');
  },
  complete() {
    this.act('completeOrder', '已完成');
  },
  async act(action, message) {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      await api.call(action, { id: this.id }, { loading: true });
      wx.showToast({ title: message, icon: 'none' });
      await this.load();
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  viewFunds() {
    if (this.data.o.openid)
      wx.navigateTo({ url: '/admin/finance/finance?openid=' + encodeURIComponent(this.data.o.openid) });
  },
  fulfillment() {
    wx.navigateTo({ url: '/admin/fulfillment/fulfillment?orderId=' + this.id });
  },
  printLabels() {
    wx.navigateTo({ url: '/admin/label-printer/label-printer?orderId=' + encodeURIComponent(this.id) });
  },
  verify() {
    const code = this.data.o.verificationCode;
    wx.navigateTo({ url: '/admin/verification/verification' + (code ? '?code=' + encodeURIComponent(code) : '') });
  },
  openShip() {
    const o = this.data.o;
    if (o.fulfillment !== 'express' || o.shipmentId || o.locked || !['paid', 'shipped'].includes(o.status)) return;
    this.setData({ shipOpen: true });
  },
  closeShip() {
    this.setData({ shipOpen: false });
  },
  onExp(e) {
    this.setData({ expIndex: Number(e.detail.value) });
  },
  onNo(e) {
    this.setData({ expressNo: e.detail.value.trim() });
  },
  scanNo() {
    wx.scanCode({ scanType: ['barCode'], success: (r) => this.setData({ expressNo: r.result }) });
  },
  async ship() {
    if (!this.data.expressNo || this.data.busy) return;
    const yes = await ask({
      title: '确认已经交寄？',
      content: '填写单号后会标记实际发货并通知顾客。尚未交寄请使用发货管理创建运单。',
    });
    if (!yes.confirm) return;
    this.setData({ busy: true });
    try {
      await api.call(
        'shipOrder',
        { id: this.id, expressCompany: EXPRESS[this.data.expIndex], expressNo: this.data.expressNo },
        { loading: true },
      );
      this.setData({ shipOpen: false });
      await this.load();
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  refund() {
    const o = this.data.o;
    const refundLines = o.items.map((l) => ({
      ...l,
      lineId: l.lineId || l.productId + ':' + l.skuId,
      maxQty: Math.max(0, l.qty - (l.refundedQty || 0)),
      selectedQty: 0,
    }));
    this.refundToken = null;
    this.setData({ refundOpen: true, refundLines, shippingAmount: '', refundReason: '', refundEstimate: 0 });
  },
  closeRefund() {
    if (!this.data.busy) this.setData({ refundOpen: false });
  },
  refundQty(e) {
    this.refundToken = null;
    const i = Number(e.currentTarget.dataset.i),
      qty = Math.max(0, Math.min(this.data.refundLines[i].maxQty, Math.floor(Number(e.detail.value) || 0)));
    this.setData({ [`refundLines[${i}].selectedQty`]: qty });
    this.estimateRefund();
  },
  refundShipping(e) {
    this.refundToken = null;
    this.setData({ shippingAmount: e.detail.value });
    this.estimateRefund();
  },
  refundReason(e) {
    this.refundToken = null;
    this.setData({ refundReason: e.detail.value });
  },
  selectAllRefund() {
    this.refundToken = null;
    this.setData({ refundLines: this.data.refundLines.map((l) => ({ ...l, selectedQty: l.maxQty })) });
    this.estimateRefund();
  },
  estimateRefund() {
    const o = this.data.o;
    let amount = 0;
    this.data.refundLines.forEach((l) => {
      const net = l.netAmount == null ? l.price * l.qty - (l.discountAmount || 0) : l.netAmount;
      if (l.selectedQty)
        amount += Math.max(
          0,
          Math.floor((net * ((l.refundedQty || 0) + l.selectedQty)) / l.qty) - (l.refundedAmount || 0),
        );
    });
    let fee = Math.max(0, Math.round((Number(this.data.shippingAmount) || 0) * 100));
    if (
      this.data.refundLines.every((l) => l.maxQty === l.selectedQty) &&
      !o.deliveryCostIncurred &&
      !o.shipmentId &&
      !o.shippedAt
    )
      fee = Math.max(0, o.shippingFee - (o.shippingRefundedAmount || 0));
    this.setData({ refundEstimate: amount + fee });
  },
  async submitRefund() {
    if (this.data.busy) return;
    const items = this.data.refundLines
      .filter((l) => l.selectedQty > 0)
      .map((l) => ({ lineId: l.lineId, qty: l.selectedQty }));
    const shippingAmount = Math.round((Number(this.data.shippingAmount) || 0) * 100);
    if (!items.length && !(shippingAmount > 0)) return wx.showToast({ title: '请选择退款商品或运费', icon: 'none' });
    const yes = await ask({
      title: `确认退款约 ¥${money(this.data.refundEstimate)}？`,
      content: '将按实付金额原路退款。已制作或交付的商品，需要退回验收后再恢复库存。',
      confirmText: '确认退款',
    });
    if (!yes.confirm) return;
    this.refundToken = this.refundToken || token('refund');
    this.setData({ busy: true });
    try {
      const r = await api.call(
        'refundOrder',
        { id: this.id, items, shippingAmount, reason: this.data.refundReason, requestId: this.refundToken },
        { loading: '退款中' },
      );
      this.setData({ refundOpen: false });
      wx.showToast({ title: r.status === 'success' ? '退款成功' : '退款处理中，请稍后刷新', icon: 'none' });
      await this.load();
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  async openChange() {
    const o = this.data.o;
    if (!o.editable) return;
    this.changeToken = null;
    this.setData({
      changeOpen: true,
      changeLines: o.items.map((l) => ({ ...l, qty: Math.max(0, l.qty - (l.refundedQty || 0)) })),
      changeAddress: o.address ? { ...o.address } : null,
      changeRemark: o.remark || '',
      changePreview: null,
    });
    try {
      let candidates;
      if (o.source === 'group') {
        const groups = await api.call('adminGroups');
        const g = groups.find((g) => g._id === o.groupId);
        candidates = g ? g.items.map((l) => ({ ...l, key: l.productId + ':' + l.skuId })) : [];
      } else {
        const { products } = await api.call('products');
        candidates = products
          .filter((p) => !p.archived && !p.deleted && p.onSale)
          .flatMap((p) =>
            p.skus.map((s) => ({
              key: p._id + ':' + s.id,
              productId: p._id,
              skuId: s.id,
              name: p.name,
              skuName: s.name,
              price: s.price,
              image: p.images[0] || '',
            })),
          );
      }
      this.setData({ candidates });
    } catch (e) {}
  },
  closeChange() {
    if (!this.data.busy) this.setData({ changeOpen: false, pickOpen: false });
  },
  changeQty(e) {
    const i = Number(e.currentTarget.dataset.i);
    this.setData({
      [`changeLines[${i}].qty`]: Math.max(0, Math.min(99, Math.floor(Number(e.detail.value) || 0))),
      changePreview: null,
    });
    this.changeToken = null;
  },
  changeAddress(e) {
    this.setData({ [`changeAddress.${e.currentTarget.dataset.k}`]: e.detail.value, changePreview: null });
    this.changeToken = null;
  },
  changeRemark(e) {
    this.setData({ changeRemark: e.detail.value, changePreview: null });
    this.changeToken = null;
  },
  chooseChangeLocation() {
    wx.chooseLocation({
      success: (r) => {
        this.setData({
          changeAddress: {
            ...this.data.changeAddress,
            lat: r.latitude,
            lng: r.longitude,
            detail: r.address + (r.name ? ' ' + r.name : ''),
          },
          changePreview: null,
        });
        this.changeToken = null;
      },
      fail: (e) => {
        const msg = (e && e.errMsg) || '';
        if (/cancel/i.test(msg)) return;
        if (/auth deny|authorize|privacy/i.test(msg)) {
          wx.showModal({
            title: '需要位置权限',
            content: '请在小程序设置中允许使用位置信息',
            confirmText: '去设置',
            success: (r) => r.confirm && wx.openSetting(),
          });
        } else {
          wx.showToast({ title: '地图选址暂不可用', icon: 'none' });
        }
      },
    });
  },
  pickChangeItem() {
    this.setData({ pickOpen: true });
  },
  closePick() {
    this.setData({ pickOpen: false });
  },
  addChangeItem(e) {
    const candidate = this.data.candidates.find((c) => c.key === e.currentTarget.dataset.key);
    if (!candidate) return;
    const lines = this.data.changeLines.slice();
    const old = lines.find((l) => l.productId === candidate.productId && l.skuId === candidate.skuId);
    if (old) old.qty = Math.min(99, old.qty + 1);
    else lines.push({ ...candidate, qty: 1 });
    this.setData({ changeLines: lines, changePreview: null, pickOpen: false });
    this.changeToken = null;
  },
  changePayload() {
    return {
      id: this.id,
      items: this.data.changeLines
        .filter((l) => l.qty > 0)
        .map((l) => ({ productId: l.productId, skuId: l.skuId, qty: l.qty })),
      address: this.data.changeAddress,
      remark: this.data.changeRemark,
    };
  },
  async previewChange() {
    if (!this.changePayload().items.length) return wx.showToast({ title: '全部退掉请使用退款操作', icon: 'none' });
    this.setData({ changePreview: null });
    try {
      const changePreview = await api.call('previewOrderChange', this.changePayload(), { loading: '核算差价' });
      this.setData({ changePreview });
    } catch (e) {}
  },
  async submitChange() {
    if (this.data.busy || !this.data.changePreview) return;
    const difference = this.data.changePreview.difference;
    const yes = await ask({
      title: '确认修改订单？',
      content:
        difference > 0
          ? `顾客需补 ¥${money(difference)}，补款完成前暂停制作或发货；超时撤销本次修改。`
          : difference < 0
            ? `原路退差价 ¥${money(-difference)}，退款成功后修改生效。`
            : '差价为0，确认后直接修改生效。',
    });
    if (!yes.confirm) return;
    this.changeToken = this.changeToken || token('change');
    this.setData({ busy: true });
    try {
      const c = await api.call(
        'createOrderChange',
        { ...this.changePayload(), quoteToken: this.data.changePreview.quoteToken, requestId: this.changeToken },
        { loading: '提交改单' },
      );
      this.setData({ changeOpen: false });
      wx.showToast({ title: c.difference > 0 ? '请顾客在订单页补款' : '已提交修改', icon: 'none' });
      await this.load();
    } catch (e) {
      if (/报价|核算|版本|订单.*变化|重新预览/.test(e.message || '')) {
        this.setData({ changePreview: null });
        this.changeToken = null;
      }
    } finally {
      this.setData({ busy: false });
    }
  },
  async cancelChange() {
    const c = this.data.o.pendingChange;
    if (!c) return;
    const yes = await ask({
      title: '撤销本次改单？',
      content: '未完成补款的修改将撤销，新增库存释放，恢复原订单履约。',
    });
    if (yes.confirm) {
      try {
        await api.call('cancelOrderChange', { id: c._id || c.id }, { loading: true });
        await this.load();
      } catch (e) {}
    }
  },
  confirmManualRefund(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: '确认退款已线下处理',
      editable: true,
      placeholderText: '填写商户平台处理单号或说明',
      confirmText: '确认结案',
      success: async (r) => {
        if (!r.confirm) return;
        const note = (r.content || '').trim();
        if (!note) return wx.showToast({ title: '请填写处理说明', icon: 'none' });
        try {
          await api.call('confirmManualRefund', { id, note }, { loading: '处理中' });
          wx.showToast({ title: '已结案', icon: 'none' });
          await this.load();
        } catch (err) {}
      },
    });
  },
  openStock(e) {
    const r = this.data.refunds.find((r) => r._id === e.currentTarget.dataset.id);
    if (!r) return;
    this.setData({
      stockOpen: true,
      stockRefundId: r._id,
      stockLines: r.items.map((l) => ({
        ...l,
        maxQty: Math.max(0, l.qty - (l.returnedQty || 0)),
        selectedQty: Math.max(0, l.qty - (l.returnedQty || 0)),
        name:
          (this.data.o.items.find((i) => (i.lineId || i.productId + ':' + i.skuId) === l.lineId) || {}).name || '商品',
      })),
    });
  },
  closeStock() {
    this.setData({ stockOpen: false });
  },
  stockQty(e) {
    const i = Number(e.currentTarget.dataset.i);
    this.setData({
      [`stockLines[${i}].selectedQty`]: Math.max(
        0,
        Math.min(this.data.stockLines[i].maxQty, Math.floor(Number(e.detail.value) || 0)),
      ),
    });
  },
  async submitStock() {
    const items = this.data.stockLines
      .filter((l) => l.selectedQty > 0)
      .map((l) => ({ lineId: l.lineId, qty: l.selectedQty }));
    if (!items.length) return;
    const yes = await ask({ title: '确认已验收可继续销售？', content: '只恢复本次确认的可再售数量。' });
    if (!yes.confirm) return;
    try {
      await api.call('returnRefundStock', { refundId: this.data.stockRefundId, items }, { loading: true });
      this.setData({ stockOpen: false });
      await this.load();
    } catch (e) {}
  },
  async remove() {
    const yes = await ask({
      title: '归档这个订单？',
      content: '订单从日常列表隐藏，付款、退款、流水和统计保留，可在归档列表恢复。',
    });
    if (!yes.confirm) return;
    try {
      await api.call('deleteOrder', { id: this.id }, { loading: true });
      wx.navigateBack();
    } catch (e) {}
  },
  async restore() {
    try {
      await api.call('restoreOrder', { id: this.id }, { loading: true });
      await this.load();
    } catch (e) {}
  },
});
