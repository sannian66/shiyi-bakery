const api = require('../../utils/api');
const pay = require('../../utils/pay');
const { decorateOrder, countdown, time, refundLabel, parseScene, shipmentState, navigate } = require('../../utils/util');
const privacy = require('../../utils/privacy');
Page({
  data: { o: null, loadError: '', left: '', changeLeft: '', shop: {}, wallet: null, method: 'wechat', contactOpen: false, qr: '', walletError: '', busy: false, refunds: [], paymentRecords: [], canSupplement: false, insufficient: false },
  async onLoad(q) {
    this.id = q.id;
    if (q.scene) {
      const scene = parseScene(q.scene); await getApp().ensureLogin();
      if (scene.v && getApp().globalData.isAdmin) { wx.redirectTo({ url: '/admin/verification/verification?code=' + encodeURIComponent(scene.v) }); return; }
    }
    // 没有订单号（只扫到核销码等）：不停在骨架屏，给出说明和回首页（评审2-UI #8）
    if (!this.id) this.setData({ loadError: q.scene ? '这是到店核销码，请把它出示给店员扫码' : '没有找到这个订单', noOrder: true });
  },
  goHome() { wx.switchTab({ url: '/pages/index/index' }); },
  onShow() { this.hidden = false; if (this.id) this.load(); },
  onHide() { this.hidden = true; this.loadSeq = (this.loadSeq || 0) + 1; this.stopTimer(); },
  onUnload() { this.onHide(); },
  stopTimer() { clearInterval(this.timer); this.timer = null; },
  onPullDownRefresh() { this.load().then(() => wx.stopPullDownRefresh()); },
  async load() {
    if (!this.id) return;
    // 序号 + hidden：请求返回时页面已离开或已有更新的加载，就不再 setData / 建定时器（F3）
    const seq = this.loadSeq = (this.loadSeq || 0) + 1;
    if (!this.data.o) this.setData({ loadError: '' });
    try {
      await getApp().ensureLogin();
      const raw = await api.call('order', { id: this.id }, { silent: true });
      if (seq !== this.loadSeq || this.hidden) return;
      const o = decorateOrder(raw);
      const pending = o.pendingChange;
      const canSupplement = !!pending && pending.difference > 0 && ['awaiting_payment', 'pending_payment', 'unpaid'].includes(pending.status);
      this.setData({ o, loadError: '', shop: getApp().globalData.settings || {}, canSupplement, qr: this.cachedQr(o), refunds: (o.refunds || []).map((r) => ({ ...r, label: refundLabel(r.status), timeText: time(r.createdAt) })), paymentRecords: (o.paymentRecords || o.payments || []).map((p) => ({ ...p, timeText: time(p.paidAt || p.createdAt), methodText: (p.method || p.paymentMethod) === 'balance' ? '余额' : '微信', purposeText: p.purpose === 'change' || p.kind === 'change' ? '改单补款' : '订单付款' })) });
      // 钱包只在需要付款/补款时读取（C27）
      if (o.status === 'unpaid' || canSupplement) await this.loadWallet(seq);
      if (seq !== this.loadSeq || this.hidden) return;
      // 只保留一个定时器：待付款/待补款每秒倒计时（tick 内每 15 秒顺带 poll）；其余进行中状态每 15 秒 poll
      this.stopTimer(); this.lastPoll = Date.now(); this.tick();
      if (o.status === 'unpaid' || canSupplement) this.timer = setInterval(() => this.tick(), 1000);
      else if (['paid', 'shipped'].includes(o.status) || o.locked) this.timer = setInterval(() => this.poll(), 15000);
    } catch (e) {
      if (seq !== this.loadSeq) return;
      if (this.data.o) wx.showToast({ title: e.message || '网络不太好', icon: 'none' });
      else this.setData({ loadError: e.message || '网络不太好' });
    }
  },
  /** 余额读取失败显示“没拿到 · 重试”，不显示 ¥0（第三轮 UI P2）；刷新失败保留已有余额 */
  async loadWallet(seq = this.loadSeq) {
    try { const wallet = await api.call('wallet', {}, { silent: true }); if (seq === this.loadSeq && !this.hidden) { this.setData({ wallet, walletError: '' }); this.updateBalance(); } }
    catch (e) { if (seq === this.loadSeq && !this.data.wallet) this.setData({ walletError: (e && e.message) || '网络不太好' }); }
  },
  retryWallet() { this.setData({ walletError: '' }); return this.loadWallet(); },
  tick() {
    const o = this.data.o; if (!o) return;
    const pending = o.pendingChange;
    if (o.status === 'unpaid') { const left = o.expireAt - Date.now(), text = countdown(left); if (text !== this.data.left) this.setData({ left: text }); if (left <= 0) { this.stopTimer(); this.load(); return; } }
    if (pending && this.data.canSupplement) { const left = pending.expireAt - Date.now(), text = countdown(left); if (text !== this.data.changeLeft) this.setData({ changeLeft: text }); if (left <= 0) { this.stopTimer(); this.load(); return; } }
    if ((Date.now() - (this.lastPoll || 0)) > 15000 && o.status !== 'unpaid') { this.lastPoll = Date.now(); this.poll(); }
  },
  async poll() {
    if (this.hidden || this.polling) return;
    this.polling = true;
    try {
      const next = await api.call('order', { id: this.id }, { silent: true });
      const current = this.data.o;
      if (this.hidden || !current) return;
      const shipChanged = shipmentState(next) !== shipmentState(current);
      if (next.status !== current.status || next.preparationStatus !== current.preparationStatus || !!next.readyAt !== !!current.readyAt || (next.verifiedAt || next.verificationAt || 0) !== (current.verifiedAt || current.verificationAt || 0) || shipChanged || next.expressNo !== current.expressNo || JSON.stringify(next.pendingChange) !== JSON.stringify(current.pendingChange) || next.pendingRefundId !== current.pendingRefundId || next.refundAmount !== current.refundAmount) {
        if (next.readyAt && !current.readyAt) wx.vibrateLong();
        await this.load();
      }
    } catch (e) {} finally { this.polling = false; }
  },
  /** 应付金额：待付款为订单金额，待补款为差价 */
  dueAmount() { const o = this.data.o || {}; return this.data.canSupplement ? (o.pendingChange || {}).difference || 0 : o.total || 0; },
  /** 余额是否够付（评审2-UI #26，同结算页 insufficient）；不够时自动退回微信支付 */
  updateBalance() {
    const w = this.data.wallet, insufficient = !!w && w.availableBalance < this.dueAmount();
    this.setData(insufficient && this.data.method === 'balance' ? { insufficient, method: 'wechat' } : { insufficient });
  },
  chooseMethod(e) { this.setData({ method: e.currentTarget.dataset.method }); },
  /** 余额不足时点余额支付：去充值 */
  balanceTap(e) { if (this.data.insufficient) return this.goRecharge(); if (!this.data.wallet) { wx.showToast({ title: '余额还没拿到，请点“重试”或选微信', icon: 'none' }); return; } this.chooseMethod(e); },
  balanceOk() {
    if (this.data.method === 'balance' && !this.data.wallet) { wx.showToast({ title: '余额还没拿到，请点“重试”或选微信', icon: 'none' }); return false; }
    if (this.data.method === 'balance' && this.data.insufficient) { wx.showToast({ title: '余额不足，请选微信或先充值', icon: 'none' }); return false; }
    return true;
  },
  async pay() { if (this.data.busy || !this.balanceOk()) return; this.setData({ busy: true }); try { await pay.payOrder(this.id, this.data.method); await this.load(); } finally { this.setData({ busy: false }); } },
  async paySupplement() { if (this.data.busy || !this.data.canSupplement || !this.balanceOk()) return; this.setData({ busy: true }); try { const c = this.data.o.pendingChange; await pay.payChange(c._id || c.id, this.data.method); await this.load(); } finally { this.setData({ busy: false }); } },
  cancel() { if (this.data.busy) return; wx.showModal({ title: '取消这个订单？', confirmText: '取消订单', cancelText: '再想想', success: (r) => r.confirm && this.guarded('cancelOrder') }); },
  receive() { if (this.data.busy) return; wx.showModal({ title: '确认已经收到商品？', success: (r) => r.confirm && this.guarded('confirmReceive') }); },
  async guarded(action) { if (this.data.busy) return; this.setData({ busy: true }); try { await api.call(action, { id: this.id }, { loading: true }); await this.load(); } catch (e) {} finally { this.setData({ busy: false }); } },
  copy(e) { wx.setClipboardData({ data: e.currentTarget.dataset.v, fail: (err) => privacy.explainFail(err, '复制') }); },
  again() { const o = this.data.o; if (o.source === 'group') wx.redirectTo({ url: '/pages/group/group?id=' + o.groupId }); else { getApp().globalData.menuMode = o.fulfillment === 'dinein' ? 'dinein' : 'takeout'; wx.switchTab({ url: '/pages/menu/menu' }); } },
  openMap() { const s = this.data.shop; if (s.latitude && s.longitude) wx.openLocation({ latitude: s.latitude, longitude: s.longitude, name: s.shopName, address: s.address }); },
  contact() { this.setData({ contactOpen: true }); }, closeContact() { this.setData({ contactOpen: false }); },
  goRecharge() { navigate('/pages/member/member'); },
  // 核销二维码按「订单 + 核销码」缓存在本地，同一凭证不再每次重新生成上传（C32 前端部分）
  qrKey(o) { return 'verify-qr:' + this.id + ':' + ((o && o.verificationCode) || ''); },
  cachedQr(o) { return (o && o.verificationCode && wx.getStorageSync(this.qrKey(o))) || this.data.qr || ''; },
  async showQr() {
    if (this.data.busy || this.qrLoading) return;
    const cached = this.cachedQr(this.data.o); if (cached) return this.setData({ qr: cached });
    this.qrLoading = true;
    try { const qr = await api.call('verificationQrcode', { id: this.id }, { loading: '加载凭证' }); const fileID = qr.fileID || ''; if (fileID) wx.setStorageSync(this.qrKey(this.data.o), fileID); this.setData({ qr: fileID }); } catch (e) {} finally { this.qrLoading = false; }
  },
});
