// 评审3 P2-4：图片经 api 云函数 uploadImage 代传——只有店员能传、只认白名单目录、按文件头校验、限大小，服务端生成文件名。
const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('https');
const { EventEmitter } = require('events');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const media = require('../../cloudfunctions/api/lib/media');
const { C } = require('../../cloudfunctions/api/lib/common');

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(60, 2)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(40)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40)]);
const b64 = (buf) => buf.toString('base64');
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (action, p = {}) => api.main({ action, ...p }, {});
const uploads = () => mock.__state.uploadCalls.map((u) => u.cloudPath);
const originalError = console.error;
test.beforeEach(async () => {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  console.error = () => {};
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  await C('users')
    .doc('staff')
    .set({ data: { role: 'admin', createdAt: 2 } });
  await C('users')
    .doc('cust')
    .set({ data: { role: 'customer', createdAt: 3 } });
  await C('counters')
    .doc('timer')
    .set({ data: { at: Date.now() } });
});
test.afterEach(() => {
  console.error = originalError;
});

test('顾客、被移除的店员、匿名都不能传图；店员可以', async () => {
  as('cust');
  const c = await call('uploadImage', { dir: 'products', file: b64(JPG) });
  assert.equal(c.code, 403);
  assert.match(c.msg, /没有管理权限/);
  as('');
  assert.equal((await call('uploadImage', { dir: 'products', file: b64(JPG) })).code, 401);
  // 店员被移除后仍是普通微信用户：再传图 403，也没有直传云存储的写权限（规则 write:false，见 security-rules.test.js）
  as('boss');
  assert.equal((await call('removeStaff', { id: 'staff' })).ok, true);
  as('staff');
  assert.equal((await call('uploadImage', { dir: 'products', file: b64(JPG) })).code, 403);
  assert.deepEqual(uploads(), [], '被拒绝的调用不产生任何上传');
  as('boss');
  const r = await call('uploadImage', { dir: 'shop', file: b64(PNG), ext: 'exe' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(
    r.data.fileID,
    /^cloud:\/\/shop\/\d+-[0-9a-f]{8}\.png$/,
    '文件名与扩展名由服务端按文件头生成，不信客户端 ext',
  );
});

test('商品/团购图带小图：先传 _t_s 小图再传 _t 原图；店铺图不带小图；小图失败或类型不一致原图不加标记', async () => {
  as('staff');
  let r = (await call('uploadImage', { dir: 'products', file: b64(JPG), thumb: b64(JPG) })).data;
  assert.deepEqual(
    uploads().map((p) => p.replace(/\d+-[0-9a-f]{8}/, 'X')),
    ['products/X_t_s.jpg', 'products/X_t.jpg'],
  );
  assert.equal(r.thumbFileID, r.fileID.replace(/_t\.jpg$/, '_t_s.jpg'), '前端按文件名推出的小图就是服务端传的小图');
  mock.__state.uploadCalls = [];
  r = (await call('uploadImage', { dir: 'shop', file: b64(JPG), thumb: b64(JPG) })).data;
  assert.equal(uploads().length, 1);
  assert.equal(r.thumbFileID, '');
  assert.doesNotMatch(r.fileID, /_t\./);
  // 小图类型与原图不一致：不传小图
  mock.__state.uploadCalls = [];
  r = (await call('uploadImage', { dir: 'groups', file: b64(JPG), thumb: b64(PNG) })).data;
  assert.equal(uploads().length, 1);
  assert.doesNotMatch(r.fileID, /_t\./);
  // 小图上传失败：记 errors，原图照传不加标记
  mock.__state.uploadCalls = [];
  mock.__state.uploadHook = (p) => (/_t_s\./.test(p) ? new Error('cos busy') : null);
  r = (await call('uploadImage', { dir: 'groups', file: b64(JPG), thumb: b64(JPG) })).data;
  assert.doesNotMatch(r.fileID, /_t\./);
  const errs = Object.values(mock.__store().errors || {}).filter((e) => e.scope === 'upload');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].action, 'uploadImage:thumb');
  // 小图不是图片：同样忽略小图
  mock.__state.uploadHook = null;
  mock.__state.uploadCalls = [];
  r = (await call('uploadImage', { dir: 'groups', file: b64(JPG), thumb: b64(Buffer.from('not an image at all')) }))
    .data;
  assert.equal(uploads().length, 1);
});

test('团购图带中图（第三轮 UI P2 × 评审3 P2-4）：小图、中图都成功原图标 _tm；中图失败只标 _t；商品图忽略中图', async () => {
  as('staff');
  mock.__state.uploadCalls = [];
  let r = (await call('uploadImage', { dir: 'groups', file: b64(JPG), thumb: b64(JPG), medium: b64(JPG) })).data;
  assert.deepEqual(
    uploads().map((p) => p.replace(/\d+-[0-9a-f]{8}/, 'X')),
    ['groups/X_t_s.jpg', 'groups/X_t_m.jpg', 'groups/X_tm.jpg'],
  );
  assert.equal(r.mediumFileID, r.fileID.replace(/_tm\.jpg$/, '_t_m.jpg'));
  mock.__state.uploadCalls = [];
  mock.__state.uploadHook = (p) => (/_t_m\./.test(p) ? new Error('cos busy') : null);
  r = (await call('uploadImage', { dir: 'groups', file: b64(JPG), thumb: b64(JPG), medium: b64(JPG) })).data;
  assert.match(r.fileID, /_t\.jpg$/);
  assert.equal(r.mediumFileID, '');
  mock.__state.uploadHook = null;
  mock.__state.uploadCalls = [];
  r = (await call('uploadImage', { dir: 'products', file: b64(JPG), thumb: b64(JPG), medium: b64(JPG) })).data;
  assert.equal(uploads().length, 2);
  assert.match(r.fileID, /_t\.jpg$/);
  // 没有小图时不传中图
  mock.__state.uploadCalls = [];
  r = (await call('uploadImage', { dir: 'groups', file: b64(JPG), medium: b64(JPG) })).data;
  assert.equal(uploads().length, 1);
  assert.doesNotMatch(r.fileID, /_t/);
});

