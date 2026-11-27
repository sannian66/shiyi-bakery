// 图片代传（评审3 P2-4）：店员在后台选的图不再由小程序直传云存储，而是交给 api 云函数（入口已校验 users.role==='admin'）
// 检查后由服务端 cloud.uploadFile 写入。服务端上传的文件不归属任何微信号，配合存储规则 write:false：
// 顾客不能往云存储传任何东西，被移除的店员也不能用原 cloudPath 覆盖自己当初传的商品图。
// 只依赖 common，不依赖业务模块。
const https = require('https');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const { cloud, bad, now, logError } = require('./common');

const UPLOAD_DIRS = ['products', 'groups', 'shop']; // 商品图、团购图文、店铺（店招/二维码/品牌故事）
const THUMB_DIRS = ['products', 'groups']; // 列表小图：原图 <名>_t.<ext> ↔ 小图 <名>_t_s.<ext>（前端 fmt.thumb 按文件名推出）
const COVER_DIRS = ['groups']; // 团购整行封面中图（第三轮 UI P2）：原图 <名>_tm.<ext> ↔ 中图 <名>_t_m.<ext>（fmt.cover）
const MAX_BYTES = 3 * 1024 * 1024; // 前端已压到 1280px，正常远小于此
const FETCH_TIMEOUT_MS = 8000;

/** 按文件头判断图片类型，不信客户端给的扩展名。 */
function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (/^GIF8[79]a$/.test(buf.slice(0, 6).toString('latin1'))) return 'gif';
  return '';
}

// 评审4 P3-6（防 SSRF）：服务端只下载 wx.cloud.CDN 临时文件所在的腾讯域名，不再请求店员传来的任意 https 地址。
// 规则：https、默认 443 端口、不带账号密码、主机名不是 IP 字面量且以下列后缀结尾；DNS 解析结果是内网/回环/链路本地地址也拒绝（防解析到内网）。
// 如果真机上临时 CDN 换了域名导致传图失败，把新域名后缀加到这里（只加腾讯/微信自己的域名）。
// 评审5 P3-8：收窄到 wx.cloud.CDN 临时文件域名（*.vweixinf.tc.qq.com），以及“本环境”的云存储下载域名
// （*.tcb.qcloud.la 且主机名含当前云环境 ID）；任何人都能开的 *.myqcloud.com / *.tencentcos.cn 桶域名与泛 *.qq.com 不再放行。
const CDN_HOST_SUFFIXES = ['.vweixinf.tc.qq.com'];
const ENV_STORAGE_SUFFIX = '.tcb.qcloud.la';
const currentEnv = () => {
  try {
    return String(cloud.getWXContext().ENV || '').toLowerCase();
  } catch (_) {
    return '';
  }
};
const envStorageHost = (host) => {
  const env = currentEnv();
  return (
    !!env &&
    host.endsWith(ENV_STORAGE_SUFFIX) &&
    host.slice(0, -ENV_STORAGE_SUFFIX.length).split(/[.-]/).join('-').includes(env.replace(/\./g, '-'))
  );
};
/** 返回规范化后的地址；不合规返回空串。 */
function allowedRemote(value) {
  let u;
  try {
    u = new URL(String(value));
  } catch (_) {
    return '';
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return '';
  const host = u.hostname.toLowerCase();
  if (!host || net.isIP(host) || host.startsWith('[')) return '';
  return CDN_HOST_SUFFIXES.some((s) => host.endsWith(s)) || envStorageHost(host) ? u.href : '';
}
/**
 * 内网、回环、链路本地、运营商 NAT、组播等不可作为下载目标的地址（按网段表判断）。
 * 评审5 P3-8：另加腾讯云内部常用段 9/11/30.0.0.0/8 与 IPv6 NAT64 前缀 64:ff9b::/96。
 */
const PRIVATE_V4 = [
  [0, 0, 255],
  [9, 0, 255],
  [10, 0, 255],
  [11, 0, 255],
  [30, 0, 255],
  [100, 64, 127],
  [127, 0, 255],
  [169, 254, 254],
  [172, 16, 31],
  [192, 168, 168],
  [198, 18, 19],
];
const PRIVATE_V6 = [/^::1?$/, /^f[cd]/, /^fe[89ab]/, /^ff/, /^64:ff9b:/];
function privateAddress(ip) {
  const v = String(ip || '')
    .toLowerCase()
    .replace(/^::ffff:/, '');
  if (net.isIPv4(v)) {
    const [a, b] = v.split('.').map(Number);
    return a >= 224 || PRIVATE_V4.some(([x, lo, hi]) => a === x && b >= lo && b <= hi);
  }
  if (net.isIPv6(v)) return PRIVATE_V6.some((re) => re.test(v));
  return true;
}
/** https.get 的 lookup：解析到内网地址时报错，不发起连接（兼容 Node16 单地址与 Node20+ all:true 两种回调形态）。 */
function safeLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    const list = Array.isArray(address) ? address : [{ address, family }];
    if (!list.length || list.some((x) => privateAddress(x.address))) return callback(new Error('图片地址不可访问'));
    return callback(null, address, family);
  });
}

/**
 * 小程序端用 wx.cloud.CDN 标记临时文件，云函数收到的是临时 CDN 的 https 地址：只取 https、不跟随跳转、
 * 限时（总时长与空闲各 FETCH_TIMEOUT_MS）限大小（超限同时销毁请求和响应并立即 reject，不挂到云函数超时）。
 */
