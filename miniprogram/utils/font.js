// 手写字体（龙藏体子集）全局加载（评审2-UI #10）
// 以前 360KB 的 base64 字体内联在 app.wxss，每个页面 WebView 都要解析一遍；现在启动时只加载一次、全局生效。
// 来源优先级：config.HAND_FONT_URL（店主把 woff 字体传到云存储/CDN 后填的 https 地址，基础库 2.10+ 都能用）
//           → 包内 Data URL（styles/hand-font.js，基础库 3.7.9 起支持）。
// 加载前、加载失败或基础库太旧时，.hand/.num 按样式里的「Kaiti SC / STKaiti」楷体（iOS）或「Noto Serif CJK SC / Source Han Serif SC」衬线（Android）回退，页面照常可用。
const FAMILY = 'ShiyiHand';
const DATA_URL_MIN = '3.7.9';

function versionAtLeast(v, min) {
  const a = String(v || '0')
      .split('.')
      .map(Number),
    b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  }
  return true;
}

function sdkVersion() {
  try {
    const info = wx.getAppBaseInfo ? wx.getAppBaseInfo() : wx.getSystemInfoSync();
    return info.SDKVersion;
  } catch (e) {
    return '0';
  }
}

function sources(config) {
  const out = [];
  const url = config && config.HAND_FONT_URL;
  if (url && /^https:\/\//.test(url)) out.push(url);
  if (versionAtLeast(sdkVersion(), DATA_URL_MIN)) out.push('local');
  return out;
}

/** 依次尝试各来源，成功一个就停；全部失败只记录，不打扰顾客。返回 Promise<来源|''> */
function loadHandFont(config) {
  if (!wx.loadFontFace) return Promise.resolve('');
  const list = sources(config);
  const tryAt = (i) => {
    if (i >= list.length) return Promise.resolve('');
    const src = list[i] === 'local' ? require('../styles/hand-font') : list[i];
    return new Promise((resolve) => {
      wx.loadFontFace({
        global: true,
        family: FAMILY,
        source: `url("${src}")`,
        scopes: ['webview'],
        success: () => resolve(list[i]),
        fail: (err) => {
          console.warn('loadFontFace', list[i] === 'local' ? 'local' : list[i], err && (err.status || err.errMsg));
          resolve(tryAt(i + 1));
        },
      });
    });
  };
  return tryAt(0);
}

module.exports = { loadHandFont, versionAtLeast, FAMILY };
