const privacy = require('./privacy');
// 选图 → 压缩 → 上传到云存储，返回 fileID（cloud://...，可直接用作 <image src>）
function chooseImages(count = 9) {
  return new Promise((resolve, reject) => {
    wx.chooseMedia({
      count, mediaType: ['image'], sourceType: ['album', 'camera'], sizeType: ['compressed'],
      success: (r) => resolve(r.tempFiles.map((f) => f.tempFilePath)),
      // 隐私未同意 / 拒绝授权 / 打开失败给出提示；取消不提示（评审2-UI #9）。调用方收到 handled 后不再重复提示
      fail: (err) => { privacy.explainFail(err, '选择照片'); reject(Object.assign(err || {}, { handled: true })); },
    });
  });
}

function compress(src) {
  return new Promise((resolve) => {
    wx.compressImage({ src, quality: 80, compressedWidth: 1280, success: (r) => resolve(r.tempFilePath), fail: () => resolve(src) });
  });
}

async function uploadImages(paths, dir = 'products') {
  const out = [];
  for (const p of paths) {
    const file = await compress(p);
    const ext = (file.match(/\.(\w+)$/) || [, 'jpg'])[1];
    const cloudPath = `${dir}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    try {
      const r = await wx.cloud.uploadFile({ cloudPath, filePath: file });
      out.push(r.fileID);
    } catch (e) {
      console.error('uploadFile', e);
      throw Object.assign(new Error(out.length ? `第 ${out.length + 1} 张图片上传失败，请重试` : '图片上传失败，请检查网络后重试'), { uploaded: out });
    }
  }
  return out;
}

/** 用户取消选图不算失败，不弹提示 */
const isCancel = (e) => /cancel/i.test((e && (e.errMsg || e.message)) || '');
/** 上传失败统一提示（F17） */
function uploadFailed(e) { if (!isCancel(e) && !(e && e.handled)) wx.showToast({ title: (e && e.message && !e.errMsg && e.message) || '图片上传失败，请重试', icon: 'none' }); }

module.exports = { chooseImages, uploadImages, isCancel, uploadFailed };
