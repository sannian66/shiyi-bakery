const privacy = require('../../utils/privacy');

Component({
  properties: { settings: { type: Object, value: {} }, show: { type: Boolean, value: false } },
  methods: {
    close() {
      this.triggerEvent('close');
    },
    call() {
      const s = this.data.settings || {};
      const phoneNumber = s.contactPhone || s.phone;
      if (!phoneNumber) return;
      // 拨号失败（非取消，如平板/模拟器）时复制号码兜底（评审3-UI P3-29）
      wx.makePhoneCall({
        phoneNumber,
        fail: (err) => {
          if (/cancel/.test((err && err.errMsg) || '')) return;
          this.copyPhone(phoneNumber);
        },
      });
    },
    copyPhone(phoneNumber) {
      wx.setClipboardData({
        data: phoneNumber,
        success: () => wx.showToast({ title: '没能拨号，号码已复制', icon: 'none' }),
        fail: (err) => privacy.explainFail(err, '复制号码'),
      });
    },
  },
});
