const api = require('../../utils/api');
const { decorateOrder, money, parseYuan, time, refundLabel, navigate } = require('../../utils/util');
const refundResolve = require('../../utils/refund-resolve');
const privacy = require('../../utils/privacy');
const NEED_OWNER = 'NEED_OWNER';
const EXPRESS = ['顺丰速运', '京东快递', '中通快递', '圆通速递', '韵达快递', 'EMS', '其他'];
const token = (prefix) => prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const ask = (options) =>
  new Promise((resolve) => wx.showModal({ ...options, success: resolve, fail: () => resolve({ confirm: false }) }));
Page({
  data: {
    o: null,
    loadError: '',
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
    candidatesError: '',
    pickOpen: false,
    stockOpen: false,
    stockLines: [],
    stockRefundId: '',
  },
  // 首次打开只在 onShow 加载一次（原 onLoad + onShow 会请求两次，C28）
  onLoad(q) {
    this.id = q.id;
    this.includeArchived = q.includeArchived === '1';
  },
  onShow() {
    if (this.id) this.load();
  },
  async load() {
    try {
      const o = decorateOrder(
        await api.call('adminOrder', { id: this.id, includeArchived: this.includeArchived }, { silent: !this.data.o }),
      );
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
          ...refundResolve.decorate(r),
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
    } catch (e) {
      if (!this.data.o) this.setData({ loadError: e.message || '网络不太好' });
    }
  },
  // 店主结案失败或长时间未完成的退款（重试 / 线下已退 / 撤销），结案后订单资金锁解除
  async resolveRefund(e) {
    if (this.data.busy) return;
    const { id, resolution } = e.currentTarget.dataset;
    const r = this.data.refunds.find((x) => x._id === id);
    if (!r || !this.data.isOwner) return;
    this.setData({ busy: true });
    try {
      const done = await refundResolve.resolve(r, resolution);
      if (done) {
        wx.showToast({ title: refundLabel(done.status), icon: 'none' });
        await this.load();
      }
    } catch (err) {
    } finally {
      this.setData({ busy: false });
    }
  },
  copy(e) {
    wx.setClipboardData({ data: e.currentTarget.dataset.v, fail: (err) => privacy.explainFail(err, '复制') });
  },
  copyAddress() {
    const a = this.data.o.address;
    if (a)
      wx.setClipboardData({
        data: `${a.name} ${a.phone} ${a.province || ''}${a.city || ''}${a.district || ''}${a.detail}`,
        fail: (err) => privacy.explainFail(err, '复制'),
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
  // “已出餐”会完成订单并通知顾客、不能撤销：与订单列表一致先二次确认（第三轮 UI P2）
  async serve() {
    if (this.data.busy) return;
    const o = this.data.o || {},
      label = o.pickupNo ? o.pickupNo + ' 号' : '这一单';
    const yes = await ask({
      title: '确认已出餐？',
      content: label + '将完成订单并通知顾客。完成后不能撤销。',
      confirmText: '已出餐',
    });
    if (!yes.confirm) return;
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
    if (this.data.o.openid) navigate('/admin/finance/finance?openid=' + encodeURIComponent(this.data.o.openid));
  },
  // 订单页 ↔ 履约页可能互相跳转：页面栈快满时 navigate 改用 redirectTo（F15）
  fulfillment() {
    navigate('/admin/fulfillment/fulfillment?orderId=' + this.id);
  },
  printLabels() {
    navigate('/admin/label-printer/label-printer?orderId=' + encodeURIComponent(this.id));
  },
  verify() {
    const code = this.data.o.verificationCode;
    navigate('/admin/verification/verification' + (code ? '?code=' + encodeURIComponent(code) : ''));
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
    wx.scanCode({
      scanType: ['barCode'],
      success: (r) => this.setData({ expressNo: r.result }),
      fail: (err) => privacy.explainFail(err, '扫码'),
    });
  },
  async ship() {
    if (this.data.busy) return;
    if (!this.data.expressNo) return wx.showToast({ title: '请先填写快递单号', icon: 'none' });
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
    let fee = Math.max(0, parseYuan(this.data.shippingAmount) || 0);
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
    const shippingText = String(this.data.shippingAmount || '').trim();
    const shippingAmount = shippingText ? parseYuan(shippingText) : 0;
    if (!Number.isFinite(shippingAmount))
      return wx.showToast({ title: '运费金额格式不对，最多两位小数', icon: 'none' });
    if (!items.length && !(shippingAmount > 0)) return wx.showToast({ title: '请选择退款商品或运费', icon: 'none' });
    const yes = await this.askOnce({
      title: `确认退款约 ¥${money(this.data.refundEstimate)}？`,
      content: '将按实付金额原路退款。已制作或交付的商品，需要退回验收后再恢复库存。',
      confirmText: '确认退款',
    });
    if (!yes.confirm || this.data.busy) return; // 评审4-UI P3-6：确认弹窗回来后再查一次 busy
    this.refundToken = this.refundToken || token('refund');
    this.setData({ busy: true });
    try {
      const r = await api.call(
        'refundOrder',
        { id: this.id, items, shippingAmount, reason: this.data.refundReason, requestId: this.refundToken },
        { loading: '退款中', quietCodes: [NEED_OWNER] },
      );
      this.setData({ refundOpen: false });
      wx.showToast({ title: r.status === 'success' ? '退款成功' : '退款处理中，请稍后刷新', icon: 'none' });
      await this.load();
    } catch (e) {
      // 店员退款超过阈值：后端返回 NEED_OWNER，本次请求未执行，换新请求号以便店主重新发起（契约 C3）
      if (api.isCode(e, NEED_OWNER)) {
        this.refundToken = null;
        wx.showModal({
          title: '金额较大，需店主操作',
          content:
            e.message && e.message !== '出错了'
              ? e.message
              : '这笔退款超过店员可直接操作的金额，请联系店主在后台处理。',
          showCancel: false,
          confirmText: '知道了',
        });
      }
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
    await this.loadCandidates(o);
  },
  async retryCandidates() {
    await this.loadCandidates(this.data.o);
  },
  /** 改单候选商品：读取失败显示错误和重试，不显示成“没有可选商品”（评审3-UI P3-19） */
  async loadCandidates(o) {
    this.setData({ candidatesError: '' });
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
    } catch (e) {
      this.setData({ candidatesError: (e && e.message) || '网络不太好' });
    }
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
      fail: (err) => privacy.explainFail(err, '在地图上选择位置'),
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
    const yes = await this.askOnce({
      title: '确认修改订单？',
      content:
        difference > 0
          ? `顾客需补 ¥${money(difference)}，补款完成前暂停制作或发货；超时撤销本次修改。`
          : difference < 0
            ? `原路退差价 ¥${money(-difference)}，退款成功后修改生效。`
            : '差价为0，确认后直接修改生效。',
    });
    if (!yes.confirm || this.data.busy) return; // 评审4-UI P3-6：确认弹窗回来后再查一次 busy
    this.changeToken = this.changeToken || token('change');
    this.setData({ busy: true });
    try {
      const c = await api.call(
        'createOrderChange',
        { ...this.changePayload(), quoteToken: this.data.changePreview.quoteToken, requestId: this.changeToken },
        { loading: '提交改单', quietCodes: [NEED_OWNER] },
      );
      this.setData({ changeOpen: false });
      if (c.difference > 0)
        wx.showModal({
          title: '等顾客补款',
          content:
            c.notifyStatus === 'sent'
              ? '已给顾客推送补款通知，补款完成前暂停制作或发货，超时自动撤销本次修改。'
              : '没能给顾客推送通知（未开通补款提醒或顾客未授权），请联系顾客到订单页补款，超时自动撤销本次修改。',
          showCancel: false,
          confirmText: '知道了',
        });
      else wx.showToast({ title: '已提交修改', icon: 'none' });
      await this.load();
    } catch (e) {
      if (api.isCode(e, NEED_OWNER)) {
        this.changeToken = null;
        wx.showModal({
          title: '金额较大，需店主操作',
          content: e.message || '这次改单退差价超过店员可直接操作的金额，请联系店主处理。',
          showCancel: false,
          confirmText: '知道了',
        });
      } else if (api.isCode(e, 'CHANGE_QUOTE_CHANGED') || api.isCode(e, 'CHANGE_REQUEST_MISMATCH')) {
        this.setData({ changePreview: null });
        this.changeToken = null;
      }
    } finally {
      this.setData({ busy: false });
    }
  },
  /** 同一时刻只弹一个确认框（评审4-UI P3-6）：快速双击第二次直接返回“未确认” */
  async askOnce(opts) {
    if (this.asking) return { confirm: false };
    this.asking = true;
    try {
      return await ask(opts);
    } finally {
      this.asking = false;
    }
  },
  /** 统一的忙碌守卫（评审2-UI #27）：执行期间 busy=true，按钮显示禁用，重复点击忽略 */
  async busyRun(fn) {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      await fn();
    } catch (e) {
      console.error('admin order action', e);
    } finally {
      this.setData({ busy: false });
    }
  },
  async cancelChange() {
    const c = this.data.o.pendingChange;
    if (!c || this.data.busy) return;
    const yes = await this.askOnce({
      title: '撤销本次改单？',
      content: '未完成补款的修改将撤销，新增库存释放，恢复原订单履约。',
    });
    if (!yes.confirm || this.data.busy) return; // 评审4-UI P3-6：确认弹窗回来后再查一次 busy
    await this.busyRun(async () => {
      await api.call('cancelOrderChange', { id: c._id || c.id }, { loading: true });
      await this.load();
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
    if (this.data.busy) return;
    const items = this.data.stockLines
      .filter((l) => l.selectedQty > 0)
      .map((l) => ({ lineId: l.lineId, qty: l.selectedQty }));
    if (!items.length) return wx.showToast({ title: '请选择验收数量', icon: 'none' });
    const yes = await ask({ title: '确认已验收可继续销售？', content: '只恢复本次确认的可再售数量。' });
    if (!yes.confirm) return;
    this.setData({ busy: true });
    try {
      await api.call('returnRefundStock', { refundId: this.data.stockRefundId, items }, { loading: true });
      this.setData({ stockOpen: false });
      await this.load();
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  async remove() {
    if (this.data.busy) return;
    const yes = await ask({
      title: '归档这个订单？',
      content: '订单从日常列表隐藏，付款、退款、流水和统计保留，可在归档列表恢复。',
    });
    if (!yes.confirm) return;
    await this.busyRun(async () => {
      await api.call('deleteOrder', { id: this.id }, { loading: true });
      this.leave();
    });
  },
  /** 返回上一页；从分享或扫码直接进入时没有上一页，改回订单列表（评审3-UI P3-18） */
  leave() {
    wx.navigateBack({ fail: () => wx.redirectTo({ url: '/admin/orders/orders' }) });
  },
  async restore() {
    await this.busyRun(async () => {
      await api.call('restoreOrder', { id: this.id }, { loading: true });
      await this.load();
    });
  },
});
