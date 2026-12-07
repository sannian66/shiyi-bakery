const api = require('../../utils/api');
const { decorateOrder, money } = require('../../utils/util');

Page({
  data: { s: null, onlyUnshipped: true, mergingBusy: false, shippingBatch: null },
  onLoad(q) {
    this.id = q.id;
    this.shippingBatchId = wx.getStorageSync('shipping-refund:' + this.id) || '';
  },
  onShow() {
    this.alive = true;
    this.shippingPollCount = 0;
    clearInterval(this.shippingTimer);
    this.load();
    if (this.shippingBatchId) {
      this.pollShippingBatch();
      this.shippingTimer = setInterval(() => this.pollShippingBatch(), 15000);
    }
  },
  onHide() {
    this.alive = false;
    clearInterval(this.shippingTimer);
  },
  onUnload() {
    this.alive = false;
    clearInterval(this.shippingTimer);
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },
  async load() {
    try {
      const s = await api.call('groupSummary', { id: this.id });
      s.orders = s.orders.map(decorateOrder);
      s.mergeGroups = (s.mergeGroups || []).map((g) => ({
        ...g,
        expectedShippingYuan: money(g.totalShipping),
        orders: (g.orders || []).map(decorateOrder),
      }));
      this.setData({ s });
      wx.setNavigationBarTitle({ title: s.title });
    } catch (e) {}
  },
  toggle() {
    this.setData({ onlyUnshipped: !this.data.onlyUnshipped });
  },
  open(e) {
    wx.navigateTo({ url: '/admin/order/order?id=' + e.currentTarget.dataset.id });
  },

  goFulfillment() {
    wx.navigateTo({ url: '/admin/fulfillment/fulfillment?groupId=' + this.id });
  },
  expectedShipping(e) {
    this.mergeRequest = null;
    this.setData({ [`s.mergeGroups[${e.currentTarget.dataset.i}].expectedShippingYuan`]: e.detail.value });
  },
  async refundMerged(e) {
    if (this.data.mergingBusy) return;
    const group = this.data.s.mergeGroups[Number(e.currentTarget.dataset.i)];
    const expectedShippingAmount = Math.round(Number(group.expectedShippingYuan) * 100);
    if (
      !Number.isFinite(expectedShippingAmount) ||
      expectedShippingAmount < 0 ||
      expectedShippingAmount >= group.totalShipping
    )
      return wx.showToast({ title: '应收需低于已收，才能退差额', icon: 'none' });
    wx.showModal({
      title: `确认退多收邮费 ¥${money(group.totalShipping - expectedShippingAmount)}？`,
      content: '按原订单逐笔原路退款，保留各笔记录；不会改变商品库存。',
      success: async (r) => {
        if (!r.confirm) return;
        this.setData({ mergingBusy: true });
        const signature = group.id + ':' + expectedShippingAmount;
        if (!this.mergeRequest || this.mergeRequest.signature !== signature)
          this.mergeRequest = { signature, id: 'merge-' + group.id + '-' + Date.now().toString(36) };
        try {
          const batch = await api.call(
            'refundMergedShipping',
            { orderIds: group.orderIds, expectedShippingAmount, requestId: this.mergeRequest.id },
            { loading: '退差额中' },
          );
          this.shippingBatchId = batch.id || batch._id;
          wx.setStorageSync('shipping-refund:' + this.id, this.shippingBatchId);
          this.setShippingBatch(batch);
          wx.showToast({
            title: ['success', 'completed'].includes(batch.status) ? '邮费差额已退回' : '已提交，后台继续核对',
            icon: 'none',
          });
          await this.load();
          clearInterval(this.shippingTimer);
          if (this.alive !== false && !['success', 'completed', 'failed', 'cancelled'].includes(batch.status)) {
            this.shippingPollCount = 0;
            this.shippingTimer = setInterval(() => this.pollShippingBatch(), 15000);
          } else if (['success', 'completed', 'failed', 'cancelled'].includes(batch.status)) {
            wx.removeStorageSync('shipping-refund:' + this.id);
          }
        } catch (e) {
        } finally {
          this.setData({ mergingBusy: false });
        }
      },
    });
  },
  setShippingBatch(batch) {
    this.setData({
      shippingBatch: {
        ...batch,
        statusText: ['success', 'completed'].includes(batch.status) ? '已完成' : '处理中，后台继续核对',
        results: (batch.results || []).map((r) => ({
          ...r,
          statusText: r.status === 'success' ? '已退回' : r.error ? '待核对' : '处理中',
        })),
      },
    });
  },
  async pollShippingBatch() {
    if (!this.shippingBatchId || this.alive === false) return;
    if ((this.shippingPollCount = (this.shippingPollCount || 0) + 1) > 20) {
      clearInterval(this.shippingTimer);
      return;
    }
    try {
      const batch = await api.call('shippingRefundBatch', { id: this.shippingBatchId }, { silent: true });
      if (this.alive === false) return;
      this.setShippingBatch(batch);
      if (['success', 'completed', 'failed', 'cancelled'].includes(batch.status)) {
        clearInterval(this.shippingTimer);
        wx.removeStorageSync('shipping-refund:' + this.id);
        this.shippingBatchId = '';
        this.mergeRequest = null;
        await this.load();
      }
    } catch (e) {}
  },

  // 复制成文本，方便发给快递员或贴到表格
  copyAll() {
    const { s, onlyUnshipped } = this.data;
    const list = s.orders.filter((o) => !onlyUnshipped || o.status === 'paid');
    const bake = s.bake.map((b) => `${b.name.replace('｜默认', '')} × ${b.qty}`).join('\n');
    const lines = list.map((o, i) => {
      const goods = o.items
        .filter((it) => it.qty > (it.refundedQty || 0))
        .map(
          (it) => `${it.name}${it.skuName !== '默认' ? '(' + it.skuName + ')' : ''}×${it.qty - (it.refundedQty || 0)}`,
        )
        .join('，');
      const a = o.address || {};
      return `${i + 1}. ${a.name || o.typeText} ${a.phone || o.pickupPhone || ''}\n${o.addressText || o.pickupTimeText}\n${goods}${o.remark ? '\n备注：' + o.remark : ''}`;
    });
    wx.setClipboardData({
      data: `【${s.title}】\n共 ${s.orderCount} 单，¥${money(s.income)}\n\n— 备货 —\n${bake}\n\n— 发货 —\n${lines.join('\n\n')}`,
    });
  },
});
