// 自定义底栏：纯手写字，选中项下方一抹水彩
Component({
  data: {
    selected: 0,
    badge: 0,
    list: [
      { path: '/pages/index/index', text: '首页' },
      { path: '/pages/menu/menu', text: '点单' },
      { path: '/pages/orders/orders', text: '订单' },
      { path: '/pages/mine/mine', text: '我的' },
    ],
  },
  methods: {
    go(e) {
      const i = e.currentTarget.dataset.i;
      if (i === this.data.selected) return;
      wx.switchTab({ url: this.data.list[i].path });
    },
  },
});
