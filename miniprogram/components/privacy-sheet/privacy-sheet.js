// 自有隐私弹窗（评审2-UI #9）：由 utils/privacy 在 wx.onNeedPrivacyAuthorization 时打开。
const privacy = require('../../utils/privacy');

Component({
  options: { addGlobalClass: true }, // 用 app.wxss 的 .btn 等通用样式
  data: { show: false, purpose: '' },
  lifetimes: {
    attached() {
      this.entry = { owner: this, active: true, showing: false, open: (purpose) => this.open(purpose) };
      privacy.register(this.entry);
    },
    detached() {
      privacy.unregister(this.entry);
    },
  },
  pageLifetimes: {
    show() {
      if (this.entry) this.entry.active = true;
    },
    hide() {
      if (this.entry) this.entry.active = false;
    },
  },
  methods: {
    open(purpose) {
      this.entry.showing = true;
      this.setData({ show: true, purpose });
    },
    finish() {
      this.entry.showing = false;
      this.setData({ show: false });
    },
    openContract() {
      if (wx.openPrivacyContract) wx.openPrivacyContract({});
    },
    onAgree() {
      this.finish();
      privacy.agree('privacy-agree');
    },
    onDisagree() {
      this.finish();
      privacy.disagree();
    },
  },
});
