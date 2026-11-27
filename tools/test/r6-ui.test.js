// 评审6-UI 修复回归：页面逻辑用 mp-harness 加载，显示用 wxml-render 按数据展开断言（不对 WXML 源码做正则）。
// P2-1、P3-1 把页面的 wx.cloud.callFunction 直连真实云函数 api.main（内存 SDK）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, stubProviderReady } = require('./helpers');
stubProviderReady();
const shop = require('../../cloudfunctions/api/shop.config');
const { C } = require('../../cloudfunctions/api/lib/common');
const api = require('../../cloudfunctions/api/index');
const { harness, ev } = require('./mp-harness');
const wxml = require('./wxml-render');

const put = (coll, id, data) => C(coll).doc(id).set({ data });
const all = async (coll) => (await C(coll).get()).data;
const real = { MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY };
test.afterEach(() => Object.assign(shop, real));

/** 重置内存库并放一个可下单的小店：店主 boss、顾客 alice、商品 p（¥12，库存 30） */
async function seedShop() {
  mock.__reset();
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'alice', { role: 'customer' });
  await put('counters', 'timer', { at: Date.now() });
  await put('products', 'p', {
    name: '海盐卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '默认', price: 1200, stock: 30 }],
  });
  await put('settings', 'shop', { fullReduceTiers: [] });
}
/** 页面直连真实 api.main；net.failNext：服务端照常执行、客户端收到超时（回包丢失） */
function bridge(h, openid = 'alice') {
  const net = { failNext: false, sent: [] };
  h.wx.cloud.callFunction = async ({ data }) => {
    mock.__state.openid = openid;
    net.sent.push(JSON.parse(JSON.stringify(data)));
    const result = await api.main(JSON.parse(JSON.stringify(data)), {});
    if (net.failNext) {
      net.failNext = false;
      throw new Error('cloud.callFunction:fail timeout');
    }
    return { result };
  };
  return net;
}
async function settle(h, ms = 10) {
  for (let i = 0; i < 5; i++) {
    await h.advance(i ? 0 : ms);
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function openCheckout(fulfillment = 'pickup') {
  await seedShop();
  const h = harness();
  const net = bridge(h);
  h.storage.set('cart_v1', {
    takeout: [{ productId: 'p', skuId: 's', name: '海盐卷', skuName: '默认', price: 1200, qty: 1, max: 30 }],
  });
  const p = h.page('pages/checkout/checkout');
  await p.onLoad({ mode: 'takeout', fulfillment });
  await settle(h, 10);
  assert.equal(p.data.quoteReady, true, '报价就绪');
  return { h, p, net };
}
const modalAnswer = (h, answer) => {
  const asked = [];
  h.wx.showModal = (r) => {
    asked.push(r);
    r.success({ confirm: answer === 'confirm', cancel: answer === 'cancel' });
  };
  return asked;
};
const createIds = (net) => net.sent.filter((d) => d.action === 'createOrder').map((d) => d.requestId);

// ───────────── P2-1 ─────────────
test('P2-1 回包丢失后改备注再付款：不再原地报“内容不一致”，弹窗说明已下单，“查看原单”直达那张单', async () => {
  const { h, p, net } = await openCheckout();
  net.failNext = true;
  await p.submit();
  await settle(h, 10);
  const [first] = await all('orders');
  assert.equal(first.status, 'unpaid');
  p.onRemark({ detail: { value: '少放糖' } });
  const asked = modalAnswer(h, 'confirm');
  await p.submit();
  await settle(h, 10);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].confirmText, '查看原单');
  assert.ok(!h.toasts().some((t) => /内容不一致/.test(t)), h.toasts().join(' | '));
  assert.deepEqual(
    h.events.filter((e) => e[0] === 'redirect'),
    [['redirect', '/pages/order/order?id=' + first._id]],
  );
  assert.equal((await all('orders')).length, 1, '没有多建一张单');
  assert.deepEqual(h.storage.get('cart_v1').takeout || [], [], '原单就是这份托盘：托盘已清空');
  const ids = createIds(net);
  assert.equal(ids[0], ids[1], '没收到答复时沿用原请求号去问服务端');
});

