const api = require('../../utils/api');
const { decorateOrder, time } = require('../../utils/util');
const STATUS = {
  queued: '等待电脑打印',
  printing: '电脑正在处理',
  spooled: '已提交电脑打印队列',
  uncertain: '打印结果待现场核对',
  failed: '提交失败',
  cancelled: '已取消',
};
const ask = (options) =>
  new Promise((resolve) => wx.showModal({ ...options, success: resolve, fail: () => resolve({ confirm: false }) }));
const token = () => 'label-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

Page({
  data: {
    order: null,
    orderId: '',
    isOwner: false,
    serviceUrl: '',
    devices: [],
    jobs: [],
    deviceIndex: 0,
    selectedDeviceName: '',
    printerName: '店内标签机',
    pairing: null,
    busy: false,
    loading: true,
    loadError: '',
    pendingPrint: false,
    canPrint: false,
  },
  onLoad(q) {
    this.orderId = q.orderId || '';
    this.requestKey = 'label-print-request:' + this.orderId;
    this.pendingRequest = this.orderId ? wx.getStorageSync(this.requestKey) || null : null;
    this.setData({ orderId: this.orderId, pendingPrint: !!this.pendingRequest });
  },
  onShow() {
    this.visible = true;
    this.load();
  },
  onHide() {
    this.visible = false;
    clearTimeout(this.pollTimer);
  },
  onUnload() {
    this.visible = false;
    this.loadVersion = (this.loadVersion || 0) + 1;
    clearTimeout(this.pollTimer);
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },
  schedulePoll() {
    clearTimeout(this.pollTimer);
    if (!this.visible) return;
    const activeJob = (this.data.jobs || []).some((j) => j.status === 'queued' || j.status === 'printing');
    const activePairing = !!(this.data.pairing && this.data.pairing.expiresAt > Date.now());
    if (!activeJob && !activePairing) return;
    if ((this.pollCount = (this.pollCount || 0) + 1) > 40) return;
    this.pollTimer = setTimeout(() => this.load(true), 15000);
  },
  async load(silent = false) {
    const version = (this.loadVersion = (this.loadVersion || 0) + 1);
    if (!silent) this.pollCount = 0;
    clearTimeout(this.pollTimer);
    try {
      await getApp().ready;
      const [result, rawOrder, login] = await Promise.all([
        api.call('labelPrintJobs', { orderId: this.orderId }, { silent }),
        this.orderId && !silent ? api.call('adminOrder', { id: this.orderId }, { silent }) : Promise.resolve(null),
        silent ? Promise.resolve({ isOwner: getApp().globalData.isOwner }) : getApp().login(),
      ]);
      if (version !== this.loadVersion) return;
      const selectedId =
        (this.pendingRequest && this.pendingRequest.deviceId) || (this.data.devices[this.data.deviceIndex] || {}).id;
      const devices = (result.devices || [])
        .filter((d) => !d.revokedAt)
        .map((d) => ({
          ...d,
          online: !!d.lastSeenAt && d.lastSeenAt > Date.now() - 60000,
          lastSeenText: time(d.lastSeenAt),
        }));
      const deviceIndex = Math.max(
        0,
        devices.findIndex((d) => d.id === selectedId),
      );
      const order = rawOrder ? decorateOrder(rawOrder) : this.data.order;
      this.setData({
        order,
        devices,
        deviceIndex,
        serviceUrl: result.serviceUrl || '',
        selectedDeviceName: (devices[deviceIndex] || {}).name || '',
        isOwner: !!(login && login.isOwner),
        jobs: (result.jobs || []).map((j) => ({
          ...j,
          statusText: STATUS[j.status] || '处理中',
          timeText: time(j.createdAt),
          canCancel: j.status === 'queued' || j.status === 'failed',
        })),
        canPrint:
          !!order &&
          !order.archived &&
          !order.locked &&
          ['paid', 'shipped', 'completed'].includes(order.status) &&
          order.count > 0,
        loading: false,
        loadError: '',
        pendingPrint: !!this.pendingRequest,
      });
    } catch (e) {
      if (version !== this.loadVersion) return;
      this.setData({ loading: false, loadError: e.message || '标签任务读取失败，请刷新重试', canPrint: false });
      if (e.code === 403) wx.navigateBack();
    } finally {
      if (version === this.loadVersion) this.schedulePoll();
    }
  },
  refresh() {
    this.load();
  },
  selectDevice(e) {
    if (this.data.busy || this.pendingRequest) return;
    const deviceIndex = Math.max(0, Math.min(this.data.devices.length - 1, Number(e.detail.value) || 0));
    this.setData({ deviceIndex, selectedDeviceName: (this.data.devices[deviceIndex] || {}).name || '' });
  },
  printerNameInput(e) {
    this.setData({ printerName: e.detail.value });
  },
  async pair() {
    if (!this.data.isOwner || this.data.busy) return;
    const name = this.data.printerName.trim();
    if (!name) return wx.showToast({ title: '请输入打印机名称', icon: 'none' });
    this.setData({ busy: true });
    try {
      const pairing = await api.call('createLabelPrinterPair', { name }, { loading: '生成配对码' });
      this.setData({ pairing: { ...pairing, expiresText: time(pairing.expiresAt) } });
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  copyCode() {
    if (this.data.pairing) wx.setClipboardData({ data: this.data.pairing.code });
  },
  copyServiceUrl() {
    if (this.data.serviceUrl) wx.setClipboardData({ data: this.data.serviceUrl });
  },
  async revoke(e) {
    if (!this.data.isOwner || this.data.busy) return;
    const device = this.data.devices.find((d) => d.id === e.currentTarget.dataset.id);
    if (!device) return;
    const yes = await ask({
      title: '断开这台打印机？',
      content: device.name + ' 的电脑客户端将不能继续读取标签任务，需要重新配对。',
      confirmText: '断开连接',
    });
    if (!yes.confirm) return;
    this.setData({ busy: true });
    try {
      await api.call('revokeLabelPrinter', { deviceId: device.id }, { loading: true });
      await this.load();
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  async print() {
    if (this.data.busy || (!this.data.canPrint && !this.pendingRequest)) return;
    const device = this.pendingRequest
      ? { id: this.pendingRequest.deviceId, name: this.pendingRequest.deviceName || '原打印机', online: false }
      : this.data.devices[this.data.deviceIndex];
    if (!device) return wx.showToast({ title: '请先配对并选择打印机', icon: 'none' });
    if (!this.pendingRequest) {
      const repeated = this.data.jobs.length > 0;
      const yes = await ask({
        title: repeated ? '确认再次打印标签？' : '确认打印商品标签？',
        content:
          (repeated ? '请先在电脑和打印机旁核对原任务，确认确实需要复打。\n' : '') +
          '每件商品一张，共 ' +
          this.data.order.count +
          ' 张，使用 40×30mm 标签纸。' +
          (!device.online ? '\n电脑当前未连接，打开客户端后才会打印。' : ''),
        confirmText: repeated ? '确认复打' : '打印标签',
      });
      if (!yes.confirm) return;
      this.pendingRequest = { orderId: this.orderId, deviceId: device.id, requestId: token() };
      wx.setStorageSync(this.requestKey, this.pendingRequest);
      this.setData({ pendingPrint: true });
    }
    this.setData({ busy: true });
    try {
      await api.call('createLabelPrintJob', this.pendingRequest, { loading: '提交标签任务' });
      this.pendingRequest = null;
      wx.setStorageSync(this.requestKey, null);
      this.setData({ pendingPrint: false });
      wx.showToast({ title: '标签任务已提交', icon: 'none' });
      await this.load();
    } catch (e) {
      if ([400, 403, 404].includes(e.code)) {
        this.pendingRequest = null;
        wx.setStorageSync(this.requestKey, null);
        this.setData({ pendingPrint: false });
      }
    } finally {
      this.setData({ busy: false });
    }
  },
  async cancel(e) {
    if (this.data.busy) return;
    const job = this.data.jobs.find((j) => j.id === e.currentTarget.dataset.id);
    if (!job || !job.canCancel) return;
    const yes = await ask({
      title: '取消这个标签任务？',
      content: '仅取消尚未提交到电脑打印队列的任务。已经出纸的标签需要现场处理。',
      confirmText: '取消任务',
    });
    if (!yes.confirm) return;
    this.setData({ busy: true });
    try {
      await api.call('cancelLabelPrintJob', { id: job.id }, { loading: true });
      await this.load();
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  openOrder(e) {
    wx.navigateTo({ url: '/admin/order/order?id=' + encodeURIComponent(e.currentTarget.dataset.id) });
  },
});
