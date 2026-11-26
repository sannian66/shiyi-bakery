// 后台新单提醒（评审2-UI #14）：震动 + 可选提示音。提示音开关存本地（每台店员手机各自设置），默认开启。
const KEY = 'admin_alert_sound';
let audio = null;

function soundOn() {
  const v = wx.getStorageSync(KEY);
  return v === '' || v === undefined || v === null ? true : !!v;
}
function setSound(on) {
  wx.setStorageSync(KEY, !!on);
}

/** 提醒一次：震动、提示音（开启时）和 toast */
function ring(text = '有新订单') {
  if (wx.vibrateLong) wx.vibrateLong();
  if (soundOn() && wx.createInnerAudioContext) {
    try {
      if (!audio) {
        audio = wx.createInnerAudioContext({ useWebAudioImplement: false });
        audio.src = '/admin/sounds/new-order.wav';
      }
      audio.stop();
      audio.play();
    } catch (e) {
      console.error('order-alert sound', e); // 提示音失败不影响震动和提示
    }
  }
  wx.showToast({ title: text, icon: 'none' });
}

/** 待办总数（待出餐 + 待配送 + 待发货），用于判断是否来了新单 */
const pendingTotal = (d) => (d ? (d.pendingDinein || 0) + (d.pendingDelivery || 0) + (d.pendingShip || 0) : 0);

module.exports = { ring, soundOn, setSound, pendingTotal, KEY };