test('P2-1 选“按当前内容重新下单”：换新请求号建单（带新备注）并进入新订单，不再卡住', async () => {
  const { h, p, net } = await openCheckout();
  net.failNext = true;
  await p.submit();
  await settle(h, 10);
  p.onRemark({ detail: { value: '少放糖' } });
  modalAnswer(h, 'cancel');
  await p.submit();
  await settle(h, 10);
  const orders = await all('orders');
  assert.equal(orders.length, 2);
  const fresh = orders.find((o) => o.remark === '少放糖');
  assert.ok(fresh, '新单带上了新备注');
  assert.ok(h.events.some((e) => e[0] === 'redirect' && e[1].startsWith('/pages/order/order?id=' + fresh._id)));
  const ids = createIds(net);
  assert.equal(ids.length, 3);
  assert.notEqual(ids[2], ids[0], '重新下单用了新请求号');
});

test('P2-1 服务端 REQUEST_CHANGED 带回原单号与状态（只给下单人本人）', async () => {
  await seedShop();
  mock.__state.openid = 'alice';
  const q = await api.main(
    {
      action: 'checkoutQuote',
      mode: 'takeout',
      fulfillment: 'pickup',
      items: [{ productId: 'p', skuId: 's', qty: 1 }],
    },
    {},
  );
  const base = {
    action: 'createOrder',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
    requestId: 'r1',
    quoteToken: q.data.quoteToken,
  };
  const made = await api.main(base, {});
  assert.equal(made.ok, true);
  const r = await api.main({ ...base, remark: '改了' }, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'REQUEST_CHANGED');
  assert.deepEqual(r.data, { orderId: made.data._id, status: 'unpaid' });
  const r2 = await api.main({ ...base, pickupTime: '23:59' }, {});
  assert.equal(r2.code, 'REQUEST_CHANGED');
  assert.equal(r2.data.orderId, made.data._id);
});

test('P2-1 服务端已答复（未建单）后改了任何提交字段：换新请求号；内容不变沿用原号', async () => {
  const { h, p } = await openCheckout();
  // 让服务端拒单（业务错误 = 已答复、没建单），再逐项改提交字段
  const ids = [];
  h.wx.cloud.callFunction = async ({ data }) => {
    if (data.action === 'createOrder') ids.push(data.requestId);
    return { result: { ok: false, code: 400, msg: '暂不可下单' } };
  };
  p.setData({ quoteReady: true, quote: { total: 1200, quoteToken: 't' } });
  await p.submit();
  await p.submit(); // 内容不变
  p.onRemark({ detail: { value: '放门口' } });
  p.setData({ quoteReady: true });
  await p.submit();
  p.setData({
    fulfillment: 'courier',
    ship: { name: '张三', phone: '13800000000', lat: 30, lng: 120, address: '某路1号', room: '' },
    quoteReady: true,
  });
  await p.submit();
  p.onShipInput(ev({ k: 'room' }, { value: '3-201' }));
  p.setData({ quoteReady: true });
  await p.submit();
  p.setData({ fulfillment: 'pickup', quoteReady: true });
  await p.submit();
  assert.equal(ids.length, 6);
  assert.equal(ids[0], ids[1], '内容不变沿用原号');
  assert.equal(new Set(ids.slice(1)).size, 5, '备注、方式与地址、门牌、再换回自取各自换了新号');
});

// ───────────── P2-2 ─────────────
const row = (i, extra = {}) => ({
  _id: 'o' + i,
  orderNo: 'o' + i,
  status: 'paid',
  source: 'menu',
  fulfillment: 'dinein',
  items: [],
  total: 1000,
  paidAt: 1000 + i,
  createdAt: 1000 + i,
  ...extra,
});

