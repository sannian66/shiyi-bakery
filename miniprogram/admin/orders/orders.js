const api = require('../../utils/api');
const { decorateOrder, navigate } = require('../../utils/util');
const alert = require('../../utils/order-alert');

const POLL_PAGES = 5; // 轮询最多重读前 5 页（100 单），更后面的保留不动
const TABS = [
  { key: 'dinein', name: '待出餐' },
  { key: 'delivery', name: '待配送' },
  { key: 'ship', name: '待发货' },
  { key: 'shipped', name: '已发货' },
  { key: 'all', name: '全部' },
];

Page({
  data: {
    busyIds: {},
    tabs: TABS,
    tab: 'dinein',
    list: [],
    loading: false,
    noMore: false,
    stale: false,
    autoRefresh: true,
    includeArchived: false,
    loadError: '',
  },

  onLoad(q) {
    if (q.tab) this.setData({ tab: q.tab });
  },
  onShow() {
    // 从详情返回：按已加载页数整体刷新，保留分页位置（评审3-UI P3-16，同顾客端订单列表）
    if (
      (this.page || 0) > 1 &&
      this.listKey === this.data.tab + '|' + this.data.includeArchived &&
      this.data.list.length
    )
      this.refreshLoaded();
    else this.reload();
    // 待出餐 / 待配送页面每 20 秒自动刷新，有新单就震动提醒
    clearInterval(this.timer);
    this.timer = setInterval(
      () => (this.data.tab === 'dinein' || this.data.tab === 'delivery') && this.checkNew(),
      20000,
    );
  },
  onHide() {
    clearInterval(this.timer);
    this.timer = null;
    this.invalidate();
  },
  /**
   * 作废进行中的列表请求（离开页面、整体刷新、切条件）。评审6-UI P2-2：被作废的请求不会再复位 loading，
   * 这里同时把 loading 放下，否则触底加载与新单轮询都会永远等它。返回新的请求序号。
   */
  invalidate() {
    this.fetchSeq = (this.fetchSeq || 0) + 1;
    if (this.data.loading) this.setData({ loading: false });
    return this.fetchSeq;
  },
  onUnload() {
    this.onHide();
  },
  onPullDownRefresh() {
    this.reload().then(() => wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (!this.data.noMore && !this.data.loading) this.fetch();
  },

  switchTab(e) {
    const tab = e.currentTarget.dataset.k;
    if (tab === this.data.tab) return;
    this.setData({ tab });
    this.reload();
  },

  reload() {
    this.page = 0;
    this.setData({ noMore: false, stale: this.data.list.length > 0 });
    return this.fetch(true);
  },

  // 请求序号 + 查询条件快照：快速切 tab / 切归档时丢弃过期响应，page 只在采纳时递增（F5）
  async fetch(reset) {
    const seq = (this.fetchSeq = (this.fetchSeq || 0) + 1),
      tab = this.data.tab,
      includeArchived = this.data.includeArchived,
      page = reset ? 0 : this.page;
    this.setData({ loading: true });
    this.inflight = (this.inflight || 0) + 1;
    try {
      const r = await api.call('adminOrders', { tab, page, includeArchived });
      if (seq !== this.fetchSeq || tab !== this.data.tab || includeArchived !== this.data.includeArchived) return;
      this.page = page + 1;
      this.listKey = tab + '|' + includeArchived;
      const rows = r.map(decorateOrder);
      if (reset) {
        this.seenPaidAt = 0;
        this.sinceReady = r.length < 20;
      }
      this.notePaidAt(r);
      if (reset) this.setData({ list: rows, noMore: r.length < 20, stale: false, loading: false, loadError: '' });
      else {
        const n = this.data.list.length,
          patch = { noMore: r.length < 20, loading: false };
        rows.forEach((o, i) => {
          patch[`list[${n + i}]`] = o;
        });
        this.setData(patch);
      }
      if (reset && r.length >= 20) this.primeSince(seq, tab, includeArchived);
    } catch (e) {
      if (seq !== this.fetchSeq) return;
      // 失败不显示成“没有订单”（RU1 同类）
      const loadError = (e && e.message) || '网络不太好';
      // 同一条件下刷新失败保留旧列表；条件已切换时旧列表属于别的 tab，清掉
      const sameKey = this.listKey === tab + '|' + includeArchived;
      this.setData(
        reset && !sameKey
          ? { list: [], loading: false, stale: false, loadError }
          : { loading: false, stale: false, loadError },
      );
    } finally {
      this.inflight--;
    }
  },
  async refreshLoaded() {
    const seq = this.invalidate(),
      tab = this.data.tab,
      includeArchived = this.data.includeArchived,
      pages = this.page;
    this.inflight = (this.inflight || 0) + 1;
    try {
      const all = await Promise.all(
        Array.from({ length: pages }, (_, page) =>
          api.call('adminOrders', { tab, page, includeArchived }, { silent: true }),
        ),
      );
      if (seq !== this.fetchSeq || tab !== this.data.tab || includeArchived !== this.data.includeArchived) return;
      const last = all[all.length - 1] || [];
      this.notePaidAt([].concat(...all));
      this.setData({
        list: [].concat(...all).map(decorateOrder),
        noMore: last.length < 20,
        stale: false,
        loadError: '',
      });
    } catch (e) {
      if (seq === this.fetchSeq) this.setData({ loadError: (e && e.message) || '网络不太好' }); // 保留旧列表，显示失败条
    } finally {
      this.inflight--;
    }
  },
  retry() {
    if (!this.data.loading) this.reload();
  },
  // 列表没翻完时，先把“已见最晚付款时间”推到这一 tab 的真实最晚一单，免得轮询把没翻到的旧单当新单提醒。
  // 最多查 POLL_PAGES 页；超过（积压上百单）就不用 since 找后面页的新单，只看已加载的页。
  async primeSince(seq, tab, includeArchived) {
    this.sinceReady = false;
    try {
      for (let i = 0; i < POLL_PAGES; i++) {
        const r = await api.call(
          'adminOrders',
          { tab, page: 0, includeArchived, since: this.seenPaidAt || 0 },
          { silent: true },
        );
        if (seq !== this.fetchSeq) return;
        this.notePaidAt(r);
        if (r.length < 20) {
          this.sinceReady = true;
          return;
        }
      }
    } catch (e) {
      console.error('primeSince', e);
    }
  },

  // 评审4-UI P3-13：轮询不再把列表截回第 1 页。按已加载页数（最多 POLL_PAGES 页）重读，合并别的店员改过的状态；
  // 再用 since（付款时间晚于已见最新一单）查有没有排在后面页的新单。只提交变化的行，结构变了才整表替换。
  async checkNew() {
    // 评审6-UI P2-2：看真实在途的列表请求数，不看 data.loading（作废的请求不会再管它）
    if (this.inflight > 0 || this.polling) return;
    const seq = this.fetchSeq,
      tab = this.data.tab,
      includeArchived = this.data.includeArchived,
      key = tab + '|' + includeArchived;
    // 当前列表不是按这组条件加载的（条件刚切换、新列表尚未采纳）：不用轮询结果覆盖（F5）
    if (key !== this.listKey) return;
    this.polling = true;
    try {
      const pages = Math.max(1, Math.min(this.page || 1, POLL_PAGES)),
        since = this.seenPaidAt || 0;
      const all = await Promise.all(
        Array.from({ length: pages }, (_, page) =>
          api.call('adminOrders', { tab, page, includeArchived }, { silent: true }),
        ),
      );
      const later =
        !this.data.noMore && since && this.sinceReady
          ? await api.call('adminOrders', { tab, page: 0, includeArchived, since }, { silent: true })
          : [];
      if (seq !== this.fetchSeq || key !== this.data.tab + '|' + this.data.includeArchived || key !== this.listKey)
        return;
      const known = new Set(this.data.list.map((o) => o._id)),
        fresh = [].concat(...all);
      const hasNew = fresh.concat(later).some((o) => !known.has(o._id));
      this.notePaidAt(fresh.concat(later));
      const tail =
        this.page > POLL_PAGES
          ? this.data.list.slice(POLL_PAGES * 20).filter((o) => !fresh.some((x) => x._id === o._id))
          : [];
      const last = all[all.length - 1] || [];
      this.mergeList(
        fresh.map(decorateOrder).concat(tail),
        this.page > POLL_PAGES ? this.data.noMore : last.length < 20,
      );
      if (hasNew) alert.ring('有新订单'); // 震动 + 可选提示音（评审2-UI #14）
    } catch (e) {
      console.error('checkNew', e);
    } finally {
      this.polling = false;
    }
  },
  /** 只提交变化的行（list[i]）；行数或顺序变了才整表替换 */
  mergeList(rows, noMore) {
    const cur = this.data.list,
      patch = {};
    if (noMore !== this.data.noMore) patch.noMore = noMore;
    if (rows.length !== cur.length || rows.some((o, i) => o._id !== cur[i]._id)) patch.list = rows;
    else
      rows.forEach((o, i) => {
        if (JSON.stringify(o) !== JSON.stringify(cur[i])) patch['list[' + i + ']'] = o;
      });
    if (Object.keys(patch).length) this.setData(patch);
  },
  notePaidAt(rows) {
    rows.forEach((o) => {
      if (o.paidAt > (this.seenPaidAt || 0)) this.seenPaidAt = o.paidAt;
    });
  },

  // 列表上的“去发货”带上这一单，发货页自动切到对应方式并预先勾选（第三轮 UI P3）
  goFulfillment(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset.id;
    navigate('/admin/fulfillment/fulfillment' + (id ? '?orderId=' + encodeURIComponent(id) : ''));
  },
  open(e) {
    navigate(
      '/admin/order/order?id=' +
        e.currentTarget.dataset.id +
        '&includeArchived=' +
        (this.data.includeArchived ? '1' : '0'),
    );
  },
  toggleArchived(e) {
    this.setData({ includeArchived: e.detail.value, tab: 'all' });
    this.reload();
  },
  async restore(e) {
    const id = e.currentTarget.dataset.id;
    if (!this.lock(id)) return;
    try {
      await api.call('restoreOrder', { id }, { loading: true });
      wx.showToast({ title: '已恢复', icon: 'none' });
      await this.reload();
    } catch (err) {
    } finally {
      this.unlock(id);
    }
  },
  // 同一单的推进按钮防连点：请求未返回前再次点击忽略
  // 界面上也显示处理中（评审2-UI #13）：busyIds 让按钮变灰并标 aria-disabled
  lock(id) {
    this.acting = this.acting || {};
    if (this.acting[id]) return false;
    this.acting[id] = true;
    this.setData({ ['busyIds.' + id]: true });
    return true;
  },
  unlock(id) {
    if (this.acting) delete this.acting[id];
    this.setData({ ['busyIds.' + id]: false });
  },
  async start(e) {
    const id = e.currentTarget.dataset.id;
    if (!this.lock(id)) return;
    try {
      await api.call('startPreparation', { id });
      this.patch(id, { preparationStatus: 'preparing', preparingAt: Date.now() });
    } catch (err) {
    } finally {
      this.unlock(id);
    }
  },
  verify(e) {
    const o = this.data.list.find((o) => o._id === e.currentTarget.dataset.id);
    navigate(
      '/admin/verification/verification' +
        (o && o.verificationCode ? '?code=' + encodeURIComponent(o.verificationCode) : ''),
    );
  },

  // 堂食：已出餐；自取：顾客已取走。「全部」页里只更新这一条，其它页直接从待办里拿掉
  // 完成订单并通知顾客、不能撤销：先轻确认（评审2-UI #13）
  async serve(e) {
    const id = e.currentTarget.dataset.id;
    const cur = this.data.list.find((o) => o._id === id);
    const pickup = cur && cur.fulfillment === 'pickup';
    if (this.acting && this.acting[id]) return;
    const label = cur && cur.pickupNo ? cur.pickupNo + ' 号' : '这一单';
    const ok = await new Promise((resolve) =>
      wx.showModal({
        title: pickup ? '确认顾客已取走？' : '确认已出餐？',
        content: label + (pickup ? '将完成订单。' : '将完成订单并通知顾客。') + '完成后不能撤销。',
        confirmText: pickup ? '已取走' : '已出餐',
        success: (r) => resolve(!!r.confirm),
        fail: () => resolve(false),
      }),
    );
    if (!ok || !this.lock(id)) return;
    api
      .call('serveOrder', { id })
      .finally(() => this.unlock(id))
      .then((r) => {
        wx.showToast({ title: pickup ? '已取走' : r.notified ? '已出餐，已通知顾客' : '已出餐', icon: 'none' });
        if (this.data.tab === 'all') this.patch(id, { status: 'completed' });
        else this.setData({ list: this.data.list.filter((o) => o._id !== id) });
      })
      .catch((err) => console.error('serveOrder', err)); // api.call 已提示失败原因
  },

  // 自取：面包备好了，通知顾客来拿（单子还留在待办里，等顾客取走）
  ready(e) {
    const id = e.currentTarget.dataset.id;
    if (!this.lock(id)) return;
    api
      .call('readyOrder', { id })
      .finally(() => this.unlock(id))
      .then((r) => {
        wx.showToast({ title: r.notified ? '已通知顾客来取' : '已标记备好', icon: 'none' });
        this.patch(id, { readyAt: Date.now(), preparationStatus: 'ready' });
      })
      .catch((err) => console.error('readyOrder', err));
  },

  // 只提交这一行（评审4-UI P3-13），不整表重提
  patch(id, change) {
    const i = this.data.list.findIndex((o) => o._id === id);
    if (i >= 0) this.setData({ ['list[' + i + ']']: decorateOrder({ ...this.data.list[i], ...change }) });
  },
});
