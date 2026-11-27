// P3-3 冷启动登录失败后的自动重试窗口里，app.ensureLogin() 直接返回上一次已失败（resolve 为 null）的 Promise：
// 页面以为登录完成，拿着 settings=null / mockPay=false 渲染；随后重试成功也不会通知页面，
// 首页两扇门在临时暂停时仍显示“营业”、测试模式横幅不出现，直到顾客切走再回来。用例通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const T = path.resolve(__dirname, '../../../tools/test');
const { harness } = require(path.join(T, 'mp-harness'));
const { render, findAll, hasClass } = require(path.join(T, 'wxml-render'));
const ROOT = path.resolve(__dirname, '../../../miniprogram');

/** 在 vm 里加载 app.js：wx.cloud 第一次登录回“网络超时”，之后正常；定时器手动触发 */
function loadApp() {
  const timers = [];
  let calls = 0;
  const wx = {
    cloud: {
      init() {},
      callFunction: () =>
        ++calls === 1
          ? Promise.reject(new Error('timeout'))
          : Promise.resolve({
              result: { ok: true, data: { isAdmin: false, mockPay: true, settings: { temporarilyClosed: true } } },
            }),
    },
    showToast() {},
    hideLoading() {},
    getAppBaseInfo: () => ({ SDKVersion: '3.7.9' }),
    loadFontFace: () => {},
    onNeedPrivacyAuthorization() {},
  };
  let def = null;
  const ctx = vm.createContext({
    wx,
    console: { ...console, error() {}, warn() {} },
    App: (d) => (def = d),
    setTimeout: (fn, ms) => timers.push({ fn, ms }) && timers.length,
    clearTimeout() {},
    Promise,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Error,
    RegExp,
    encodeURIComponent,
    decodeURIComponent,
  });
  const cache = {};
  const load = (file) => {
    if (cache[file]) return cache[file].exports;
    const mod = (cache[file] = { exports: {} });
    const fn = vm.runInContext('(function(require,module,exports){' + fs.readFileSync(file, 'utf8') + '\n})', ctx);
    fn((n) => load(path.resolve(path.dirname(file), n) + (n.endsWith('.js') ? '' : '.js')), mod, mod.exports);
    return mod.exports;
  };
  load(path.join(ROOT, 'app.js'));
  def.globalData = JSON.parse(JSON.stringify(def.globalData));
  return { app: def, timers, calls: () => calls };
}
const flush = () => new Promise((r) => setImmediate(r));

test('P3-3 重试窗口内 ensureLogin 立即以“未登录”结束，重试成功后页面拿不到新状态', async () => {
  const { app, timers, calls } = loadApp();
  app.onLaunch();
  await flush();
  await flush();
  assert.equal(calls(), 1);
  assert.equal(timers.length, 1, '已排了 1 秒后的自动重试');
  // 页面 onShow 此时调用 ensureLogin
  let resolvedWith = 'pending';
  app.ensureLogin().then((v) => (resolvedWith = v));
  await flush();
  assert.equal(resolvedWith, null, 'ensureLogin 没等重试，直接返回已失败的那次');
  assert.equal(app.globalData.settings, null);
  assert.equal(app.globalData.mockPay, false, '测试环境此刻横幅不显示');
  timers[0].fn(); // 1 秒后重试成功
  await flush();
  await flush();
  assert.equal(app.globalData.mockPay, true);
  assert.deepEqual(app.globalData.settings, { temporarilyClosed: true });
});

test('P3-3 后果：首页拿到 settings=null 后，重试成功（店铺临时暂停）也一直显示两扇门营业中', async () => {
  const h = harness();
  h.app.globalData.settings = null;
  h.app.ensureLogin = () => Promise.resolve(null); // 同上：重试窗口里立即返回
  h.api(async () => ({ groups: [], featured: [], heroProducts: [] }));
  const p = h.page('pages/index/index');
  p.onLoad();
  await p.onShow();
  h.app.globalData.settings = { temporarilyClosed: true, pauseReason: '今天卖完了' }; // 重试成功
  await h.advance(5000); // 首页每秒 tick 只用页面自己的 settings
  const root = render('pages/index/index.wxml', p.data);
  assert.equal(p.data.settings, null);
  assert.deepEqual([p.data.doors.dinein.open, p.data.doors.takeout.open], [true, true], '两扇门仍是营业状态');
  assert.equal(findAll(root, (n) => hasClass(n, 'door') && /暂停/.test(JSON.stringify(n))).length, 0);
});