function fetchRemote(url) {
  return new Promise((resolve, reject) => {
    let done = false;
    let total = null;
    let res0 = null;
    const finish = (fn, v) => {
      if (!done) {
        done = true;
        clearTimeout(total);
        fn(v);
      }
    };
    const req = https.get(url, { lookup: safeLookup }, (res) => {
      res0 = res;
      if (res.statusCode !== 200) {
        res.resume();
        return finish(reject, new Error('图片读取失败（' + res.statusCode + '）'));
      }
      const chunks = [];
      let length = 0;
      res.on('data', (part) => {
        length += part.length;
        if (length > MAX_BYTES) {
          res.destroy();
          req.destroy();
          finish(reject, new Error('图片太大'));
        } else chunks.push(part);
      });
      res.on('end', () => finish(resolve, Buffer.concat(chunks)));
      res.on('error', (e) => finish(reject, e));
    });
    // 评审6-code P3-2：setTimeout 只是套接字空闲超时，慢速吐数据可以拖到云函数超时；另设总时长计时器，结束时清掉。
    total = setTimeout(() => {
      if (res0 && typeof res0.destroy === 'function') res0.destroy();
      req.destroy();
      finish(reject, new Error('图片读取超时'));
    }, FETCH_TIMEOUT_MS);
    req.setTimeout(FETCH_TIMEOUT_MS, () => {
      req.destroy();
      finish(reject, new Error('图片读取超时'));
    });
    req.on('error', (e) => finish(reject, e));
  });
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** 取图片内容：临时 CDN 地址（正式路径）或 base64（基础库不支持 CDN 时的兜底、测试用）。 */
async function readImage(value) {
  if (typeof value !== 'string' || !value) bad('请选择要上传的图片');
  let buf;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    const url = allowedRemote(value);
    if (!url) bad('图片地址不对：只接受小程序上传的临时文件');
    try {
      buf = await module.exports.fetchRemote(url);
    } catch (e) {
      bad(/太大/.test(e.message) ? '图片太大，请换一张' : '图片读取失败，请重试');
    }
  } else {
    const raw = value.replace(/^data:image\/\w+;base64,/, '');
    if (raw.length > Math.ceil(MAX_BYTES / 3) * 4 || !BASE64.test(raw)) bad('图片太大或格式不对，请换一张');
    buf = Buffer.from(raw, 'base64');
  }
  if (buf.length > MAX_BYTES) bad('图片太大，请换一张');
  const type = sniff(buf);
  if (!type) bad('只支持 JPG、PNG、WEBP、GIF 图片');
  return { buf, type };
}

/**
 * 店员上传一张图（入口 ADMIN 已校验店员身份）。dir 只认白名单目录；文件名由服务端生成。
 * 带小图时先传小图，成功且类型与原图一致才给原图加 _t 标记（与原前端直传的约定相同：带标记的原图一定有小图）。
 * 团购图另带中图 medium：小图成功后再传中图 _t_m，成功且类型一致时原图标记为 _tm；中图失败只标 _t（列表退回小图）。
 */
async function uploadImage(operator, { dir, file, thumb, medium } = {}) {
  if (!UPLOAD_DIRS.includes(dir)) bad('图片目录不对');
  const main = await readImage(file);
  const base = dir + '/' + now() + '-' + crypto.randomBytes(4).toString('hex');
  let marked = false,
    thumbFileID = '',
    mediumFileID = '';
  if (THUMB_DIRS.includes(dir) && thumb) {
    try {
      const small = await readImage(thumb);
      if (small.type === main.type) {
        thumbFileID = (await cloud.uploadFile({ cloudPath: base + '_t_s.' + main.type, fileContent: small.buf }))
          .fileID;
        marked = !!thumbFileID;
      }
    } catch (e) {
      await logError('upload', base, e, { action: 'uploadImage:thumb', dir, operator: String(operator || '') }); // 小图失败不影响原图，列表退回原图
    }
  }
  if (marked && COVER_DIRS.includes(dir) && medium) {
    try {
      const mid = await readImage(medium);
      if (mid.type === main.type)
        mediumFileID =
          (await cloud.uploadFile({ cloudPath: base + '_t_m.' + main.type, fileContent: mid.buf })).fileID || '';
    } catch (e) {
      await logError('upload', base, e, { action: 'uploadImage:medium', dir, operator: String(operator || '') }); // 中图失败：列表封面退回小图
    }
  }
  const mark = mediumFileID ? '_tm' : marked ? '_t' : '';
  let up;
  try {
    up = await cloud.uploadFile({ cloudPath: base + mark + '.' + main.type, fileContent: main.buf });
  } catch (e) {
    await logError('upload', base, e, { action: 'uploadImage', dir, operator: String(operator || '') });
    bad('图片上传失败，请重试');
  }
  if (!up || !up.fileID) bad('图片上传失败，请重试');
  return { fileID: up.fileID, thumbFileID, mediumFileID };
}

module.exports = {
  FETCH_TIMEOUT_MS,
  UPLOAD_DIRS,
  THUMB_DIRS,
  COVER_DIRS,
  MAX_BYTES,
  CDN_HOST_SUFFIXES,
  sniff,
  allowedRemote,
  privateAddress,
  safeLookup,
  fetchRemote,
  readImage,
  uploadImage,
};
