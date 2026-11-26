const privacy = require('./privacy');
const api = require('./api');
// 选图 → 压缩 → 上传到云存储，返回 fileID（cloud://...，可直接用作 <image src>）
function chooseImages(count = 9) {
  return new Promise((resolve, reject) => {
    wx.chooseMedia({
      count,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (r) => resolve(r.tempFiles.map((f) => f.tempFilePath)),
      // 隐私未同意 / 拒绝授权 / 打开失败给出提示；取消不提示（评审2-UI #9）。调用方收到 handled 后不再重复提示
      fail: (err) => {
        privacy.explainFail(err, '选择照片');
        reject(Object.assign(err || {}, { handled: true }));
      },
    });
  });
}

function compress(src, width = 1280, quality = 80) {
  return new Promise((resolve) => {
    wx.compressImage({
      src,
      quality,
      compressedWidth: width,
      success: (r) => resolve(r.tempFilePath),
      fail: () => resolve(src),
    });
  });
}

// 列表缩略图（评审2-UI #11）：商品/团购图另存一张 360px 宽的小图，路径约定为
//   原图 products/<名>_t.jpg  ↔  小图 products/<名>_t_s.jpg
// 前端由 fmt.wxs 的 f.thumb 按文件名推出小图，不需要新的后端字段；
// 只有小图先上传成功，原图才带 _t 标记，所以带标记的原图一定有小图，旧图照常用原图。
//
// 评审3 P2-4：不再由小程序直传云存储（存储规则已改为客户端不可写）。图片交给 api 云函数 uploadImage，
// 云函数校验店员身份、按文件头检查图片后由服务端上传，文件名与 _t/_t_s 标记也由服务端生成。
// 大文件用 wx.cloud.CDN 标记临时文件（基础库 2.12+），云函数收到临时 https 地址自行下载；不支持时退回 base64。
// 团购封面在列表里是整行宽（约 690rpx），360px 小图偏糊、原图又太大（第三轮 UI P2）：
// groups 目录另带一张 750px 中图 medium，服务端存 <名>_t_m.<ext>，小图和中图都成功时原图标记为 _tm（f.cover 取中图）；
// 中图失败只标 _t（列表退回小图），小图失败不标记（退回原图）。小图路径始终是 <名>_t_s.<ext>。
const THUMB_DIRS = ['products', 'groups'];
const THUMB_WIDTH = 360;
const COVER_DIRS = ['groups'];
const COVER_WIDTH = 750;

function filePayload(filePath) {
  if (wx.cloud && typeof wx.cloud.CDN === 'function') return wx.cloud.CDN({ type: 'filePath', filePath });
  return wx.getFileSystemManager().readFileSync(filePath, 'base64');
}

async function uploadImages(paths, dir = 'products') {
  const out = [];
  for (const p of paths) {
    const file = await compress(p);
    let thumb, medium;
    if (THUMB_DIRS.includes(dir)) {
      try {
        thumb = filePayload(await compress(p, THUMB_WIDTH, 70));
      } catch (e) {
        console.warn('thumb prepare', e && (e.errMsg || e.message)); // 小图准备失败不影响原图，列表退回原图
      }
      if (thumb && COVER_DIRS.includes(dir)) {
        try {
          medium = filePayload(await compress(p, COVER_WIDTH, 75));
        } catch (e) {
          console.warn('cover prepare', e && (e.errMsg || e.message)); // 中图准备失败：列表封面退回小图
        }
      }
    }
    try {
      const r = await api.call(
        'uploadImage',
        { dir, file: filePayload(file), ...(thumb ? { thumb } : {}), ...(medium ? { medium } : {}) },
        { silent: true },
      );
      out.push(r.fileID);
    } catch (e) {
      console.error('uploadImage', e);
      const reason = e && e.code && e.code !== 500 && e.message ? e.message : '';
      throw Object.assign(
        new Error(
          reason || (out.length ? `第 ${out.length + 1} 张图片上传失败，请重试` : '图片上传失败，请检查网络后重试'),
        ),
        { uploaded: out },
      );
    }
  }
  return out;
}

/** 用户取消选图不算失败，不弹提示 */
const isCancel = (e) => /cancel/i.test((e && (e.errMsg || e.message)) || '');
/** 上传失败统一提示（F17） */
function uploadFailed(e) {
  if (!isCancel(e) && !(e && e.handled))
    wx.showToast({ title: (e && e.message && !e.errMsg && e.message) || '图片上传失败，请重试', icon: 'none' });
}

module.exports = { chooseImages, uploadImages, isCancel, uploadFailed };
