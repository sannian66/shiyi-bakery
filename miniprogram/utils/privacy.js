// 隐私授权（评审2-UI #9）：接管 wx.onNeedPrivacyAuthorization，用自有弹窗（components/privacy-sheet）请顾客同意隐私保护指引，
// 并统一处理 choose* / 扫码 / 复制 / 存相册失败时的提示。
// 注意：注册监听后平台不再弹默认窗，所以调用隐私接口的页面都要放 <privacy-sheet />（tools/check-frontend.cjs 会检查）。

/** 触发授权的接口 → 给顾客看的用途 */
const PURPOSE = {
  chooseAddress: '选择收货地址',
  chooseLocation: '在地图上选择位置',
  chooseMedia: '选择照片',
  chooseImage: '选择照片',
  setClipboardData: '复制内容',
  saveImageToPhotosAlbum: '保存图片到相册',
  scanCode: '扫码',
};
const sheets = []; // 已挂载的弹窗组件：{ owner, active, open(purpose) }
let pending = null;

function purposeOf(eventInfo) {
  return PURPOSE[(eventInfo && eventInfo.referrer) || ''] || '使用这项功能';
}

/** 回复平台：agree 时必须带同意按钮的 id */
function settle(result) {
  const p = pending;
  pending = null;
  if (p) p.resolve(result);
}
function agree(buttonId) {
  settle({ buttonId, event: 'agree' });
}
function disagree() {
  settle({ event: 'disagree' });
}

function handleNeed(resolve, eventInfo) {
  if (pending) disagree(); // 上一个请求还没回复：按不同意结束，避免卡住
  pending = { resolve, eventInfo };
  const sheet = sheets
    .slice()
    .reverse()
    .find((s) => s.active);
  if (sheet) return sheet.open(purposeOf(eventInfo));
  // 兜底：当前页没有弹窗组件（不应出现），说明原因并引导查看指引
  wx.showModal({
    title: '需要你同意隐私保护指引',
    content: '为了' + purposeOf(eventInfo) + '，需要先同意《隐私保护指引》。请回到结算或“我的”页再试一次。',
    confirmText: '查看指引',
    success: (r) => {
      if (r.confirm && wx.openPrivacyContract) wx.openPrivacyContract({});
    },
  });
  disagree();
}

function init() {
  if (typeof wx.onNeedPrivacyAuthorization === 'function') wx.onNeedPrivacyAuthorization(handleNeed);
}

function register(sheet) {
  sheets.push(sheet);
}
function unregister(sheet) {
  const i = sheets.indexOf(sheet);
  if (i >= 0) sheets.splice(i, 1);
  if (sheet.showing) disagree();
}

/**
 * 隐私接口失败时给出可理解的提示。what：动作说明，如“选择收货地址”。
 * 返回 true 表示已提示（或是用户主动取消，无需提示）。
 */
function explainFail(err, what) {
  const msg = String((err && err.errMsg) || '');
  const errno = err && err.errno;
  if (/cancel/i.test(msg)) return true; // 顾客自己取消
  if (errno === 104 || errno === 112 || /privacy/i.test(msg)) {
    wx.showModal({
      title: '还没同意隐私保护指引',
      content: '同意《隐私保护指引》后才能' + what + '，再点一次即可重新选择。',
      showCancel: false,
      confirmText: '知道了',
    });
    return true;
  }
  if (/auth deny|auth denied|authorize|permission|scope/i.test(msg)) {
    wx.showModal({
      title: '需要授权才能' + what,
      content: '之前拒绝了授权，可以在设置里重新打开。',
      confirmText: '去设置',
      success: (r) => {
        if (r.confirm) wx.openSetting();
      },
    });
    return true;
  }
  wx.showToast({ title: '没能' + what + '，请重试', icon: 'none' });
  return true;
}

module.exports = {
  init,
  register,
  unregister,
  agree,
  disagree,
  explainFail,
  purposeOf,
  PURPOSE,
  _handleNeed: handleNeed,
};
