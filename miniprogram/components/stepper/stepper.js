// 手绘圆圈 + / − 计数器。value=0 时只显示「+」
Component({
  properties: {
    value: { type: Number, value: 0 },
    max: { type: Number, value: 99 },
    min: { type: Number, value: 0 },
    disabled: { type: Boolean, value: false },
  },
  methods: {
    minus() {
      if (this.data.value > this.data.min) this.triggerEvent('change', { value: this.data.value - 1, delta: -1 });
    },
    plus() {
      if (this.data.disabled) return;
      if (this.data.value >= this.data.max) {
        wx.showToast({ title: '没有更多啦', icon: 'none' });
        return;
      }
      this.triggerEvent('change', { value: this.data.value + 1, delta: 1 });
    },
  },
});
