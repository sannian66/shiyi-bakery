const { CLOUD_ENV } = require('./config');
const api = require('./utils/api');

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
    this.ready = this.login();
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
      return r;
    } catch (e) {
      return null;
    }
  },

  async refreshSettings() {
    const s = await api.call('settings', {}, { silent: true });
    this.globalData.settings = s;
    return s;
  },
});
