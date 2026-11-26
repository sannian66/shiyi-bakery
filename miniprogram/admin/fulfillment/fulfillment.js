const app = getApp();
const api = require('../../utils/api');
const { decorateOrder, money, parseYuan, time, navigate } = require('../../utils/util');

const DEFAULT_CONFIG = {
  kuaidi100: {
    enabled: false,
    key: '',
    secret: '',
    trackingKey: '',
    printerId: '',
    callbackUrl: '',
    defaultWeightKg: '',
    trackingEnabled: true,
    sender: { name: '', phone: '', address: '' },
    carriers: [],
  },
  dada: {
    enabled: false,
    appKey: '',
    appSecret: '',
    sourceId: '',
    shopNo: '',
    callbackUrl: '',
    defaultWeightKg: '',
    environment: 'production',
    cargoType: '',
  },
};
const requestId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
const ask = (title, content) =>
  new Promise((resolve) =>
    wx.showModal({ title, content, success: (r) => resolve(r.confirm), fail: () => resolve(false) }),
  );

Page({
  data: {
    kind: 'express',
    groups: [],
    shipments: [],
    batches: [],
    carriers: [{ code: '', name: '使用各团默认快递' }],
    carrierIndex: 0,
    selectedCount: 0,
    loading: true,
    loaded: false,
    loadError: '',
    busy: false,
    isOwner: false,
    configOpen: false,
    config: DEFAULT_CONFIG,
    activeBatch: null,
    availability: {},
    environments: ['正式商户', '测试商户'],
    manualCancelId: '',
    manualReason: '',
    manualFee: '',
    returnId: '',
    returnReason: '',
  },
  async onLoad(o) {
    this.groupId = o.groupId || '';
    this.preselectId = o.orderId || '';
    this.selected = new Set();
    this.alive = true;
    if (o.kind === 'courier' || o.kind === 'express') this.setData({ kind: o.kind }); // O4-P2：首页「跑腿被平台取消」告警直达跑腿页
    await app.ensureLogin();
    try {
      const me = await api.call('login', {}, { silent: true });
      this.setData({ isOwner: !!me.isOwner });
    } catch (_) {}
    await this.load();
  },
  onShow() {
    this.alive = true;
    if (this.loaded) this.load();
  },
  onHide() {
    this.alive = false;
    clearTimeout(this.pollTimer);
  },
  onUnload() {
    this.alive = false;
    clearTimeout(this.pollTimer);
  },
  async load() {
    try {
      const r = await api.call('fulfillmentOrders', { groupId: this.groupId }, { silent: true });
      this.allGroups = r.groups || [];
      if (this.preselectId) {
        const g = this.allGroups.find((g) => g.orderIds.includes(this.preselectId));
        if (g) {
          this.selected.add(g.id);
          this.setData({ kind: g.fulfillment });
        }
        this.preselectId = '';
      }
      const carriers = [{ code: '', name: '使用各团默认快递' }, ...(r.carriers || [])];
      this.setData({
        shipments: (r.shipments || []).map((s) => ({
          ...s,
          createdText: time(s.createdAt),
          feeText: money(s.actualFee || 0),
          canReprint: s.fulfillment === 'express' && s.taskId && s.state !== 'cancelled',
          canCancel:
            !['in_transit', 'completed', 'cancelled', 'returned'].includes(s.state) &&
            !(s.state === 'exception' && s.handedOverAt),
          canHandover:
            s.fulfillment === 'express' &&
            s.waybill &&
            !['in_transit', 'completed', 'cancelled', 'exception', 'cancellation_check', 'returned'].includes(s.state),
          canReturn: s.state === 'exception' && (s.fulfillment === 'express' || s.providerStatus === 10),
        })),
        batches: r.batches || [],
        availability: r.availability,
        carriers,
        carrierIndex: this.data.carrierIndex < carriers.length ? this.data.carrierIndex : 0,
        loading: false,
        loaded: true,
        loadError: '',
      });
      this.applyGroups();
      this.loaded = true;
    } catch (e) {
      // P1：加载失败不能落到“没有待安排”的空态；已有数据时保留原列表并提示可能不是最新的
      this.setData({ loading: false, loadError: (e && e.message) || '网络不太好' });
    }
  },
  applyGroups() {
    const groups = (this.allGroups || [])
      .filter((g) => g.fulfillment === this.data.kind)
      .map((g) => ({
        ...g,
        selected: !g.blockedReason && this.selected.has(g.id),
        shippingText: money(g.totalShipping),
        orders: g.orders.map(decorateOrder),
      }));
    const valid = new Set(groups.filter((g) => !g.blockedReason).map((g) => g.id));
    this.selected = new Set([...this.selected].filter((id) => valid.has(id)));
    this.setData({ groups, selectedCount: this.selected.size });
  },
  switchKind(e) {
    if (this.data.busy) return;
    this.selected.clear();
    this.setData({ kind: e.currentTarget.dataset.kind });
    this.applyGroups();
  },
  toggle(e) {
    const id = e.currentTarget.dataset.id,
      g = this.data.groups.find((g) => g.id === id);
    if (g?.blockedReason) {
      wx.showToast({ title: '模拟订单不能用于正式配送', icon: 'none' });
      return;
    }
    if (this.selected.has(id)) this.selected.delete(id);
    else this.selected.add(id);
    this.applyGroups();
  },
  selectAll() {
    const eligible = this.data.groups.filter((g) => !g.blockedReason);
    if (this.selected.size === eligible.length) this.selected.clear();
    else eligible.forEach((g) => this.selected.add(g.id));
    this.applyGroups();
  },
  selectCarrier(e) {
    this.setData({ carrierIndex: Number(e.detail.value) });
  },
  openOrder(e) {
    navigate('/admin/order/order?id=' + e.currentTarget.dataset.id);
  },
  async startBatch() {
    if (this.data.busy || !this.selected.size) return;
    const groups = this.data.groups.filter((g) => this.selected.has(g.id));
    const orderIds = groups.flatMap((g) => g.orderIds),
      carrier = this.data.carriers[this.data.carrierIndex]?.code || '';
    const content =
      this.data.kind === 'express'
        ? `为${groups.length}个包裹创建运单并直接打印面单，关联${orderIds.length}笔原订单。`
        : `为${groups.length}个配送组叫骑手，关联${orderIds.length}笔原订单。平台费用由店铺支付。`;
    if (!(await ask(this.data.kind === 'express' ? '批量取号并打印' : '发起跑腿配送', content))) return;
    this.setData({ busy: true });
    const batchKey = JSON.stringify([orderIds.slice().sort(), carrier, this.data.kind]);
    if (this.batchRequestKey !== batchKey) {
      this.batchRequestId = '';
      this.batchRequestKey = batchKey;
    }
    this.batchRequestId ||= requestId();
    try {
      const b = await api.call(
        'createShipmentBatch',
        { orderIds, carrier, kind: this.data.kind, requestId: this.batchRequestId },
        { loading: '创建任务' },
      );
      this.batchRequestId = '';
      this.selected.clear();
      this.setData({ activeBatch: b });
      await this.runBatch(b.id || b._id);
    } catch (_) {
    } finally {
      this.setData({ busy: false });
      await this.load();
    }
  },
  async runBatch(id) {
    let b = this.data.activeBatch;
    for (let i = 0; this.alive && i < (b?.total || 1) + 2; i++) {
      b = await api.call('runShipmentBatch', { id }, { silent: true });
      this.setData({ activeBatch: b });
      if (!(b.shipments || []).some((s) => ['queued', 'processing', 'waybill_created'].includes(s.state))) break;
    }
    this.pollBatch(id);
  },
  pollBatch(id) {
    clearTimeout(this.pollTimer);
    if (!this.alive) return;
    this.pollTimer = setTimeout(async () => {
      try {
        const b = await api.call('shipmentBatch', { id }, { silent: true });
        this.setData({ activeBatch: b });
        if (b.state === 'processing') this.pollBatch(id);
      } catch (_) {}
      this.load();
    }, 5000);
  },
  async retry(e) {
    if (this.data.busy) return;
    const id = e.currentTarget.dataset.id;
    this.setData({ busy: true });
    try {
      const b = await api.call('retryShipmentBatch', { id }, { loading: '查单重试' });
      this.setData({ activeBatch: b });
      await this.runBatch(id);
    } catch (_) {
    } finally {
      this.setData({ busy: false });
      this.load();
    }
  },
  async reprint(e) {
    if (this.data.busy || !(await ask('复打原面单', '仅打印原有运单，不会重新创建快递单。请先确认设备状态。'))) return;
    this.setData({ busy: true });
    try {
      await api.call(
        'reprintShipment',
        { id: e.currentTarget.dataset.id, requestId: requestId() },
        { loading: '提交打印' },
      );
      await this.load();
    } catch (_) {
    } finally {
      this.setData({ busy: false });
    }
  },
  async cancel(e) {
    if (this.data.busy || !(await ask('取消配送任务', '只有平台确认取消后才会解锁关联订单。跑腿取消可能产生费用。')))
      return;
    this.setData({ busy: true });
    try {
      await api.call('cancelShipment', { id: e.currentTarget.dataset.id }, { loading: '确认取消' });
      await this.load();
    } catch (_) {
      this.load();
    } finally {
      this.setData({ busy: false });
    }
  },
  async handover(e) {
    if (
      this.data.busy ||
      !(await ask('确认实际交寄', '请确认商品已备好，并已将包裹交给快递。确认后顾客会看到已发货。'))
    )
      return;
    this.setData({ busy: true });
    try {
      await api.call('markShipmentHandover', { id: e.currentTarget.dataset.id }, { loading: '记录交寄' });
      await this.load();
    } catch (_) {
    } finally {
      this.setData({ busy: false });
    }
  },
  confirmCancel(e) {
    if (!this.data.isOwner || this.data.busy) return;
    this.setData({ manualCancelId: e.currentTarget.dataset.id, manualReason: '', manualFee: '' });
    wx.pageScrollTo({ scrollTop: 0, duration: 200 });
  },
  // 评审4 P2-2：退回 / 拒签 / 跑腿返回完成后登记退回，订单回到待发货
  openReturn(e) {
    if (this.data.busy) return;
    this.setData({ returnId: e.currentTarget.dataset.id, returnReason: '' });
    wx.pageScrollTo({ scrollTop: 0, duration: 200 });
  },
  returnInput(e) {
    this.setData({ returnReason: e.detail.value });
  },
  closeReturn() {
    this.setData({ returnId: '' });
  },
  async saveReturn() {
    if (this.data.busy || !this.data.returnId) return;
    if (!this.data.returnReason.trim()) {
      wx.showToast({ title: '请填写核对说明', icon: 'none' });
      return;
    }
    if (
      !(await ask(
        '登记包裹已退回',
        '原运单会作废（保留记录），关联订单回到待发货。确认包裹已经回到店里或已和平台确认作废？',
      ))
    )
      return;
    this.setData({ busy: true });
    try {
      await api.call(
        'returnShipment',
        { id: this.data.returnId, reason: this.data.returnReason },
        { loading: '登记退回' },
      );
      this.setData({ returnId: '' });
      wx.showToast({ title: '已回到待发货，可重新发货', icon: 'none' });
      await this.load();
    } catch (_) {
    } finally {
      this.setData({ busy: false });
    }
  },
  manualInput(e) {
    this.setData({ [e.currentTarget.dataset.field]: e.detail.value });
  },
  closeManual() {
    this.setData({ manualCancelId: '' });
  },
  async saveManualCancel() {
    if (!this.data.isOwner || this.data.busy || !this.data.manualCancelId) return;
    if (!this.data.manualReason.trim()) {
      wx.showToast({ title: '请填写平台核对说明', icon: 'none' });
      return;
    }
    const feeText = this.data.manualFee.trim();
    if (feeText && !Number.isFinite(parseYuan(feeText))) {
      wx.showToast({ title: '取消费用最多两位小数', icon: 'none' });
      return;
    }
    if (
      !(await ask(
        '确认平台已取消',
        feeText
          ? `已核实取消费用为¥${feeText}。确认后解锁关联原订单。`
          : '尚未明确取消费用，系统将保留已发生配送费用标记。确认后解锁原订单。',
      ))
    )
      return;
    this.setData({ busy: true });
    try {
      await api.call(
        'confirmShipmentCancellation',
        {
          id: this.data.manualCancelId,
          reason: this.data.manualReason,
          ...(feeText ? { cancellationFee: parseYuan(feeText) } : {}),
        },
        { loading: '记录核对' },
      );
      this.setData({ manualCancelId: '' });
      await this.load();
    } catch (_) {
    } finally {
      this.setData({ busy: false });
    }
  },
  async toggleConfig() {
    if (!this.data.isOwner) return;
    if (this.data.configOpen) {
      this.setData({ configOpen: false });
      return;
    }
    try {
      const r = await api.call('integrationSettings', {}, { loading: '读取配置' });
      this.setData({
        configOpen: true,
        config: {
          kuaidi100: {
            ...DEFAULT_CONFIG.kuaidi100,
            ...r.settings.kuaidi100,
            sender: { ...DEFAULT_CONFIG.kuaidi100.sender, ...r.settings.kuaidi100?.sender },
          },
          dada: { ...DEFAULT_CONFIG.dada, ...r.settings.dada },
        },
      });
    } catch (_) {}
  },
  configInput(e) {
    const path = e.currentTarget.dataset.path;
    this.setData({ ['config.' + path]: e.detail.value });
  },
  configSwitch(e) {
    this.setData({ ['config.' + e.currentTarget.dataset.path]: e.detail.value });
  },
  setEnvironment(e) {
    this.setData({ 'config.dada.environment': Number(e.detail.value) === 1 ? 'sandbox' : 'production' });
  },
  addCarrier() {
    this.setData({
      'config.kuaidi100.carriers': [
        ...this.data.config.kuaidi100.carriers,
        {
          code: '',
          name: '',
          partnerId: '',
          partnerKey: '',
          partnerSecret: '',
          tempId: '',
          net: '',
          payType: 'MONTHLY',
          expType: '',
        },
      ],
    });
  },
  removeCarrier(e) {
    const list = this.data.config.kuaidi100.carriers.slice();
    list.splice(e.currentTarget.dataset.i, 1);
    this.setData({ 'config.kuaidi100.carriers': list });
  },
  async saveConfig() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const r = await api.call('saveIntegrationSettings', { settings: this.data.config }, { loading: '保存配置' });
      this.setData({ configOpen: false, availability: r.availability });
      wx.showToast({ title: '已保存', icon: 'success' });
      await this.load();
    } catch (_) {
    } finally {
      this.setData({ busy: false });
    }
  },
});
