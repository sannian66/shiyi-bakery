const api = require('../../utils/api');
const pay = require('../../utils/pay');
const { money, time, ledgerLabel } = require('../../utils/util');
const requestId = () => 'topup-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
Page({
  data: { wallet: null, settings: {}, amount: 0, busy: false, contactOpen: false, ledger: [], topups: [], error: '' },
  onShow() {
    this.load();
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },
  async load() {
    try {
      await getApp().ready;
      const wallet = await api.call('wallet');
      this.setData({
        wallet,
        settings: getApp().globalData.settings || {},
        error: '',
        amount: (wallet.topupTiers || []).includes(this.data.amount)
          ? this.data.amount
          : (wallet.topupTiers || [])[0] || 0,
        ledger: (wallet.ledger || [])
          .filter((r) => !!r.mock === !!wallet.mock && (r.walletDelta || r.balanceDelta || 0) !== 0)
          .map((r) => ({
            ...r,
            label: ledgerLabel(r.type),
            timeText: time(r.createdAt, true),
            deltaText:
              ((r.walletDelta || r.balanceDelta || 0) > 0 ? '+' : '') + money(r.walletDelta || r.balanceDelta || 0),
          })),
        topups: (wallet.topups || []).map((t) => ({
          ...t,
          timeText: time(t.createdAt, true),
          pending:
            !!t.mock === !!wallet.mock &&
            (t.status === 'unpaid' || t.status === 'pending') &&
            (!t.expireAt || t.expireAt > Date.now()),
          closed: t.status === 'cancelled' || (t.status === 'unpaid' && t.expireAt && t.expireAt <= Date.now()),
        })),
      });
    } catch (e) {
      this.setData({ error: e.message });
    }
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
      );
      await pay.payTopup(topup._id || topup.id);
      this.token = null;
      await this.load();
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  async continueTopup(e) {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      await pay.payTopup(e.currentTarget.dataset.id);
      await this.load();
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