test('P2-2 后台：翻页请求被 onHide 作废后，loading 复位，新单轮询照常提醒，触底能继续加载', async () => {
  const h = harness();
  let release;
  const pending = new Promise((r) => (release = r));
  let fresh = false;
  h.api(async (action, p) => {
    if (action !== 'adminOrders') return {};
    if (p.since) return fresh ? [row(999, { paidAt: 99999 })] : [];
    if (p.page === 2 && !release.done) return pending;
    const base = fresh && p.page === 0 ? [row(999, { paidAt: 99999 })] : [];
    return base.concat(Array.from({ length: 20 }, (_, i) => row(p.page * 20 + i))).slice(0, 20);
  });
  let rang = 0;
  h.wx.vibrateLong = () => rang++;
  const p = h.page('admin/orders/orders');
  p.onLoad({ tab: 'dinein' });
  p.onShow();
  await h.advance(10);
  p.onReachBottom();
  await h.advance(10);
  assert.equal(p.data.list.length, 40);
  p.onReachBottom(); // 第 3 页在路上
  await h.advance(10);
  assert.equal(p.data.loading, true);
  p.onHide(); // 店员点进一张订单
  assert.equal(p.data.loading, false, '作废时放下 loading');
  release.done = true;
  release(Array.from({ length: 20 }, (_, i) => row(40 + i)));
  await h.advance(10);
  p.onShow();
  await h.advance(10);
  assert.equal(p.data.loading, false);

  const before = h.calls.filter((c) => c.action === 'adminOrders').length;
  fresh = true;
  await h.advance(21000);
  assert.ok(h.calls.filter((c) => c.action === 'adminOrders').length > before, '20 秒轮询照常发出');
  assert.ok(
    p.data.list.some((o) => o._id === 'o999'),
    '新单出现在列表',
  );
  assert.ok(rang > 0, '新单有震动提醒');
  const n = h.calls.length;
  p.onReachBottom();
  await h.advance(10);
  assert.ok(h.calls.length > n, '触底继续加载');
  assert.ok(p.data.list.length > 41);
});

test('P2-2 顾客端“我的订单”：翻页请求未回时进详情再返回，loading 复位，触底能继续翻', async () => {
  const h = harness();
  let release;
  const pending = new Promise((r) => (release = r));
  h.api(async (action, p) => {
    if (action !== 'myOrders') return {};
    if (p.page === 2 && !release.done) return pending;
    return Array.from({ length: p.page === 3 ? 5 : 20 }, (_, i) => row(p.page * 20 + i));
  });
  const p = h.page('pages/orders/orders');
  p.onShow();
  await h.advance(10);
  p.onReachBottom();
  await h.advance(10);
  p.onReachBottom(); // 第 3 页在路上（弱网）
  await h.advance(10);
  p.open(ev({ id: 'o1' }));
  p.onShow();
  await h.advance(10);
  release.done = true;
  release(Array.from({ length: 20 }, (_, i) => row(40 + i)));
  await h.advance(10);
  assert.equal(p.data.loading, false, 'loading 已复位');
  p.onReachBottom();
  await h.advance(10);
  assert.equal(p.data.list.length, 60, '重新拿到第 3 页');
  p.onReachBottom();
  await h.advance(10);
  assert.equal(p.data.list.length, 65);
  assert.equal(p.data.noMore, true, '翻到底显示“没有更多了”');
});

// ───────────── P3-1 ─────────────
const receiptOf = (p) => {
  const { render, findAll, find, text, hasClass } = wxml;
  const root = render('pages/checkout/checkout.wxml', p.data);
  const receipt = find(root, (n) => hasClass(n, 'receipt'));
  return {
    lines: findAll(receipt, (n) => hasClass(n, 'line')).map((n) => text(n.children[n.children.length - 1])),
    goods: findAll(receipt, (n) => hasClass(n, 'sum-row')).map(text)[0],
  };
};

test('P3-1 店员改价后回到结算页：小票行改用报价单价，与商品小计一致，托盘价格同步', async () => {
  const { h, p } = await openCheckout();
  await C('products')
    .doc('p')
    .update({ data: { skus: [{ id: 's', name: '默认', price: 1500, stock: 30 }] } });
  p.onShow();
  await settle(h);
  assert.equal(p.data.quote.goodsAmount, 1500);
  assert.deepEqual(receiptOf(p), { lines: ['¥15'], goods: '商品¥15' });
  assert.equal(h.storage.get('cart_v1').takeout[0].price, 1500, '托盘回写新单价');
});

