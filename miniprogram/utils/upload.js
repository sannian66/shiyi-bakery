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

function compress(src, width = 1280, quality = 80) {
  return new Promise((resolve) => {
    wx.compressImage({ src, quality, compressedWidth: width, success: (r) => resolve(r.tempFilePath), fail: () => resolve(src) });
  });
}

// 列表缩略图（评审2-UI #11）：商品/团购图另存一张 360px 宽的小图，路径约定为
//   原图 products/<名>_t.jpg  ↔  小图 products/<名>_t_s.jpg
// 前端由 fmt.wxs 的 f.thumb 按文件名推出小图，不需要新的后端字段；
// 只有小图先上传成功，原图才带 _t 标记，所以带标记的原图一定有小图，旧图照常用原图。
// 团购封面在列表里是整行宽（约 690rpx），360px 小图偏糊、原图又太大（第三轮 UI P2）：
// groups 目录再存一张 750px 中图 <名>_t_m.jpg，两张都成功时原图标记为 _tm（f.cover 取中图）；
// 中图失败只标 _t（列表退回小图），小图失败不标记（退回原图）。小图路径始终是 <名>_t_s.jpg。
const THUMB_DIRS = ['products', 'groups'];
const THUMB_WIDTH = 360;
const COVER_DIRS = ['groups'];
const COVER_WIDTH = 750;

async function uploadOne(file, cloudPath) {
  const r = await wx.cloud.uploadFile({ cloudPath, filePath: file });
  return r.fileID;
}

async function uploadImages(paths, dir = 'products') {
  const out = [];
  for (const p of paths) {
    const file = await compress(p);
    const ext = (file.match(/\.(\w+)$/) || [, 'jpg'])[1];
    const base = `${dir}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let mark = '';
    if (THUMB_DIRS.includes(dir)) {
      try {
        const small = await compress(p, THUMB_WIDTH, 70);
        await uploadOne(small, `${base}_t_s.${ext}`);
        mark = '_t';
      } catch (e) {
        console.warn('thumb upload', e && (e.errMsg || e.message)); // 小图失败不影响上传原图，列表退回原图
      }
      if (mark && COVER_DIRS.includes(dir)) {
        try {
          const medium = await compress(p, COVER_WIDTH, 75);
          await uploadOne(medium, `${base}_t_m.${ext}`);
          mark = '_tm';
        } catch (e) {
          console.warn('cover upload', e && (e.errMsg || e.message)); // 中图失败：列表封面退回小图
        }
      }
    }
    try {
      out.push(await uploadOne(file, `${base}${mark}.${ext}`));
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
