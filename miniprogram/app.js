const config = require('./config');
const { CLOUD_ENV } = config;
const api = require('./utils/api');
const privacy = require('./utils/privacy');
const { loadHandFont } = require('./utils/font');

App({
  globalData: {
    isAdmin: false,
    isOwner: false,
    settings: null,
    mockPay: false,
    tmplIds: {}, // 微信通知的模板 ID（云端配置了才有）：ready 出餐/可取货、shipped 已发货
    menuMode: 'dinein', // 一级点单模式：dinein 堂食 / takeout 外卖
    tableId: '', // 扫桌码带来的桌号
    tableName: '',
  },

  onLaunch() {
    wx.cloud.init({ env: CLOUD_ENV || undefined, traceUser: true });
    privacy.init(); // 自有隐私弹窗（评审2-UI #9）
    loadHandFont(config); // 手写字体全局加载一次，不再内联进 app.wxss（评审2-UI #10）
    this.startLogin();
  },

  startLogin() {
    if (!this.loginInFlight) {
      this.loginInFlight = this.login().finally(() => {
        this.loginInFlight = null;
      });
      this.ready = this.loginInFlight;
    }
    return this.ready;
  },

  loggedIn: false,
  loginRetry: 0,
  loginListeners: [],

  /**
   * 登录成功时通知（评审6-UI P3-3）：冷启动登录失败、后台重试成功后，已经显示的页面与测试模式横幅据此刷新。
   * 返回取消订阅函数；页面/组件卸载时调用。
   */
  onLogin(cb) {
    if (typeof cb === 'function') this.loginListeners = this.loginListeners.concat(cb);
    return () => this.offLogin(cb);
  },
  offLogin(cb) {
    this.loginListeners = this.loginListeners.filter((x) => x !== cb);
  },

  // 已在后台运行时再次扫桌码，也能拿到桌号
  onShow(opts) {
    this.applyScene(opts && opts.query);
  },

  applyScene(query) {
    if (!query || !query.scene) return;
    const { parseScene } = require('./utils/util');
    const s = parseScene(query.scene);
    if (s.t) {
      this.globalData.tableId = s.t;
      this.globalData.tableName = '';
      this.globalData.menuMode = 'dinein';
    }
  },

  // 登录失败不再整场会话空着：后台按 1s / 3s / 10s 自动重试，页面 onShow 也可调用 ensureLogin() 补拉
  async login() {
    try {
      const r = await api.call('login', {}, { silent: true });
      Object.assign(this.globalData, {
        isAdmin: r.isAdmin,
        isOwner: !!r.isOwner,
        settings: r.settings,
        mockPay: r.mockPay,
        tmplIds: r.tmplIds || {},
      });
      this.loggedIn = true;
      this.loginRetry = 0;
      clearTimeout(this.loginTimer);
      this.loginListeners.forEach((cb) => {
        try {
          cb(r);
        } catch (e) {
          console.error('onLogin', e);
        }
      });
      return r;
    } catch (e) {
      this.scheduleLoginRetry();
      return null;
    }
  },

  scheduleLoginRetry() {
    const delays = [1000, 3000, 10000];
    if (this.loggedIn || this.loginTimer || this.loginRetry >= delays.length) return;
    this.loginTimer = setTimeout(() => {
      this.loginTimer = null;
      this.loginRetry += 1;
      const next = this.startLogin();
      const waiting = this.nextLoginResolve;
      this.nextLogin = this.nextLoginResolve = null;
      if (waiting) next.then(waiting, () => waiting(null));
    }, delays[this.loginRetry]);
  },

  /**
   * 页面 onShow 用：已登录或正在登录返回这次登录；之前失败且重试已用完，就再试一次。
   * 评审6-UI P3-3：自动重试排队期间不再返回上一次已失败的结果，而是等排队的那次重试有结果再返回。
   */
  ensureLogin() {
    if (this.loggedIn || this.loginInFlight) return this.ready;
    if (this.loginTimer)
      return this.nextLogin || (this.nextLogin = new Promise((resolve) => (this.nextLoginResolve = resolve)));
    this.loginRetry = 0;
    return this.startLogin();
  },

  async refreshSettings() {
    const s = await api.call('settings', {}, { silent: true });
    this.globalData.settings = s;
    return s;
  },
});
