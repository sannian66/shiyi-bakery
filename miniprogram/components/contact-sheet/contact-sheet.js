Component({
  properties: { settings: { type: Object, value: {} }, show: { type: Boolean, value: false } },
  methods: {
    close() {
      this.triggerEvent('close');
    },
    call() {
      const s = this.data.settings || {};
      const phoneNumber = s.contactPhone || s.phone;
      if (phoneNumber) wx.makePhoneCall({ phoneNumber });
    },
  },
});
