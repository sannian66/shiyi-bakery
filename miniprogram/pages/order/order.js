const api = require('../../utils/api');
const pay = require('../../utils/pay');
const {
  decorateOrder,
  countdown,
  time,
  refundLabel,
  parseScene,
  shipmentState,
  navigate,
} = require('../../utils/util');
const privacy = require('../../utils/privacy');
// 评审3-UI P1-1：付款/补款倒计时到期后只立即刷新一次；服务端仍返回待付款（关单要等维护任务）时
// 改为低频轮询，间隔 15→20→30 秒（之后保持 30 秒），最多 EXPIRED_POLL_MAX 次，用尽后停表等顾客下拉刷新
const EXPIRED_POLL = [15000, 20000, 30000],
  EXPIRED_POLL_MAX = 10;
// 评审3-UI P2-1：付款后没确认到（回调未到）时每 5 秒查一次，最多 CONFIRM_POLL_MAX 次（约 1 分钟）
const CONFIRM_POLL_MS = 5000,
  CONFIRM_POLL_MAX = 12;
const methodText = (p) => ((p.method || p.paymentMethod) === 'balance' ? '余额' : '微信');
const purposeText = (p) => (p.purpose === 'change' || p.kind === 'change' ? '改单补款' : '订单付款');
// 评审4 P3-4：新版云函数返回 data URL（image），旧版返回云文件号（fileID），两种都能显示
const qrSrc = (r) => (r && (r.image || r.fileID)) || '';
const records = (o) => ({
  refunds: (o.refunds || []).map((r) => ({ ...r, label: refundLabel(r.status), timeText: time(r.createdAt) })),
  paymentRecords: (o.paymentRecords || o.payments || []).map((p) => ({
    ...p,
    timeText: time(p.paidAt || p.createdAt),
    methodText: methodText(p),
    purposeText: purposeText(p),
  })),
});
Page({
  data: {
    // expired/changeExpired：付款/补款已超时等关单；confirming：支付确认中；waitGaveUp/confirmTimeout：低频查单用尽后的说明
    expired: false,
    changeExpired: false,
    confirming: false,
    waitGaveUp: '',
    confirmTimeout: false,
    o: null,
    loadError: '',
    left: '',
    changeLeft: '',
    shop: {},
    wallet: null,
    method: 'wechat',
    contactOpen: false,
    qr: '',
    walletError: '',
    busy: false,
    refunds: [],
    paymentRecords: [],
    canSupplement: false,
    insufficient: false,
  },
  async onLoad(q) {
    this.id = q.id;
    // 从结算页/付款后跳来且支付还在确认中：先显示“支付确认中”并轮询（P2-1）
    if (q.paying) this.confirmingPay = true;
    if (q.scene) {
      const scene = parseScene(q.scene);
      await getApp().ensureLogin();
      if (scene.v && getApp().globalData.isAdmin) {
        wx.redirectTo({ url: '/admin/verification/verification?code=' + encodeURIComponent(scene.v) });
        return;
      }
    }
    // 没有订单号（只扫到核销码等）：不停在骨架屏，给出说明和回首页（评审2-UI #8）
    if (!this.id)
      this.setData({ loadError: q.scene ? '这是到店核销码，请把它出示给店员扫码' : '没有找到这个订单', noOrder: true });
  },
  goHome() {
    wx.switchTab({ url: '/pages/index/index' });
  },
  onShow() {
    this.hidden = false;
    this.waitKey = '';
    if (this.id) this.load();
  },
  onHide() {
    this.hidden = true;
    this.loadSeq = (this.loadSeq || 0) + 1;
    this.stopTimer();
  },
  onUnload() {
    this.onHide();
  },
  stopTimer() {
    clearInterval(this.timer);
    this.timer = null;
  },
  onPullDownRefresh() {
    this.waitKey = '';
    this.load().then(() => wx.stopPullDownRefresh());
  },
  async load() {
    if (!this.id) return;
    // 序号 + hidden：请求返回时页面已离开或已有更新的加载，就不再 setData / 建定时器（F3）
    const seq = (this.loadSeq = (this.loadSeq || 0) + 1);
    if (!this.data.o) this.setData({ loadError: '' });
    try {
      await getApp().ensureLogin();
      const raw = await api.call('order', { id: this.id }, { silent: true });
      if (seq !== this.loadSeq || this.hidden) return;
      const o = decorateOrder(raw);
      const now = Date.now(),
        { canSupplement, due, expired, changeExpired, waitKind } = this.payState(o, now);
      this.setData({
        o,
        loadError: '',
        expired,
        changeExpired,
        confirming: waitKind === 'confirm',
        shop: getApp().globalData.settings || {},
        canSupplement,
        qr: this.data.qr || '',
        ...records(o),
      });
      // 钱包只在需要付款/补款时读取（C27）；已超时或确认中不能付款，不读
      if (due && !waitKind) await this.loadWallet(seq);
      if (seq !== this.loadSeq || this.hidden) return;
      // 只保留一个定时器：待付款/待补款每秒倒计时；已超时/确认中在 tick 里按 waitTick 的节奏低频查单；其余进行中状态每 15 秒 poll
      this.stopTimer();
      this.lastPoll = now;
      this.startWait(waitKind, o, now);
      this.tick();
      if (due && (!waitKind || this.waitCount < this.waitMax())) this.timer = setInterval(() => this.tick(), 1000);
      else if (['paid', 'shipped'].includes(o.status) || o.locked) this.timer = setInterval(() => this.poll(), 15000);
    } catch (e) {
      if (seq !== this.loadSeq) return;
      if (this.data.o) wx.showToast({ title: e.message || '网络不太好', icon: 'none' });
      else this.setData({ loadError: e.message || '网络不太好' });
    }
  },
  /** 付款相关状态：能否补款、是否已超时、当前要低频查单的种类（confirm 支付确认中 / expired 已超时） */
  payState(o, now) {
    const pending = o.pendingChange;
    const canSupplement =
      !!pending && pending.difference > 0 && ['awaiting_payment', 'pending_payment', 'unpaid'].includes(pending.status);
    const due = o.status === 'unpaid' || canSupplement;
    const expired = o.status === 'unpaid' && o.expireAt > 0 && o.expireAt <= now;
    const changeExpired = canSupplement && pending.expireAt > 0 && pending.expireAt <= now;
    // 状态已离开待付款/待补款：确认结束
    if (!due) {
      this.confirmingPay = false;
      if (this.data.confirmTimeout) this.setData({ confirmTimeout: false });
    }
    const waitKind = due && this.confirmingPay ? 'confirm' : expired || changeExpired ? 'expired' : '';
    return { canSupplement, due, expired, changeExpired, waitKind };
  },
  /** 余额读取失败显示“没拿到 · 重试”，不显示 ¥0（第三轮 UI P2）；刷新失败保留已有余额 */
  async loadWallet(seq = this.loadSeq) {
    try {
      const wallet = await api.call('wallet', {}, { silent: true });
      if (seq === this.loadSeq && !this.hidden) {
        this.setData({ wallet, walletError: '' });
        this.updateBalance();
      }
    } catch (e) {
      if (seq === this.loadSeq && !this.data.wallet) this.setData({ walletError: (e && e.message) || '网络不太好' });
    }
  },
  retryWallet() {
    this.setData({ walletError: '' });
    return this.loadWallet();
  },
  /** 进入（或继续）已超时/确认中的低频查单；同一等待（种类 + 截止时间）跨 load 保留已查次数，换了状态才重新计数 */
  startWait(kind, o, now) {
    this.waitKind = kind;
    if (!kind) {
      this.waitKey = '';
      if (this.data.waitGaveUp) this.setData({ waitGaveUp: '' });
      return;
    }
    const key = kind + ':' + o.status + ':' + o.expireAt + ':' + ((o.pendingChange || {}).expireAt || '');
    if (key === this.waitKey) return;
    this.waitKey = key;
    this.waitCount = 0;
    this.nextPollAt = now + this.waitInterval();
    if (this.data.waitGaveUp) this.setData({ waitGaveUp: '' });
  },
  waitMax() {
    return this.waitKind === 'confirm' ? CONFIRM_POLL_MAX : EXPIRED_POLL_MAX;
  },
  waitInterval() {
    return this.waitKind === 'confirm'
      ? CONFIRM_POLL_MS
      : EXPIRED_POLL[Math.min(this.waitCount || 0, EXPIRED_POLL.length - 1)];
  },
  waitTick(now) {
    if (now < (this.nextPollAt || 0) || this.polling) return;
    if (this.waitCount >= this.waitMax()) {
      this.stopTimer();
      // 确认超时：恢复可付款并提醒勿重复支付；再读一次订单（读钱包，已超时则转入关单等待），不会再进确认轮询
      if (this.waitKind === 'confirm') {
        this.confirmingPay = false;
        this.waitKey = '';
        this.setData({ confirming: false, confirmTimeout: true });
        this.load();
      } else this.setData({ waitGaveUp: '订单还在关闭中，可稍后下拉刷新。' });
      return;
    }
    this.waitCount++;
    this.nextPollAt = now + this.waitInterval();
    this.poll();
  },
  /** 更新倒计时文字；归零时标记已超时、停表并刷新一次，返回 true */
  countDown(left, textKey, expiredKey) {
    const text = countdown(left);
    if (text !== this.data[textKey]) this.setData({ [textKey]: text });
    if (left > 0) return false;
    this.setData({ [expiredKey]: true });
    this.stopTimer();
    this.load();
    return true;
  },
  tick() {
    const o = this.data.o;
    if (!o) return;
    const pending = o.pendingChange,
      now = Date.now();
    // 倒计时归零：标记已超时并只刷新这一次（P1-1），之后由 waitTick 低频查单，不再 load→tick→load 循环
    if (o.status === 'unpaid' && !this.data.expired && this.countDown(o.expireAt - now, 'left', 'expired')) return;
    if (
      pending &&
      this.data.canSupplement &&
      !this.data.changeExpired &&
      this.countDown(pending.expireAt - now, 'changeLeft', 'changeExpired')
    )
      return;
    if (this.waitKind) return this.waitTick(now);
    if (now - (this.lastPoll || 0) > 15000 && o.status !== 'unpaid') {
      this.lastPoll = now;
      this.poll();
    }
  },
  async poll() {
    if (this.hidden || this.polling) return;
    this.polling = true;
    try {
      const next = await api.call('order', { id: this.id }, { silent: true });
      const current = this.data.o;
      if (this.hidden || !current) return;
      const shipChanged = shipmentState(next) !== shipmentState(current);
      if (
        next.status !== current.status ||
        next.preparationStatus !== current.preparationStatus ||
        !!next.readyAt !== !!current.readyAt ||
        (next.verifiedAt || next.verificationAt || 0) !== (current.verifiedAt || current.verificationAt || 0) ||
        shipChanged ||
        next.expressNo !== current.expressNo ||
        JSON.stringify(next.pendingChange) !== JSON.stringify(current.pendingChange) ||
        next.pendingRefundId !== current.pendingRefundId ||
        next.refundAmount !== current.refundAmount
      ) {
        if (next.readyAt && !current.readyAt) wx.vibrateLong();
        await this.load();
      }
    } catch (e) {
    } finally {
      this.polling = false;
    }
  },
  /** 应付金额：待付款为订单金额，待补款为差价 */
  dueAmount() {
    const o = this.data.o || {};
    return this.data.canSupplement ? (o.pendingChange || {}).difference || 0 : o.total || 0;
  },
  /** 余额是否够付（评审2-UI #26，同结算页 insufficient）；不够时自动退回微信支付 */
  updateBalance() {
    const w = this.data.wallet,
      insufficient = !!w && w.availableBalance < this.dueAmount();
    this.setData(
      insufficient && this.data.method === 'balance' ? { insufficient, method: 'wechat' } : { insufficient },
    );
  },
  chooseMethod(e) {
    this.setData({ method: e.currentTarget.dataset.method });
  },
  /** 余额不足时点余额支付：去充值 */
  balanceTap(e) {
    if (this.data.insufficient) return this.goRecharge();
    if (!this.data.wallet) {
      wx.showToast({ title: '余额还没拿到，请先点“点这里重试”或改选微信', icon: 'none' });
      return;
    }
    this.chooseMethod(e);
  },
  balanceOk() {
    if (this.data.method === 'balance' && !this.data.wallet) {
      wx.showToast({ title: '余额还没拿到，请先点“点这里重试”或改选微信', icon: 'none' });
      return false;
    }
    if (this.data.method === 'balance' && this.data.insufficient) {
      wx.showToast({ title: '余额不足，请选微信或先充值', icon: 'none' });
      return false;
    }
    return true;
  },
  /** 已超时或支付确认中时不能再付（防重复支付，P1-1 / P2-1） */
  payBlocked() {
    const d = this.data,
      title = d.confirming ? '支付确认中，请稍候' : d.expired || d.changeExpired ? '已超时，等待关单' : '';
    if (title) wx.showToast({ title, icon: 'none' });
    return !!title;
  },
  /** 微信已付但没确认到：进入“支付确认中”，重新计数轮询 */
  hooks() {
    return {
      onConfirming: () => {
        this.confirmingPay = true;
        this.waitKey = '';
        this.setData({ confirmTimeout: false });
      },
    };
  },
  async pay() {
    if (this.data.busy || this.payBlocked() || !this.balanceOk()) return;
    this.setData({ busy: true });
    try {
      await pay.payOrder(this.id, this.data.method, this.hooks());
      await this.load();
    } finally {
      this.setData({ busy: false });
    }
  },
  async paySupplement() {
    if (this.data.busy || !this.data.canSupplement || this.payBlocked() || !this.balanceOk()) return;
    this.setData({ busy: true });
    try {
      const c = this.data.o.pendingChange;
      await pay.payChange(c._id || c.id, this.data.method, this.hooks());
      await this.load();
    } finally {
      this.setData({ busy: false });
    }
  },
  // 评审4-UI P3-1：支付确认中/已超时等关单时不能取消（后端会拒绝，前端不给自相矛盾的操作）
  cancel() {
    if (this.data.busy || this.payBlocked()) return;
    wx.showModal({
      title: '取消这个订单？',
      confirmText: '取消订单',
      cancelText: '再想想',
      success: (r) => r.confirm && !this.data.confirming && !this.data.expired && this.guarded('cancelOrder'),
    });
  },
  receive() {
    if (this.data.busy) return;
    wx.showModal({ title: '确认已经收到商品？', success: (r) => r.confirm && this.guarded('confirmReceive') });
  },
  async guarded(action) {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      await api.call(action, { id: this.id }, { loading: true });
      await this.load();
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  copy(e) {
    wx.setClipboardData({ data: e.currentTarget.dataset.v, fail: (err) => privacy.explainFail(err, '复制') });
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
    navigate('/pages/member/member');
  },
  // 评审4 P3-4：核销码图片不再放公开云存储，云函数核对身份后返回 data URL（兼容旧版云函数返回的 fileID）；
  // 图片较大不写本地缓存，只在本页内存保留，服务端已缓存不会重复生成。
  /** 二维码裂图（评审3-UI P3-28）：重新取一次；再失败就收起，顾客可再点“显示凭证” */
  async onQrError() {
    this.setData({ qr: '' });
    if (this.qrRetried) return;
    this.qrRetried = true;
    try {
      this.setData({ qr: qrSrc(await api.call('verificationQrcode', { id: this.id }, { silent: true })) });
    } catch (e) {
      console.warn('qr retry', e);
    }
  },
  async showQr() {
    if (this.data.busy || this.qrLoading) return;
    if (this.data.qr) return;
    this.qrLoading = true;
    try {
      this.setData({ qr: qrSrc(await api.call('verificationQrcode', { id: this.id }, { loading: '加载凭证' })) });
    } catch (e) {
    } finally {
      this.qrLoading = false;
    }
  },
});
