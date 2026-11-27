// 牛皮纸价签：<price value="{{1200}}" tag />  tag=吊牌样式，否则是纯手写价格
Component({
  properties: {
    value: { type: Number, value: 0 },
    origin: { type: Number, value: 0 }, // 划线原价
    tag: { type: Boolean, value: false },
    size: { type: String, value: 'md' }, // sm | md | lg
  },
  observers: {
    'value, origin'(v, o) {
      const fmt = (f) => {
        const y = (f || 0) / 100;
        return Number.isInteger(y) ? String(y) : y.toFixed(2).replace(/0$/, '');
      };
      this.setData({ text: fmt(v), originText: o > v ? fmt(o) : '' });
    },
  },
  data: { text: '0', originText: '' },
});