test('目录白名单、文件头校验、大小上限、非字符串参数都返回 400，不上传', async () => {
  as('staff');
  const cases = [
    [{ dir: '../users', file: b64(JPG) }, /目录不对/],
    [{ dir: 'qrcodes', file: b64(JPG) }, /目录不对/],
    [{ dir: 'products' }, /请选择/],
    [{ dir: 'products', file: { type: 'Buffer', data: [1, 2] } }, /请选择/],
    [{ dir: 'products', file: b64(Buffer.from('<svg onload=alert(1)></svg>          ')) }, /只支持/],
    [{ dir: 'products', file: 'not*base64!' }, /格式不对/],
    [{ dir: 'products', file: 'A'.repeat(Math.ceil(media.MAX_BYTES / 3) * 4 + 4) }, /太大/],
    [{ dir: 'products', file: b64(Buffer.alloc(4)) }, /只支持/],
  ];
  for (const [p, re] of cases) {
    const r = await call('uploadImage', p);
    assert.equal(r.ok, false, JSON.stringify(p).slice(0, 60));
    assert.equal(r.code, 400);
    assert.match(r.msg, re);
  }
  assert.deepEqual(uploads(), []);
  for (const [buf, type] of [
    [JPG, 'jpg'],
    [PNG, 'png'],
    [WEBP, 'webp'],
    [GIF, 'gif'],
  ])
    assert.equal(media.sniff(buf), type);
  assert.equal(media.sniff('x'), '');
  // data: 前缀的 base64 也接受
  assert.equal((await call('uploadImage', { dir: 'shop', file: 'data:image/png;base64,' + b64(PNG) })).ok, true);
});

test('原图上传失败：返回“图片上传失败”，写 errors（scope=upload）', async () => {
  as('staff');
  mock.__state.uploadHook = () => new Error('cos down');
  const r = await call('uploadImage', { dir: 'shop', file: b64(JPG) });
  assert.equal(r.code, 400);
  assert.match(r.msg, /上传失败/);
  const errs = Object.values(mock.__store().errors || {}).filter((e) => e.scope === 'upload');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].action, 'uploadImage');
  assert.match(errs[0].msg, /cos down/);
});

// ---------- 临时 CDN 地址下载（wx.cloud.CDN） ----------
function fakeGet(plan) {
  const real = https.get;
  https.get = (url, opts, cb) => {
    if (typeof opts === 'function') cb = opts;
    plan.opts = opts;
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => {
      req.destroyed = true;
    };
    req.setTimeout = (ms, fn) => {
      if (plan.timeout) setImmediate(fn);
    };
    setImmediate(() => {
      if (plan.error) return req.emit('error', new Error('ECONNRESET'));
      if (plan.timeout) return;
      const res = new EventEmitter();
      res.statusCode = plan.status || 200;
      res.resume = () => {};
      res.destroy = () => {
        res.destroyed = true;
      };
      cb(res);
      for (const chunk of plan.chunks || []) {
        if (res.destroyed) break;
        res.emit('data', chunk);
      }
      if (!res.destroyed) res.emit('end');
      plan.res = res;
      plan.req = req;
    });
    plan.url = url;
    return req;
  };
  return () => {
    https.get = real;
  };
}

test('临时 CDN https 地址：下载后校验；非 200、超时、网络错误、超过上限都拒绝且不挂起', async () => {
  as('staff');
  let plan = { chunks: [JPG.slice(0, 10), JPG.slice(10)] };
  let restore = fakeGet(plan);
  try {
    const r = await call('uploadImage', { dir: 'products', file: 'https://tmp.vweixinf.tc.qq.com/a.jpg' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(plan.url, 'https://tmp.vweixinf.tc.qq.com/a.jpg');
  } finally {
    restore();
  }
  for (const [p, re] of [
    [{ status: 404 }, /读取失败/],
    [{ error: true }, /读取失败/],
    [{ timeout: true }, /读取失败/],
  ]) {
    restore = fakeGet(p);
    try {
      const r = await call('uploadImage', { dir: 'products', file: 'https://tmp.vweixinf.tc.qq.com/b.jpg' });
      assert.equal(r.code, 400);
      assert.match(r.msg, re);
    } finally {
      restore();
    }
  }
  // 超过上限：同时销毁请求和响应，立即拒绝
  const big = Buffer.alloc(1024 * 1024, 7);
  plan = { chunks: [JPG, big, big, big, big] };
  restore = fakeGet(plan);
  try {
    const r = await call('uploadImage', { dir: 'products', file: 'https://tmp.vweixinf.tc.qq.com/c.jpg' });
    assert.equal(r.code, 400);
    assert.match(r.msg, /太大/);
    assert.equal(plan.res.destroyed, true);
    assert.equal(plan.req.destroyed, true);
  } finally {
    restore();
  }
  // http（非 https）与外站地址不下载（评审4 P3-6）
  assert.match(
    (await call('uploadImage', { dir: 'products', file: 'http://evil.test/x.jpg' })).msg,
    /只接受小程序上传的临时文件/,
  );
});
