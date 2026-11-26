const { money } = require('../../utils/util');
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
      // 与 util.money、fmt.wxs 同一格式（金额格式统一）
      this.setData({ text: money(v), originText: o > v ? money(o) : '' });
    },
  },
  data: { text: '0', originText: '' },
});
