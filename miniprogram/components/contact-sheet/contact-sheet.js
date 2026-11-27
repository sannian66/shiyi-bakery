const { dial } = require('../../utils/util');

Component({
  properties: { settings: { type: Object, value: {} }, show: { type: Boolean, value: false } },
  methods: {
    close() {
      this.triggerEvent('close');
    },
    call() {
      const s = this.data.settings || {};
      const phoneNumber = s.contactPhone || s.phone;
      // 拨号失败（非取消，如平板/模拟器）时复制号码兜底（评审3-UI P3-29；评审5-UI P3-6 抽成 util.dial 三处共用）
      dial(phoneNumber);
    },
  },
});
