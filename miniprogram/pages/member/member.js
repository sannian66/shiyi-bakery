const api = require('../../utils/api');
const pay = require('../../utils/pay');
const { time, ledgerLabel, signedYuan } = require('../../utils/util');
const requestId = () => 'topup-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
// 评审4-UI P2-1：微信已付款、服务端还没确认到的充值单进入“确认中”：本地记下（离开页面再回来也保留 30 分钟），
// 按退避间隔查单，最多 CONFIRM_POLL.length 次（约 3 分钟），页面隐藏就停；用完后改为“刷新到账”手动查，不再给“继续付款”。
const CONFIRM_POLL = [5000, 5000, 5000, 5000, 10000, 10000, 15000, 15000, 20000, 20000, 30000, 30000];
const CONFIRM_KEY = 'topup-confirming',
  CONFIRM_TTL = 30 * 60 * 1000;
const DONE = ['paid', 'refunded', 'cancelled', 'closed'];
function readConfirming() {
  const raw = wx.getStorageSync(CONFIRM_KEY) || {},
    now = Date.now(),
    out = {};
  Object.keys(raw).forEach((id) => {
    if (raw[id] && now - raw[id] < CONFIRM_TTL) out[id] = raw[id];
  });
  return out;
}
const writeConfirming = (map) => wx.setStorageSync(CONFIRM_KEY, map);
function topupRow(t, wallet, confirming, gaveUp, now) {
  const sameMode = !!t.mock === !!wallet.mock,
    open = t.status === 'unpaid' || t.status === 'pending';
  const expired = t.status === 'unpaid' && t.expireAt && t.expireAt <= now;
  const confirm = sameMode && open && confirming[t._id] ? (gaveUp ? 'timeout' : 'polling') : '';
  return {
    ...t,
    timeText: time(t.createdAt, true),
    confirm,
    pending: !confirm && sameMode && open && !expired,
    closed: t.status === 'cancelled' || t.status === 'closed' || (!confirm && !!expired),
  };
}
function ledgerRows(wallet) {
  return (wallet.ledger || [])
    .filter((r) => !!r.mock === !!wallet.mock && (r.walletDelta || r.balanceDelta || 0) !== 0)
    .map((r) => ({
      ...r,
      label: ledgerLabel(r.type),
      timeText: time(r.createdAt, true),
      deltaText: signedYuan(r.walletDelta || r.balanceDelta || 0),
    }));
}
Page({
  data: {
    wallet: null,
    settings: {},
    amount: 0,
    busy: false,
    contactOpen: false,
    ledger: [],
    topups: [],
    error: '',
    confirming: false,
    confirmTimeout: false,
  },
  onShow() {
    this.hidden = false;
    this.load().then(() => this.startConfirmPoll());
  },
  onHide() {
    this.hidden = true;
    this.loadSeq = (this.loadSeq || 0) + 1;
    this.stopTimers();
  },
  onUnload() {
    this.onHide();
  },
  onPullDownRefresh() {
    this.load().then(() => {
      wx.stopPullDownRefresh();
      this.startConfirmPoll();
    });
  },
  stopTimers() {
    clearTimeout(this.confirmTimer);
    clearTimeout(this.expireTimer);
    this.confirmTimer = this.expireTimer = null;
  },
  async load() {
    const seq = (this.loadSeq = (this.loadSeq || 0) + 1);
    try {
      await getApp().ensureLogin();
      const wallet = await api.call('wallet', {}, { silent: true });
      if (seq !== this.loadSeq) return;
      this.render(wallet);
    } catch (e) {
      if (seq === this.loadSeq) this.setData({ error: (e && e.message) || '网络不太好' });
    }
  },
  /** 按服务端状态清理已结束的“确认中”记录，再生成充值记录行 */
  render(wallet) {
    const now = Date.now(),
      confirming = readConfirming(),
      tiers = wallet.topupTiers || [];
    (wallet.topups || []).forEach((t) => {
      if (confirming[t._id] && DONE.includes(t.status)) delete confirming[t._id];
    });
    writeConfirming(confirming);
    const topups = (wallet.topups || []).map((t) => topupRow(t, wallet, confirming, this.gaveUp, now));
    const active = topups.some((t) => t.confirm);
    if (!active) this.gaveUp = false;
    this.setData({
      wallet,
      settings: getApp().globalData.settings || {},
      error: '',
      amount: tiers.includes(this.data.amount) ? this.data.amount : tiers[0] || 0,
      ledger: ledgerRows(wallet),
      topups,
      confirming: active && !this.gaveUp,
      confirmTimeout: active && !!this.gaveUp,
    });
    this.scheduleExpire(topups, now);
  },
  /** 评审4-UI P3-2：本地按最近一张待付充值单的 expireAt 倒计时，到期就重新读取，不再一直显示“继续付款” */
  scheduleExpire(topups, now) {
    clearTimeout(this.expireTimer);
    this.expireTimer = null;
    if (this.hidden) return;
    const next = topups.filter((t) => t.pending && t.expireAt).reduce((m, t) => Math.min(m, t.expireAt), Infinity);
    if (next !== Infinity)
      this.expireTimer = setTimeout(
        () => {
          this.expireTimer = null;
          if (!this.hidden) this.load();
        },
        Math.max(next - now, 0) + 1000,
      );
  },
  /** 微信已付、服务端未确认：记下这张充值单并重新开始查单计数 */
  markConfirming(id) {
    const map = readConfirming();
    map[id] = Date.now();
    writeConfirming(map);
    this.gaveUp = false;
    this.confirmCount = 0;
  },
  startConfirmPoll() {
    clearTimeout(this.confirmTimer);
    this.confirmTimer = null;
    if (this.hidden || this.gaveUp || !this.data.topups.some((t) => t.confirm === 'polling')) return;
    const n = this.confirmCount || 0;
    if (n >= CONFIRM_POLL.length) return this.giveUp();
    this.confirmTimer = setTimeout(() => this.confirmTick(), CONFIRM_POLL[n]);
  },
  async confirmTick() {
    this.confirmTimer = null;
    if (this.hidden) return;
    this.confirmCount = (this.confirmCount || 0) + 1;
    const paid = await this.checkConfirming(true);
    if (this.hidden) return;
    if (paid) wx.showToast({ title: '充值已到账', icon: 'success' });
    this.startConfirmPoll();
  },
  /** 逐张查“确认中”的充值单；有到账或已结束就重新读取，返回是否有到账 */
  async checkConfirming(silent) {
    const ids = this.data.topups.filter((t) => t.confirm).map((t) => t._id);
    let paid = false,
      changed = false;
    for (const id of ids) {
      try {
        const r = await api.call('confirmTopup', { id }, { silent });
        if (r.status === 'paid') paid = true;
        if (DONE.includes(r.status)) changed = true;
      } catch (e) {
        if (!silent) return false;
      }
    }
    if (changed) await this.load();
    return paid;
  },
  giveUp() {
    this.gaveUp = true;
    this.setData({
      confirming: false,
      confirmTimeout: true,
      topups: this.data.topups.map((t) => (t.confirm ? { ...t, confirm: 'timeout' } : t)),
    });
  },
  /** 查单用尽后顾客手动“刷新到账” */
  async checkTopup() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const paid = await this.checkConfirming(false);
      wx.showToast({
        title: paid ? '充值已到账' : '还没确认到账，如已扣款请勿重复支付',
        icon: paid ? 'success' : 'none',
        duration: 2500,
      });
    } finally {
      this.setData({ busy: false });
    }
  },
  hooks(id) {
    return { onConfirming: () => this.markConfirming(id) };
  },
  selectAmount(e) {
    this.token = null;
    this.setData({ amount: Number(e.currentTarget.dataset.amount) });
  },
  async recharge() {
    if (this.data.busy || !this.data.wallet || !this.data.wallet.rechargeOpen || !this.data.amount) return;
    this.setData({ busy: true });
    this.token = this.token || requestId();
    try {
      const topup = await api.call(
          'createTopup',
          { amount: this.data.amount, requestId: this.token },
          { loading: '创建充值单' },
        ),
        id = topup._id || topup.id;
      await pay.payTopup(id, this.hooks(id));
      this.token = null;
      await this.load();
      this.startConfirmPoll();
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  async continueTopup(e) {
    if (this.data.busy) return;
    const id = e.currentTarget.dataset.id,
      row = this.data.topups.find((t) => t._id === id);
    // 点之前再看一次：已在确认中，或本地时间已过期（P3-2），不再拉起付款
    if (!row || !row.pending) return;
    if (row.expireAt && row.expireAt <= Date.now()) {
      wx.showToast({ title: '这张充值单已过期，请重新充值', icon: 'none' });
      return this.load();
    }
    this.setData({ busy: true });
    try {
      await pay.payTopup(id, this.hooks(id));
      await this.load();
      this.startConfirmPoll();
    } finally {
      this.setData({ busy: false });
    }
  },
  contact() {
    this.setData({ contactOpen: true });
  },
  closeContact() {
    this.setData({ contactOpen: false });
  },
});
