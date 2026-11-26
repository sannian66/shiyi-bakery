// 测试模式横幅：云端处于「模拟支付」时，每个页面顶部都提示一句，避免把测试单当成真实收款（money.md 建议）。
// 状态来自登录返回的 mockPay；登录未完成时先按已有值显示，登录完成后再刷新。
Component({
  data: { show: false },
  lifetimes: {
    attached() {
      this.refresh();
    },
  },
  pageLifetimes: {
    show() {
      this.refresh();
    },
  },
  methods: {
    refresh() {
      const app = getApp();
      if (!app || !app.globalData) return;
      const apply = () => {
        const show = !!app.globalData.mockPay;
        if (show !== this.data.show) this.setData({ show });
      };
      apply();
      if (app.ready && typeof app.ready.then === 'function') app.ready.then(apply, () => {});
    },
  },
});
