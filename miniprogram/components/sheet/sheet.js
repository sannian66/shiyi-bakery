Component({
  options: { multipleSlots: true },
  properties: {
    show: { type: Boolean, value: false },
    title: { type: String, value: '' },
    // 标题用手写子集字体；动态标题（桌名、昵称）传 false
    handTitle: { type: Boolean, value: true },
    // 贴着屏幕底部弹出（默认）：要藏起底栏，不然会被底栏压住、遮罩也盖不到底栏
    hideTabBar: { type: Boolean, value: true },
    // 抽屉：从托盘条上方展开，留出底栏和托盘条，不遮住它们
    drawer: { type: Boolean, value: false },
    // 无标题弹层（如商品详情）的读屏名称
    label: { type: String, value: '' },
  },
  observers: {
    // 自定义 tabBar 是独立层级（页面里的 z-index 盖不住它），贴着底部弹出的弹层打开时要主动把它藏起来
    show(v) {
      // 抽屉不藏底栏；顺便把之前别的弹层藏起来的底栏放回来
      if (!this.data.hideTabBar) {
        this.toggleTabBar(false);
        return;
      }
      this.toggleTabBar(!!v);
    },
  },
  lifetimes: {
    attached() {
      if (!this.data.hideTabBar) this.toggleTabBar(false);
    },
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
