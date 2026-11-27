const api = require('../../utils/api');
const { money, time, ledgerLabel, refundLabel } = require('../../utils/util');
const requestId = () => 'finance-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const ask = (options) =>
  new Promise((resolve) => wx.showModal({ ...options, success: resolve, fail: () => resolve({ confirm: false }) }));
Page({
  data: {
    rows: [],
    users: [{ _id: '', label: '全部顾客' }],
    userIndex: 0,
    topups: [],
    fromDate: '',
    toDate: '',
    summary: { cash: 0, wallet: 0, sales: 0 },
    busy: false,
    reconcile: null,
    includeMock: false,
    shown: 100,
    error: '',
  },
  onLoad(q) {
    this.target = q.openid || '';
  },
  onShow() {
    this.load();
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    this.setData({ shown: this.data.shown + 100 });
    this.renderRows();
  },
  async load() {
    try {
      const login = await getApp().login();
      if (!login || !login.isOwner) {
        wx.showToast({ title: '资金功能仅店主可用', icon: 'none' });
        wx.navigateBack();
        return;
      }
      const openid = this.target || (this.data.users[this.data.userIndex] || {})._id;
      const r = await api.call(
        'financeLedger',
        {
          openid: openid || '',
          from: this.data.fromDate ? new Date(this.data.fromDate + 'T00:00:00').getTime() : 0,
          to: this.data.toDate ? new Date(this.data.toDate + 'T23:59:59').getTime() : 0,
        },
        { loading: '读取流水' },
      );
      const users = [{ _id: '', label: '全部顾客' }].concat(
        (r.users || []).map((u, i) => ({
          ...u,
          label: `${u.nickname || '顾客 ' + (i + 1)} · 余额¥${money(u.balance)}`,
        })),
      );
      const map = new Map(users.map((u) => [u._id, u.label]));
      this.rawRows = r.ledger || [];
      this.rawTopups = (r.topups || []).map((t) => ({
        ...t,
        name: map.get(t.openid) || '顾客',
        timeText: time(t.createdAt, true),
        remaining: Math.max(
          0,
          t.amount - (t.consumedAmount || 0) - (t.refundedAmount || 0) - (t.pendingRefundAmount || 0),
        ),
      }));
      this.setData({
        users,
        userIndex: Math.max(
          0,
          users.findIndex((u) => u._id === openid),
        ),
        error: '',
        shown: 100,
      });
      this.renderRows();
    } catch (e) {
      this.setData({ error: e.message });
    }
  },
  renderRows() {
    const rows = (this.rawRows || []).filter((r) => this.data.includeMock || !r.mock);
    this.setData({ topups: (this.rawTopups || []).filter((t) => this.data.includeMock || !t.mock) });
    this.setData({
      rows: rows
        .slice(0, this.data.shown)
        .map((r) => ({
          ...r,
          label: ledgerLabel(r.type),
          timeText: time(r.createdAt, true),
          channelText: r.paymentMethod === 'balance' ? '余额' : r.paymentMethod === 'wechat' ? '微信' : '',
          walletText: (r.walletDelta > 0 ? '+' : '') + money(r.walletDelta || r.balanceDelta || 0),
        })),
      summary: rows.reduce(
        (s, r) => ({
          cash: s.cash + (r.cashDelta || 0),
          wallet: s.wallet + (r.walletDelta || r.balanceDelta || 0),
          sales: s.sales + (r.salesDelta || 0),
        }),
        { cash: 0, wallet: 0, sales: 0 },
      ),
    });
  },
  onUser(e) {
    this.target = '';
    this.setData({ userIndex: Number(e.detail.value) });
    this.load();
  },
  onDate(e) {
    this.setData({ [e.currentTarget.dataset.k]: e.detail.value });
    this.load();
  },
  clearDates() {
    this.setData({ fromDate: '', toDate: '' });
    this.load();
  },
  toggleMock(e) {
    this.setData({ includeMock: e.detail.value });
    this.renderRows();
  },
  copy(e) {
    if (e.currentTarget.dataset.v) wx.setClipboardData({ data: e.currentTarget.dataset.v });
  },
  async refundTopup(e) {
    if (this.data.busy) return;
    const t = this.data.topups.find((t) => t._id === e.currentTarget.dataset.id);
    if (!t) return;
    const r = await ask({
      title: '退未消费充值本金（元）',
      editable: true,
      content: money(t.remaining),
      placeholderText: `最多 ${money(t.remaining)}`,
    });
    if (!r.confirm) return;
    const amount = Math.round(Number(r.content) * 100);
    if (!Number.isFinite(amount) || amount <= 0 || amount > t.remaining)
      return wx.showToast({ title: '退款金额不对', icon: 'none' });
    const yes = await ask({
      title: `确认退本金 ¥${money(amount)}？`,
      content: '审核后原路退回该笔微信充值，并扣减对应余额。',
    });
    if (!yes.confirm) return;
    this.refundTokens = this.refundTokens || {};
    const tokenKey = t._id + ':' + amount;
    const refundRequest = this.refundTokens[tokenKey] || (this.refundTokens[tokenKey] = requestId());
    this.setData({ busy: true });
    try {
      const refund = await api.call(
        'refundTopup',
        { id: t._id, amount, requestId: refundRequest, reason: '店主审核退未消费充值本金' },
        { loading: '退款中' },
      );
      wx.showToast({ title: refundLabel(refund.status), icon: 'none' });
      delete this.refundTokens[tokenKey];
      await this.load();
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  async adjust() {
    const user = this.data.users[this.data.userIndex];
    if (!user || !user._id) return wx.showToast({ title: '请先选择一位顾客', icon: 'none' });
    const r = await ask({ title: '调整余额（元）', editable: true, placeholderText: '增加填正数，减少填负数' });
    if (!r.confirm) return;
    const delta = Math.round(Number(r.content) * 100);
    if (!Number.isFinite(delta) || !delta) return wx.showToast({ title: '金额不对', icon: 'none' });
    const why = await ask({ title: '调整原因', editable: true, placeholderText: '说明这笔修正的原因' });
    if (!why.confirm || !why.content.trim()) return;
    this.adjustTokens = this.adjustTokens || {};
    const adjustmentKey = user._id + ':' + delta + ':' + why.content;
    const adjustmentRequest = this.adjustTokens[adjustmentKey] || (this.adjustTokens[adjustmentKey] = requestId());
    try {
      await api.call(
        'adjustBalance',
        { openid: user._id, delta, reason: why.content, requestId: adjustmentRequest },
        { loading: true },
      );
      delete this.adjustTokens[adjustmentKey];
      await this.load();
    } catch (e) {}
  },
  async check() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      this.setData({ reconcile: await api.call('walletReconcile', {}, { loading: '核对余额' }) });
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
});