test('P3-1 下单时 QUOTE_CHANGED 返回的新报价：小票行同样用新单价', async () => {
  const { h, p } = await openCheckout();
  await C('products')
    .doc('p')
    .update({ data: { skus: [{ id: 's', name: '默认', price: 1500, stock: 30 }] } });
  modalAnswer(h, 'cancel'); // 看到“费用有更新”先“再看看”
  await p.submit();
  await settle(h);
  assert.equal(p.data.quote.total, 1500);
  assert.deepEqual(receiptOf(p), { lines: ['¥15'], goods: '商品¥15' });
});

// ───────────── P3-2 ─────────────
async function orderPage(settings, fulfillment = 'pickup', extra = {}) {
  const h = harness();
  h.app.globalData.settings = settings;
  const o = {
    _id: 'o1',
    orderNo: 'o1',
    status: 'paid',
    source: 'menu',
    fulfillment,
    items: [{ lineId: 'l', name: '吐司', skuName: '默认', price: 1000, qty: 1 }],
    total: 1000,
    pickupNo: '12',
    ...extra,
  };
  h.api(async (action) => (action === 'order' ? o : {}));
  const p = h.page('pages/order/order');
  p.onLoad({ id: 'o1' });
  await p.load();
  const card = wxml.find(wxml.render('pages/order/order.wxml', p.data), (n) => n.attrs.bindtap === 'openMap');
  const line = wxml.find(card, (n) => wxml.hasClass(n, 'muted'));
  return { h, p, card, line: line ? wxml.text(line) : null };
}

test('P3-2 订单详情：店铺没设定位时到店卡不是按钮、不写“导航”；有定位才是按钮', async () => {
  const none = await orderPage({ address: '某路1号' });
  assert.equal(none.card.attrs['aria-role'], 'text');
  assert.equal(none.card.attrs['hover-class'], 'none');
  assert.equal(none.line, '尽快来取');
  const dine = await orderPage({ address: '某路1号' }, 'dinein');
  assert.equal(dine.line, null, '没有时间也没有定位：不出孤立的“ · ”');
  const hours = await orderPage({ address: '某路1号', hours: '8:00-20:00' }, 'dinein');
  assert.equal(hours.line, '8:00-20:00');
  const geo = await orderPage({ address: '某路1号', latitude: 30, longitude: 120 }, 'dinein');
  assert.equal(geo.card.attrs['aria-role'], 'button');
  assert.equal(geo.card.attrs['hover-class'], 'tap-hover');
  assert.equal(geo.line, '导航 ›');
  const both = await orderPage({ address: '某路1号', hours: '8:00-20:00', latitude: 30, longitude: 120 });
  assert.equal(both.line, '尽快来取 · 导航 ›');
  let opened = 0;
  both.h.wx.openLocation = () => opened++;
  both.p.openMap();
  assert.equal(opened, 1);
});

test('P3-2 首页店铺小票：没设定位时地址行不是按钮；有定位才是按钮并写“导航 ›”', () => {
  const row = (settings) =>
    wxml.find(
      wxml.render('pages/index/index.wxml', {
        settings,
        doors: { dinein: {}, takeout: {} },
        homeLoaded: true,
        heroProducts: [],
        featured: [],
        groups: [],
      }),
      (n) => n.attrs.bindtap === 'openMap',
    );
  const plain = row({ address: '某路1号' });
  assert.equal(plain.attrs['aria-role'], 'text');
  assert.equal(plain.attrs['hover-class'], 'none');
  assert.ok(!/导航/.test(wxml.text(plain)));
  const geo = row({ address: '某路1号', latitude: 30, longitude: 120 });
  assert.equal(geo.attrs['aria-role'], 'button');
  assert.equal(geo.attrs['hover-class'], 'tap-hover');
  assert.match(wxml.text(geo), /导航 ›$/);
});

