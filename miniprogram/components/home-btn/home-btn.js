// 回首页按钮：贴在屏幕左边的一枚小书签，放在所有「不带底栏」的页面上（底栏页面本身就有「首页」）
Component({
  methods: {
    go() {
      wx.switchTab({ url: '/pages/index/index' });
    },
  },
});
