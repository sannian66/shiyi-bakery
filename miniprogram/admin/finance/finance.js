const api = require('../../utils/api');
const {
  money,
  parseYuan,
  time,
  ledgerLabel,
  refundLabel,
  cnTs,
  navigate,
  signedYuan,
  back,
} = require('../../utils/util');
const refundResolve = require('../../utils/refund-resolve');
const paymentResolve = require('../../utils/payment-resolve');
const privacy = require('../../utils/privacy');
const ANOMALY = {
  payment_missing_ledger: '付款没有入账流水',
  payment_amount_mismatch: '付款与流水金额不符',
  refund_missing_ledger: '退款没有流水',
  refund_amount_mismatch: '退款与流水金额不符',
  refund_allocation_mismatch: '退款分配合计不符',
  ledger_without_payment: '现金流水找不到付款',
  ledger_without_refund: '退款流水找不到退款',
  order_paid_mismatch: '订单累计实收与付款记录不符',
  order_refund_mismatch: '订单累计退款与退款记录不符',
  wx_payment_missing_local: '微信有收款、本程序没有这笔付款',
  wx_paid_local_unpaid: '微信已收款、本程序未入账',
  wx_payment_amount_mismatch: '微信收款金额与记录不符',
  wx_refund_missing_local: '微信有退款、本程序找不到',
  wx_refund_on_retired_no: '微信用已作废的退款号退了款（可能重复退款）',
  wx_refund_amount_mismatch: '微信退款金额与记录不符',
  wx_refund_success_local_pending: '微信退款已成功、本程序未完成',
  local_payment_missing_in_wx: '本程序记了收款、微信账单没有',
  local_refund_missing_in_wx: '本程序记了退款、微信账单没有',
};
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
    loaded: false,
    error: '',
    hasMore: false,
    loadingMore: false,
    issues: [],
    payIssues: [],
    orphans: [],
    stuckChanges: [],
    funds: null,
    wxBill: null,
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
  // 流水按时间段分页（每页 50 条），汇总由后端按整个时间段计算
  onReachBottom() {
    this.loadMore();
  },
  async load() {
    try {
      // 店主身份只查一次；之后从详情等页返回静默刷新，不再全屏遮罩（评审3-UI P3-20）
      if (!this.ownerChecked) {
        const login = await getApp().login();
        if (!login || !login.isOwner) {
          wx.showToast({ title: '资金功能仅店主可用', icon: 'none' });
          back('/admin/index/index');
          return;
        }
        this.ownerChecked = true;
      }
      const openid = this.target || (this.data.users[this.data.userIndex] || {})._id;
      this.page = 0;
      const [r, issues] = await Promise.all([
        api.call('financeLedger', this.query(openid, 0), this.data.loaded ? {} : { loading: '读取流水' }),
        this.target ? null : api.call('refundIssues', {}, { silent: true }).catch(() => null),
      ]);
      if (issues)
        this.setData({
          issues: (issues.refunds || []).map((x) => ({
            ...refundResolve.decorate(x),
            label: refundLabel(x.status),
            timeText: time(x.createdAt, true),
          })),
          orphans: (issues.orphans || []).map((x) => ({
            ...x,
            kindText: refundResolve.orphanText(x),
            extraAmount: (x.extraRefunds || []).reduce((s, e) => s + (e.amount || 0), 0),
            timeText: time(x.wechatSuccessAfterClose, true),
          })),
        });
      if (!this.target) await Promise.all([this.loadPayIssues(), this.loadStuckChanges()]);
      const users = [{ _id: '', label: '全部顾客' }].concat(
        (r.users || []).map((u, i) => ({
          ...u,
          name: u.nickname || '顾客 ' + (i + 1),
          label: `${u.nickname || '顾客 ' + (i + 1)} · 余额¥${money(u.balance)}`,
        })),
      );
      const map = new Map(users.map((u) => [u._id, u.label]));
      this.rawRows = r.ledger || [];
      this.openid = openid || '';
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
        loaded: true,
        error: '',
        hasMore: !!r.hasMore,
        summary: r.summary || { cash: 0, wallet: 0, sales: 0 },
        truncated: !!(r.summary && r.summary.truncated),
      });
      this.renderRows();
    } catch (e) {
      this.setData({ error: (e && e.message) || '网络不太好' });
    }
  },
  query(openid, page) {
    // 结束日期取当天 24:00（后端按 createdAt < to）
    return {
      openid: openid || '',
      page,
      includeMock: this.data.includeMock,
      from: this.data.fromDate ? cnTs(this.data.fromDate, '00:00:00') : 0,
      to: this.data.toDate ? cnTs(this.data.toDate, '23:59:59') + 1000 : 0,
    };
  },
  async loadMore() {
    if (!this.data.hasMore || this.data.loadingMore) return;
    this.setData({ loadingMore: true });
    try {
      const r = await api.call('financeLedger', this.query(this.openid, (this.page || 0) + 1));
      this.page = r.page;
      this.rawRows = (this.rawRows || []).concat(r.ledger || []);
      this.setData({ hasMore: !!r.hasMore });
      this.renderRows();
    } catch (e) {
    } finally {
      this.setData({ loadingMore: false });
    }
  },
  renderRows() {
    const rows = (this.rawRows || []).filter((r) => this.data.includeMock || !r.mock);
    this.setData({ topups: (this.rawTopups || []).filter((t) => this.data.includeMock || !t.mock) });
    this.setData({
      rows: rows.map((r) => ({
        ...r,
        label: ledgerLabel(r.type),
        timeText: time(r.createdAt, true),
        channelText:
          r.paymentMethod === 'balance'
            ? '余额'
            : r.paymentMethod === 'wechat'
              ? '微信'
              : r.paymentMethod === 'offline'
                ? '线下'
                : '',
        walletText: signedYuan(r.walletDelta || r.balanceDelta || 0),
      })),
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
    this.load();
  },
  copy(e) {
    if (e.currentTarget.dataset.v)
      wx.setClipboardData({ data: e.currentTarget.dataset.v, fail: (err) => privacy.explainFail(err, '复制') });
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
    const amount = parseYuan(r.content);
    if (!Number.isFinite(amount) || amount <= 0 || amount > t.remaining)
      return wx.showToast({
        title: Number.isFinite(amount) ? `退款金额要在 0–${money(t.remaining)} 元之间` : '金额格式不对，最多两位小数',
        icon: 'none',
      });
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
  /** 调整余额（评审3-UI P2-3）：金额、原因之后再整句确认“给谁增加/扣减多少”，警示色；处理中防连点 */
  async adjust() {
    if (this.data.busy) return;
    const user = this.data.users[this.data.userIndex];
    if (!user || !user._id) return wx.showToast({ title: '请先选择一位顾客', icon: 'none' });
    this.setData({ busy: true });
    try {
      await this.adjustFor(user);
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  async adjustFor(user) {
    const r = await ask({ title: '调整余额（元）', editable: true, placeholderText: '增加填正数，减少填负数' });
    if (!r.confirm) return;
    const delta = parseYuan(r.content, { allowNegative: true });
    if (!Number.isFinite(delta) || !delta)
      return wx.showToast({ title: '金额格式不对：增加填正数、减少填负数，最多两位小数', icon: 'none' });
    const why = await ask({ title: '调整原因', editable: true, placeholderText: '说明这笔修正的原因' });
    if (!why.confirm || !why.content.trim()) return;
    const name = user.name || String(user.label || '').split(' · ')[0] || '该顾客';
    const sure = await ask({
      title: `给「${name}」${delta > 0 ? '增加' : '扣减'} ¥${money(Math.abs(delta))}？`,
      content: `原因：${why.content.trim()}\n确认后立即${delta > 0 ? '增加' : '扣减'}该顾客余额并记流水。`,
      confirmText: delta > 0 ? '确认增加' : '确认扣减',
      confirmColor: '#c9573d',
    });
    if (!sure.confirm) return;
    this.adjustTokens = this.adjustTokens || {};
    const adjustmentKey = user._id + ':' + delta + ':' + why.content;
    const adjustmentRequest = this.adjustTokens[adjustmentKey] || (this.adjustTokens[adjustmentKey] = requestId());
    await api.call(
      'adjustBalance',
      { openid: user._id, delta, reason: why.content, requestId: adjustmentRequest },
      { loading: true },
    );
    delete this.adjustTokens[adjustmentKey];
    await this.load();
  },
  async resolveRefund(e) {
    if (this.data.busy) return;
    const { id, resolution } = e.currentTarget.dataset;
    const r = this.data.issues.find((x) => x._id === id);
    if (!r) return;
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
  // 评审5 P2-2：结案后微信仍成功（已自动补记），店主到商户平台核对后填写说明结案
  async resolveOrphan(e) {
    if (this.data.busy) return;
    const r = (this.data.orphans || []).find((x) => x._id === e.currentTarget.dataset.id);
    if (!r) return;
    this.setData({ busy: true });
    try {
      if (await refundResolve.resolveOrphan(r)) {
        wx.showToast({ title: '已结案', icon: 'none' });
        await this.load();
      }
    } catch (err) {
    } finally {
      this.setData({ busy: false });
    }
  },
  // 评审3 P2-3：需要核实的付款（核验不一致、超时取消多次失败、付款人待核实），读取失败不影响流水
  async loadPayIssues() {
    try {
      const r = await api.call('paymentIssues', {}, { silent: true });
      this.setData({
        payIssues: (r.issues || []).map((x) => ({ ...paymentResolve.decorate(x), timeText: time(x.createdAt, true) })),
      });
    } catch (e) {
      this.setData({ payIssues: [] });
    }
  },
  async resolvePayment(e) {
    if (this.data.busy) return;
    const { id, resolution } = e.currentTarget.dataset;
    const x = this.data.payIssues.find((i) => i.id === id);
    if (!x) return;
    this.setData({ busy: true });
    try {
      const done = await paymentResolve.resolve(x, resolution);
      if (done) {
        wx.showToast({ title: paymentResolve.RESULT_TEXT[done.result] || '已处理', icon: 'none' });
        await this.load();
      }
    } catch (err) {
    } finally {
      this.setData({ busy: false });
    }
  },
  // 评审6 P2-1：钱已动完却生效失败的改单（如报价后补记了撤销后微信仍成功的退款），读取失败不影响流水
  async loadStuckChanges() {
    try {
      const r = await api.call('stuckChanges', {}, { silent: true });
      this.setData({
        stuckChanges: (r.changes || []).map((c) => ({
          ...c,
          timeText: time(c.createdAt, true),
          stateText:
            c.status === 'paid'
              ? `补款 ¥${money(c.difference)} 已付`
              : c.difference < 0
                ? `差价 ¥${money(-c.difference)} 已退`
                : '无差价',
          reasonText: c.staleReason || c.commitError || '',
        })),
      });
    } catch (e) {
      this.setData({ stuckChanges: [] });
    }
  },
  async resolveStuck(e) {
    if (this.data.busy) return;
    const { id, resolution } = e.currentTarget.dataset;
    const c = (this.data.stuckChanges || []).find((x) => x.id === id);
    if (!c) return;
    const cancel = resolution === 'cancel';
    const r = await ask({
      title: cancel ? '撤销这次改单？' : '按原报价让改单生效？',
      editable: true,
      placeholderText: cancel ? '填写原因（补款会原路退回顾客）' : '填写核对结果（之后的退款补记不再重算差价）',
    });
    if (!r.confirm) return;
    const note = String(r.content || '').trim();
    if (note.length < 2) return wx.showToast({ title: '请填写核对说明', icon: 'none' });
    this.setData({ busy: true });
    try {
      await api.call('resolveStuckChange', { id, resolution, note }, { loading: cancel ? '撤销改单' : '改单生效' });
      wx.showToast({ title: cancel ? '已撤销，可重新改单' : '改单已生效', icon: 'none' });
      await this.load();
    } catch (err) {
    } finally {
      this.setData({ busy: false });
    }
  },
  openOrder(e) {
    if (e.currentTarget.dataset.id) navigate('/admin/order/order?id=' + e.currentTarget.dataset.id);
  },
  // 逐笔资金核对（默认昨天，北京时间）：付款↔入账流水、退款分配↔退款流水、现金流水↔付款/退款
  async checkFunds() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const r = await api.call('fundsReconcile', {}, { loading: '逐笔核对' });
      const statusText =
        `${r.day} 核对付款 ${r.checked.payments} 笔、退款 ${r.checked.refunds} 笔、现金流水 ${r.checked.cashLedger} 条：` +
        (r.anomalyCount ? `${r.anomalyCount} 项异常` : '全部一致') +
        (r.truncated ? '（数据量过大，只核对了一部分）' : '');
      this.setData({
        funds: {
          ...r,
          statusText,
          anomalies: (r.anomalies || []).map((a) => ({ ...a, text: ANOMALY[a.kind] || a.kind })),
        },
      });
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  // R2 P2-2：与微信对账单逐笔核对（默认昨天）；正式收款时每天 10 点后自动核对，下载不了会在首页告警
  async checkWechatBill() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const r = await api.call('wechatBillReconcile', {}, { loading: '核对微信对账单' });
      const statusText =
        r.status === 'skipped'
          ? r.reason
          : r.status !== 'done'
            ? `${r.day} 微信对账单未能核对：${r.error}，请到商户平台下载核对`
            : `${r.day} 微信账单收款 ${r.totals.tradeRows} 笔、退款 ${r.totals.refundRows} 笔：` +
              (r.anomalyCount ? `${r.anomalyCount} 项差异` : '与本程序一致');
      this.setData({
        wxBill: {
          ...r,
          statusText,
          warn: r.status === 'error' || r.status === 'unavailable' || !!r.anomalyCount,
          anomalies: (r.anomalies || []).map((a) => ({ ...a, text: ANOMALY[a.kind] || a.kind })),
        },
      });
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
  // 余额对账按会员分批、可跨多次续跑：done=false 时显示「进行中」，再点一次接着核对；pending 为期间余额有变动、待复核的会员
  async check() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const r = await api.call('walletReconcile', {}, { loading: '核对余额' });
      const pending = (r.pending || []).length,
        differences = r.differences || [];
      const statusText = !r.done
        ? `对账进行中：已核对 ${r.checked} 位顾客，点「继续核对」接着查`
        : pending
          ? `已核对 ${r.checked} 位顾客，${pending} 位核对时余额有变动，稍后自动复核`
          : `已核对 ${r.checked} 位顾客，${differences.length} 项差异`;
      const legacy = r.legacy || [];
      this.setData({
        reconcile: {
          ...r,
          differences,
          legacy,
          legacyText: legacy.length
            ? `${legacy.length} 位顾客有旧格式余额（来源不明，暂不能用于正式订单），请核对后用「调整余额」处理`
            : '',
          pendingCount: pending,
          statusText,
        },
      });
    } catch (e) {
    } finally {
      this.setData({ busy: false });
    }
  },
});