// ───────────── P3-3 ─────────────
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const MP = path.resolve(__dirname, '../../miniprogram');
/** 在 vm 里加载真实 app.js：前 fails 次登录回“网络超时”，之后正常；定时器手动触发 */
function loadApp(fails = 1) {
  const timers = [];
  let calls = 0;
  const wx = {
    cloud: {
      init() {},
      callFunction: () =>
        ++calls <= fails
          ? Promise.reject(new Error('timeout'))
          : Promise.resolve({
              result: { ok: true, data: { isAdmin: true, mockPay: true, settings: { temporarilyClosed: true } } },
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
  load(path.join(MP, 'app.js'));
  def.globalData = JSON.parse(JSON.stringify(def.globalData));
  def.loginListeners = [];
  return { app: def, timers, calls: () => calls };
}
const tick = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
};

test('P3-3 重试排队期间 ensureLogin 等下一次登录结果，不再立即以“未登录”结束；成功时通知订阅者', async () => {
  const { app, timers, calls } = loadApp(1);
  const heard = [];
  const stop = app.onLogin((r) => heard.push(r.mockPay));
  app.onLaunch();
  await tick();
  assert.equal(calls(), 1);
  assert.equal(timers.length, 1, '已排 1 秒后的自动重试');
  let got = 'pending';
  app.ensureLogin().then((v) => (got = v));
  let got2 = 'pending';
  app.ensureLogin().then((v) => (got2 = v));
  await tick();
  assert.equal(got, 'pending', '不再立即返回已失败的那次');
  timers[0].fn();
  await tick();
  assert.equal(got && got.mockPay, true, '拿到重试成功的结果');
  assert.equal(got2 && got2.mockPay, true, '同一窗口里多个页面都等到结果');
  assert.equal(app.globalData.mockPay, true);
  assert.deepEqual(heard, [true], '登录成功广播一次');
  stop();
  assert.equal(app.loginListeners.length, 0, '可取消订阅');
  assert.equal(await app.ensureLogin(), got, '已登录直接返回');
});

test('P3-3 排队的那次重试也失败：等待方得到 null（不会一直挂着），之后成功仍会广播', async () => {
  const { app, timers } = loadApp(2);
  const heard = [];
  app.onLogin(() => heard.push(1));
  app.onLaunch();
  await tick();
  let got = 'pending';
  app.ensureLogin().then((v) => (got = v));
  timers[0].fn();
  await tick();
  assert.equal(got, null);
  assert.equal(timers.length, 2, '继续排下一次重试');
  timers[1].fn();
  await tick();
  assert.deepEqual(heard, [1]);
});

function fakeLogin(h) {
  const listeners = [];
  h.app.onLogin = (cb) => {
    listeners.push(cb);
    return () => listeners.splice(listeners.indexOf(cb), 1);
  };
  return {
    listeners,
    succeed(patch) {
      Object.assign(h.app.globalData, patch);
      listeners.slice().forEach((cb) => cb({}));
    },
  };
}

test('P3-3 首页：先以“未登录”渲染，登录重试成功后门状态立即按最新设置更新；卸载后不再订阅', async () => {
  const h = harness();
  const login = fakeLogin(h);
  h.app.globalData.settings = null;
  h.app.ensureLogin = () => Promise.resolve(null);
  h.api(async () => ({ groups: [], featured: [], heroProducts: [] }));
  const p = h.page('pages/index/index');
  p.onLoad();
  await p.onShow();
  assert.equal(p.data.doors.dinein.open, true);
  login.succeed({ settings: { temporarilyClosed: true, pauseReason: '今天卖完了' } });
  await h.advance(10);
  assert.deepEqual([p.data.doors.dinein.open, p.data.doors.takeout.open], [false, false], '两扇门显示暂停');
  p.onUnload();
  assert.equal(login.listeners.length, 0);
});

test('P3-3 “我的”与测试模式横幅：登录重试成功后显示店员入口与“测试模式”', async () => {
  const h = harness();
  const login = fakeLogin(h);
  Object.assign(h.app.globalData, { isAdmin: false, mockPay: false, settings: null });
  h.app.ensureLogin = () => Promise.resolve(null);
  const mine = h.page('pages/mine/mine');
  mine.onLoad({});
  await mine.onShow();
  assert.equal(mine.data.isAdmin, false);
  const banner = h.page('components/mock-banner/mock-banner');
  banner.lifetimes.attached.call(banner);
  assert.equal(banner.data.show, false);
  login.succeed({ isAdmin: true, mockPay: true, settings: { address: '某路1号' } });
  assert.equal(mine.data.isAdmin, true);
  assert.equal(mine.data.settings.address, '某路1号');
  assert.equal(banner.data.show, true, '测试模式横幅出现');
  banner.lifetimes.detached.call(banner);
  mine.onUnload();
  assert.equal(login.listeners.length, 0);
});

// ───────────── P3-4 ─────────────
async function quickStock(input) {
  const h = harness();
  h.wx.showModal = (r) => r.success && r.success({ confirm: true, content: input });
  h.api(async (action) =>
    action === 'products'
      ? {
          categories: [],
          products: [{ _id: 'p', name: '吐司', skus: [{ id: 's', name: '默认', price: 1000, stock: 5 }] }],
        }
      : {},
  );
  const p = h.page('admin/products/products');
  await p.load();
  await p.quickStock(ev({ id: 'p' }));
  return { h, call: h.calls.find((c) => c.action === 'adjustProductStock') };
}

for (const input of ['12个', '3.5', '1O', '-2', '1e3', '0x10', '１２', '1234567890'])
  test(`P3-4 快速改库存输入“${input}”：提示填整数，不提交`, async () => {
    const { h, call } = await quickStock(input);
    assert.equal(call, undefined, '格式不对不提交');
    assert.ok(
      h.toasts().some((t) => /请填整数/.test(t)),
      h.toasts().join(' | '),
    );
  });

test('P3-4 快速改库存：首尾空格的整数照常保存，留空为不限量', async () => {
  assert.equal((await quickStock(' 12 ')).call.params.stock, 12);
  assert.equal((await quickStock('0')).call.params.stock, 0);
  assert.equal((await quickStock('  ')).call.params.stock, null);
});

test('P3-4 商品编辑：今日库存/每日数量不是整数时提示、不保存；整数照常保存', async () => {
  const run = async (stock, dailyStock) => {
    const h = harness();
    h.api(async () => ({}));
    const p = h.page('admin/product-edit/product-edit');
    p.setData({
      loaded: true,
      loadError: '',
      p: { name: '卷', dinein: true, images: [] },
      skus: [{ id: '', name: '默认', price: '12', stock, dailyStock }],
      multi: false,
      categories: [],
      catIndex: -1,
    });
    await p.save();
    return { toasts: h.toasts(), call: h.calls.find((c) => c.action === 'saveProduct') };
  };
  let r = await run('12个', '');
  assert.equal(r.call, undefined);
  assert.ok(r.toasts.some((t) => /今日库存请填整数/.test(t)));
  r = await run('', '3.5');
  assert.equal(r.call, undefined);
  assert.ok(r.toasts.some((t) => /每日数量请填整数/.test(t)));
  r = await run(' 8 ', 20);
  assert.ok(r.call);
  assert.equal(r.call.params.product.skus[0].stock, 8);
  assert.equal(r.call.params.product.skus[0].dailyStock, 20);
  r = await run('', '');
  assert.equal(r.call.params.product.skus[0].stock, null);
});

test('P3-4 团购编辑：限量不是整数时提示、不开团；整数照常提交', async () => {
  const run = async (stock) => {
    const h = harness();
    h.api(async () => ({}));
    const g = h.page('admin/group-edit/group-edit');
    g.setData({
      g: { title: '团', description: '', allowedFulfillments: ['express'], defaultCarrier: '' },
      items: [{ productId: 'p', skuId: 's', name: '可颂', price: '9.9', stock }],
      startDate: '2026-11-26',
      startTime: '08:00',
      endDate: '2026-11-27',
      endTime: '08:00',
      blocks: [],
      loaded: true,
    });
    await g.save();
    return { toasts: h.toasts(), call: h.calls.find((c) => c.action === 'saveGroup') };
  };
  const bad = await run('20份');
  assert.equal(bad.call, undefined);
  assert.ok(bad.toasts.some((t) => /「可颂」限量请填整数/.test(t)));
  assert.equal((await run('20')).call.params.group.items[0].stock, 20);
  assert.equal((await run('')).call.params.group.items[0].stock, null);
});
