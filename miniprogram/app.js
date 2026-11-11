const { CLOUD_ENV } = require('./config');
const api = require('./utils/api');

App({
  globalData: {
    isAdmin: false,
    settings: null,
    mockPay: false,
    menuMode: 'dinein', // 点单页当前模式：dinein 堂食 / mail 邮寄
    tableId: '',        // 扫桌码带来的桌号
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
      Object.assign(this.globalData, { isAdmin: r.isAdmin, settings: r.settings, mockPay: r.mockPay });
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
