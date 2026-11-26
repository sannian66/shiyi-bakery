// 小程序页面的最小 Node 模拟环境（评审4-UI 回归测试用）：在 vm 里加载页面 JS，
// 替换 wx / getApp / Page / Component，api.call 由用例注入；时钟与定时器可控（advance 推进时间）。
// 只模拟逻辑层，不渲染 WXML；真机效果仍需在微信开发者工具里看。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../../miniprogram');
const clone = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function harness(opts = {}) {
  const storage = new Map();
  const events = [];
  const calls = [];
  const cache = new Map();
  const timers = new Map();
  let seq = 0;
  let clock = opts.now || Date.UTC(2026, 10, 26, 2, 0, 0);
  let apiFn = async () => ({});
  let registered = null;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(clock);
    }
    static now() {
      return clock;
    }
  }
  const app = {
    globalData: { settings: {}, isAdmin: true, isOwner: true, tmplIds: {} },
    ensureLogin: () => Promise.resolve(),
    login: async () => ({ isOwner: true }),
  };
  const wx = {
    getStorageSync: (k) => (storage.has(k) ? clone(storage.get(k)) : ''),
    setStorageSync: (k, v) => storage.set(k, clone(v)),
    removeStorageSync: (k) => storage.delete(k),
    showToast: (r) => events.push(['toast', r.title]),
    showModal: (r) => r.success && r.success({ confirm: true, content: r.content || '' }),
    showLoading() {},
    hideLoading() {},
    stopPullDownRefresh() {},
    vibrateLong() {},
    vibrateShort() {},
    requestPayment: (r) => r.success({ errMsg: 'requestPayment:ok' }),
    navigateTo: (r) => events.push(['navigate', r.url]),
    redirectTo: (r) => events.push(['redirect', r.url]),
    switchTab: (r) => events.push(['tab', r.url]),
    navigateBack: () => events.push(['back']),
    setNavigationBarTitle() {},
    nextTick: (fn) => fn && fn(),
    getWindowInfo: () => ({ statusBarHeight: 20, windowWidth: 375 }),
    createInnerAudioContext: () => ({ play() {}, stop() {}, destroy() {}, onError() {} }),
    cloud: {
      callFunction: ({ data }) => {
        const { action, ...params } = data;
        calls.push({ action, params: clone(params) });
        return Promise.resolve(apiFn(action, params)).then(
          (d) => ({ result: { ok: true, data: d } }),
          (e) => ({ result: { ok: false, msg: e.message, code: e.code || 400 } }),
        );
      },
    },
  };
  function addTimer(fn, ms, repeat) {
    const id = ++seq;
    timers.set(id, { fn, ms: ms || 0, at: clock + (ms || 0), repeat });
    return id;
  }
  const context = {
    console,
    Math,
    JSON,
    Map,
    Set,
    Promise,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    isNaN,
    parseInt,
    parseFloat,
    encodeURIComponent,
    decodeURIComponent,
    Date: FakeDate,
    wx,
    getApp: () => app,
    getCurrentPages: () => [],
    setTimeout: (fn, ms) => addTimer(fn, ms, false),
    setInterval: (fn, ms) => addTimer(fn, ms, true),
    clearTimeout: (id) => timers.delete(id),
    clearInterval: (id) => timers.delete(id),
    Page: (def) => (registered = def),
    Component: (def) => (registered = def),
  };
  vm.createContext(context);
  function load(file) {
    file = path.resolve(file);
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const req = (name) => load(path.resolve(path.dirname(file), name) + (name.endsWith('.js') ? '' : '.js'));
    const fn = vm.runInContext(
      '(function (require, module, exports) {' + fs.readFileSync(file, 'utf8') + '\n})',
      context,
      {
        filename: file,
      },
    );
    fn(req, mod, mod.exports);
    return mod.exports;
  }
  function page(rel) {
    registered = null;
    const file = path.join(ROOT, rel + '.js');
    cache.delete(file); // 每次重新执行页面文件，得到新的页面实例（模拟重新进入页面）
    load(file);
    const def = registered;
    if (!def) throw new Error('没有注册页面 ' + rel);
    const inst = { ...def, ...(def.methods || {}), data: clone(def.data || {}), properties: {} };
    inst.patches = [];
    inst.setData = (patch, cb) => {
      inst.patches.push(Object.keys(patch));
      for (const [key, value] of Object.entries(patch)) {
        const steps = key.replace(/\[(\d+)\]/g, '.$1').split('.');
        let obj = inst.data;
        steps.forEach((k, i) => {
          if (i === steps.length - 1) obj[k] = value;
          else obj = obj[k] || (obj[k] = /^\d+$/.test(steps[i + 1]) ? [] : {});
        });
      }
      if (cb) cb();
    };
    return inst;
  }
  /** 推进 ms 毫秒：按到期先后触发定时器，每次触发后让出微任务 */
  async function advance(ms) {
    const end = clock + ms;
    for (;;) {
      await flush();
      let next = null;
      for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
      if (!next) break;
      const [id, t] = next;
      clock = Math.max(clock, t.at);
      if (t.repeat) t.at = clock + Math.max(t.ms, 1);
      else timers.delete(id);
      t.fn();
    }
    clock = end;
    await flush();
    await flush();
  }
  return {
    ROOT,
    page,
    load,
    app,
    wx,
    storage,
    events,
    calls,
    timers,
    advance,
    flush,
    now: () => clock,
    setNow: (t) => (clock = t),
    api(fn) {
      apiFn = fn;
    },
    toasts: () => events.filter((e) => e[0] === 'toast').map((e) => e[1]),
  };
}

const ev = (dataset = {}, detail = {}) => ({ currentTarget: { dataset }, detail });
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
module.exports = { harness, ev, read, ROOT, flush };
