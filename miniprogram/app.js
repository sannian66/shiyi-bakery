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
      this.startLogin();
    }, delays[this.loginRetry]);
  },

  /** 页面 onShow 用：已登录直接返回；之前失败且重试已用完，就再试一次 */
  ensureLogin() {
    if (this.loggedIn || this.loginTimer || this.loginInFlight) return this.ready;
    this.loginRetry = 0;
    return this.startLogin();
  },

  async refreshSettings() {
    const s = await api.call('settings', {}, { silent: true });
    this.globalData.settings = s;
    return s;
  },
});
