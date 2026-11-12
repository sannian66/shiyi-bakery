Component({
  options: { multipleSlots: true },
  properties: {
    show: { type: Boolean, value: false },
    title: { type: String, value: '' },
  },
  observers: {
    // 自定义 tabBar 是独立层级（页面里的 z-index 盖不住它），弹层打开时要主动把它藏起来，
    // 不然底部按钮会被底栏压住、遮罩也盖不到底栏。
    show(v) {
      this.toggleTabBar(!!v);
    },
  },
  lifetimes: {
    detached() {
      if (this.data.show) this.toggleTabBar(false);
    },
  },
  pageLifetimes: {
    // 页面重新显示时兜底：弹层没开就把底栏放回来（防止上一步漏还原）
    show() {
      if (!this.data.show) this.toggleTabBar(false);
    },
  },
  methods: {
    toggleTabBar(hidden) {
      const pages = getCurrentPages();
      const page = pages[pages.length - 1];
      const bar = page && typeof page.getTabBar === 'function' ? page.getTabBar() : null;
      if (bar && bar.setData) bar.setData({ hidden });
    },
    close() {
      this.triggerEvent('close');
    },
    noop() {},
  },
});
