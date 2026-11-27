const api = require('../../utils/api');
const { navigate, back } = require('../../utils/util');
const alert = require('../../utils/order-alert');
const notify = require('../../utils/notify');

/** 后台首页轮询待办的间隔（评审2-UI #14） */
const POLL_MS = 30e3;

/**
 * 部署级告警（评审5-UI P3-13）：内部密钥、内部调用被拒、定时任务心跳、维护子任务失败。
 * 只给店主看；正文用大白话说影响和“请联系开发者（截图本条）”，技术细节收进可展开的小字。云函数对店员也不返回这些字段。
 */
function deployAlertOf(d, isOwner) {
  if (!isOwner || !d) return null;
  const lines = [],
    details = [];
  const auth = d.internalAuthAlerts || [],
    maint = d.maintenanceAlerts || [];
  if (d.internalKeyMissing || d.internalKeyWeak || auth.length) {
    lines.push('支付、物流回调或打印电脑的云端配置有问题，顾客付款可能不会自动到账、运单可能不推进。');
    if (d.internalKeyMissing)
      details.push('云函数环境变量 INTERNAL_KEY 没有配置，请按上线指南给5个云函数配置同一个值。');
    if (d.internalKeyWeak)
      details.push('INTERNAL_KEY 太弱（不足32位或字符太单调），请按上线指南重新生成并给5个云函数配置同一个值。');
    auth.forEach((a) => details.push('近24小时内部调用被拒：' + a.text));
  }
  if (d.timerOk === false) {
    lines.push('后台定时任务近30分钟没有运行，超时取消和自动补货可能停了（打开后台首页时会临时补做）。');
    details.push('近30分钟未收到定时任务心跳（counters/timer），请检查 api 触发器和云函数日志。');
  }
  if (d.fulfillmentWorkerOk === false) {
    lines.push('自动发货任务超过10分钟没有运行，快递取号、跑腿查单和物流订阅可能停了。');
    details.push(
      '近10分钟未收到 fulfillmentWorker 心跳（counters/fulfillment-worker），请检查该云函数的定时触发器和日志。',
    );
  }
  if (maint.length) {
    lines.push('后台自动维护有项目一直失败。');
    maint.forEach((m) => details.push(m.text));
    details.push('详细错误已记入数据库 errors 集合（scope=maintenance）。');
  }
  return lines.length ? { head: lines[0], rest: lines.slice(1), details } : null;
}

const SWITCH_NAMES = { dineinOpen: '堂食接单', pickupOpen: '自取接单', deliveryOpen: '外卖接单', mailOpen: '团购邮寄' };

Page({
  data: {
    d: null,
    settings: null,
    isOwner: false,
    loadError: '',
    settingsError: false,
    switching: false,
    fundsAlert: null,
    sound: true,
    alertSubscribable: false,
    deployAlert: null, // 只给店主的部署级告警（P3-13）
    deployDetailOpen: false,
  },
  onShow() {
    this.visible = true;
    this.setData({ sound: alert.soundOn() });
    this.load();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.poll(), POLL_MS);
  },
  onHide() {
    this.visible = false;
    clearInterval(this.timer);
    this.timer = null;
  },
  onUnload() {
    this.onHide();
  },
  /** 停留在后台首页时也提醒新单：待办数变多就震动 + 提示音（评审2-UI #14） */
  async poll() {
    if (!this.visible || !this.data.d) return;
    const before = alert.pendingTotal(this.data.d);
    try {
      const d = await api.call('dashboard', {}, { silent: true });
      if (!this.visible) return;
      this.setData({ d, deployAlert: deployAlertOf(d, this.data.isOwner) });
      if (alert.pendingTotal(d) > before) alert.ring('有新的待办订单');
    } catch (e) {
      console.error('dashboard poll', e); // 轮询失败等下一轮，不打扰店员
    }
  },
  toggleSound(e) {
    alert.setSound(e.detail.value);
    this.setData({ sound: !!e.detail.value });
  },
  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh());
  },
  // 不再静默吞掉非 403 错误（RU2）：失败时显示错误态和“重新加载”，开关在设置到达前禁用
  async load() {
    try {
      await getApp().ensureLogin();
      let settingsError = false;
      const settingsP = api.call('settings', {}, { silent: true }).catch((e) => {
        if (e.code === 403) throw e;
        settingsError = true;
        return null;
      });
      const [d, settings, login] = await Promise.all([
        api.call('dashboard', {}, { silent: true }),
        settingsP,
        getApp().login(),
      ]);
      const isOwner = !!login && login.isOwner;
      this.setData({ d, settings, settingsError, isOwner, loadError: '', deployAlert: deployAlertOf(d, isOwner) });
      // 资金告警只给店主看（失败待结案、长时间未完成、晚到待退、查单不一致、对账差异）；读取失败不影响首页
      if (isOwner) {
        try {
          this.setData({
            fundsAlert: await api.call('fundsAlerts', {}, { silent: true }),
            alertSubscribable: notify.available('fundsAlert'),
          });
        } catch (err) {
          this.setData({ fundsAlert: null });
        }
      } else this.setData({ fundsAlert: null });
    } catch (e) {
      if (e.code === 403) return back('/pages/mine/mine');
      const msg = (e && e.message) || '网络不太好';
      // 已有数据（下拉刷新失败）保留旧数据，只轻提示
      if (this.data.d) wx.showToast({ title: msg, icon: 'none' });
      else this.setData({ loadError: msg });
    }
  },
  go(e) {
    navigate(e.currentTarget.dataset.url);
  },
  toggleDeployDetail() {
    this.setData({ deployDetailOpen: !this.data.deployDetailOpen });
  },
  // 评审3 P2-2：资金异常推送用订阅消息，每点一次「允许」可收一条提醒；必须在点击事件里直接调用
  async subscribeFundsAlert() {
    const ok = await notify.ask('fundsAlert');
    wx.showToast({ title: ok ? '已开启，可再点几次多存几条提醒' : '没有开启资金提醒', icon: 'none' });
  },
  // 暂停接单对顾客立即生效：关闭前确认一次，打开不确认（RU2）
  async toggle(e) {
    const key = e.currentTarget.dataset.key;
    const v = e.detail.value;
    if (!this.data.settings || this.data.switching) return;
    if (!v) {
      const name = SWITCH_NAMES[key] || '接单';
      const ok = await new Promise((resolve) =>
        wx.showModal({
          title: '暂停' + name + '？',
          content:
            key === 'mailOpen'
              ? '顾客马上就不能选团购快递邮寄了（团购到店领取不受影响），已付款的订单照常发货。'
              : '顾客马上就不能下这类单了，已付款的订单照常处理。',
          confirmText: '暂停',
          success: (r) => resolve(!!r.confirm),
          fail: () => resolve(false),
        }),
      );
      // 取消：把开关拨回原状态（switch 已在界面上变了）
      if (!ok) return this.setData({ ['settings.' + key]: true });
    }
    this.setData({ switching: true });
    try {
      const s = await api.call('saveSettings', { settings: { [key]: v } });
      getApp().globalData.settings = s;
      this.setData({ settings: s, switching: false });
      wx.showToast({ title: v ? '已开始接单' : '已暂停', icon: 'none' });
    } catch (err) {
      this.setData({ switching: false, ['settings.' + key]: !v });
      this.load();
    }
  },
});
