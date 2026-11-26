const fs = require('fs'),
  path = require('path'),
  vm = require('vm'),
  assert = require('assert/strict'),
  cp = require('child_process');
const ROOT = path.resolve(__dirname, '../miniprogram');
const clone = (x) => JSON.parse(JSON.stringify(x));
const eq = (a, b) => assert.deepEqual(clone(a), clone(b));
const files = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((d) => (d.isDirectory() ? files(path.join(dir, d.name)) : [path.join(dir, d.name)]));
const appConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
const packages = (appConfig.subPackages || appConfig.subpackages || []).map((p) => ({
  ...p,
  directory: path.resolve(ROOT, p.root),
}));
const inside = (file, directory) => file === directory || file.startsWith(directory + path.sep);
function validateStyleImport(
  from,
  spec,
  subPackages = packages,
  exists = (file) => fs.existsSync(file) && fs.statSync(file).isFile(),
) {
  const target = spec.startsWith('/') ? path.resolve(ROOT, spec.slice(1)) : path.resolve(path.dirname(from), spec);
  const label = path.relative(ROOT, from) + ' @import ' + spec;
  assert.ok(inside(target, ROOT), label + ': 样式路径超出小程序目录');
  assert.equal(path.extname(target), '.wxss', label + ': 必须导入 WXSS 文件');
  assert.ok(exists(target), label + ': 样式文件不存在');
  const owner = (file) => subPackages.find((p) => inside(file, p.directory));
  const sourcePackage = owner(from),
    targetPackage = owner(target);
  assert.ok(sourcePackage || !targetPackage, label + ': 主包不能导入分包样式');
  assert.ok(
    !sourcePackage || !targetPackage || sourcePackage.directory === targetPackage.directory,
    label + ': 分包不能导入其他分包样式',
  );
  assert.ok(!sourcePackage || !sourcePackage.independent || targetPackage, label + ': 独立分包不能导入主包样式');
  return target;
}
function checkStyleImports(file) {
  const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const pattern = /@import\s+(?:url\(\s*)?(?:(["'])(.*?)\1|([^\s;)]+))\s*\)?\s*;/g;
  for (const match of code.matchAll(pattern)) validateStyleImport(file, match[2] || match[3]);
  assert.ok(
    !code.replace(pattern, '').match(/@import\b/),
    path.relative(ROOT, file) + ': 无法识别的 WXSS @import 语法',
  );
}
function validateWxmlExpression(expression, label) {
  const code = expression.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '');
  assert.ok(
    !/&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i.test(code),
    label + ': WXML 表达式不能用 HTML 实体转义运算符，请直接使用 >、<、&& 等',
  );
  assert.ok(!/`|=>|\?\.|\?\?/.test(code), label + ': WXML 表达式不支持模板字符串、箭头函数、可选链或空值合并');
}
function harness() {
  const storage = new Map(),
    events = [],
    calls = [],
    cache = new Map(),
    timers = new Map(),
    timeouts = new Map(),
    stack = [];
  let timerSeq = 0;
  const app = {
    ready: Promise.resolve(),
    globalData: { menuMode: 'dinein', settings: {}, isOwner: true, isAdmin: true, tableId: 't1', tmplIds: {} },
    login: async () => ({ isOwner: true }),
    ensureLogin() {
      return app.ready;
    },
    applyScene() {},
  };
  let apiFn = async () => ({});
  let registered;
  const wx = {
    getStorageSync: (k) => storage.get(k),
    setStorageSync: (k, v) => storage.set(k, clone(v)),
    showToast: (r) => events.push(['toast', r]),
    showModal: (r) => r.success({ confirm: true, content: r.content || '' }),
    requestPayment: (r) => r.success({}),
    navigateTo: (r) => events.push(['navigate', r.url]),
    redirectTo: (r) => events.push(['redirect', r.url]),
    switchTab: (r) => events.push(['tab', r.url]),
    navigateBack: () => events.push(['back']),
    setNavigationBarTitle() {},
    nextTick: () => {},
    stopPullDownRefresh() {},
    showLoading() {},
    hideLoading() {},
    vibrateLong() {},
    getWindowInfo: () => ({ statusBarHeight: 20 }),
  };
  const api = {
    call: async (action, params, opts) => {
      calls.push({ action, params: clone(params || {}), opts });
      return apiFn(action, params, opts);
    },
  };
  function load(file) {
    file = path.resolve(file);
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const req = (name) => {
      const f = path.resolve(path.dirname(file), name) + '.js';
      if (name.endsWith('utils/api') || f === path.join(ROOT, 'utils/api.js')) return api;
      return load(f);
    };
    const context = {
      require: req,
      module: mod,
      exports: mod.exports,
      wx,
      getApp: () => app,
      getCurrentPages: () => stack,
      Page: (def) => (registered = def),
      Component: (def) => (registered = def),
      App: (def) => (registered = def),
      console,
      Date,
      Math,
      Map,
      Set,
      Promise,
      // setTimeout 只登记不执行（fix/eng4：行为测试可断言定时器是否被清掉）
      setTimeout: (fn, ms) => {
        const id = ++timerSeq;
        timeouts.set(id, { fn, ms });
        return id;
      },
      clearTimeout: (id) => {
        timeouts.delete(id);
      },
      setInterval: (fn, ms) => {
        const id = ++timerSeq;
        timers.set(id, { fn, ms });
        return id;
      },
      clearInterval: (id) => {
        timers.delete(id);
      },
    };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    return mod.exports;
  }
  function page(rel) {
    registered = null;
    load(path.join(ROOT, rel + '.js'));
    const p = registered;
    assert.ok(p);
    const instance = { ...p, ...p.methods, data: clone(p.data || {}) };
    instance.setData = (patch) => {
      for (const [key, value] of Object.entries(patch)) {
        const steps = key.replace(/\[(\d+)\]/g, '.$1').split('.');
        let obj = instance.data;
        for (const [i, k] of steps.entries()) {
          if (i === steps.length - 1) obj[k] = value;
          else obj = obj[k] || (obj[k] = /^\d+$/.test(steps[i + 1]) ? [] : {});
        }
      }
    };
    return instance;
  }
  // 加载 app.js 拿到 App({...}) 的实例（fix/eng4：启动行为测试用，onLaunch 需先给 wx.cloud）
  function launchApp() {
    registered = null;
    load(path.join(ROOT, 'app.js'));
    const def = registered;
    assert.ok(def);
    return { ...def, globalData: clone(def.globalData || {}) };
  }
  api.isCode = load(path.join(ROOT, 'utils/api.js')).isCode;
  return {
    page,
    load,
    launchApp,
    timeouts,
    app,
    wx,
    storage,
    events,
    calls,
    timers,
    stack,
    api(fn) {
      apiFn = fn;
    },
  };
}
let passed = 0,
  finished = false;
process.on('exit', () => {
  if (!finished) {
    console.error('FAIL 前端检查未跑完（有用例的 Promise 未结束），已通过 ' + passed + ' 项');
    process.exitCode = 1;
  }
});
async function test(name, fn) {
  await fn();
  passed++;
  console.log('PASS ' + name);
}
// WXSS 文本规范化（fix/eng4 全仓 Prettier 后）：去注释、空白折叠成一个空格、单引号统一成双引号，
// 样式断言按“规则内容”比，不依赖换行与引号风格。
const normCss = (c) =>
  c
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/'/g, '"');
const ev = (dataset = {}, detail = {}) => ({ currentTarget: { dataset }, detail });
const defer = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
(async () => {
  await test('WXML 表达式拒绝实体运算符和不支持的 JavaScript 语法', () => {
    for (const expression of ['heroProducts.length &lt; 10', 'a &amp;&amp; b', 'a &#38;&#38; b'])
      assert.throws(() => validateWxmlExpression(expression, '回归样例'), /HTML 实体/);
    for (const expression of ['items.map(x => x)', '`商品${name}`', 'wallet?.balance', 'value ?? 0'])
      assert.throws(() => validateWxmlExpression(expression, '回归样例'), /不支持/);
    for (const expression of [
      '10 > heroProducts.length && heroCandidates.length',
      'index === 0',
      "show ? 'A &amp; B' : ''",
      '{ name: product.name }',
    ])
      validateWxmlExpression(expression, '合法样例');
    for (const file of files(ROOT).filter((file) => file.endsWith('.wxml'))) {
      const code = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
      for (const match of code.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
        const line = code.slice(0, match.index).split('\n').length;
        validateWxmlExpression(match[1], path.relative(ROOT, file) + ':' + line);
      }
    }
  });
  await test('WXSS 引用存在且符合主包、分包和独立分包边界', () => {
    for (const file of files(ROOT).filter((file) => file.endsWith('.wxss'))) checkStyleImports(file);
    const member = path.join(ROOT, 'pages/member/member.wxss');
    assert.equal(validateStyleImport(member, '../../app.wxss'), path.join(ROOT, 'app.wxss'));
    assert.throws(() => validateStyleImport(member, '../../admin/admin.wxss'), /主包不能导入分包样式/);
    assert.throws(() => validateStyleImport(member, './missing-style.wxss'), /样式文件不存在/);
    assert.throws(() => validateStyleImport(member, '../../../../outside.wxss'), /超出小程序目录/);
    const virtualPackages = packages.concat([
      { directory: path.join(ROOT, 'second') },
      { directory: path.join(ROOT, 'independent'), independent: true },
    ]);
    assert.throws(
      () =>
        validateStyleImport(
          path.join(ROOT, 'admin/order/order.wxss'),
          '../../second/shared.wxss',
          virtualPackages,
          () => true,
        ),
      /分包不能导入其他分包样式/,
    );
    assert.throws(
      () => validateStyleImport(path.join(ROOT, 'independent/page.wxss'), '../app.wxss', virtualPackages, () => true),
      /独立分包不能导入主包样式/,
    );
  });
  await test('页面配置不使用无效分享开关', () => {
    const routes = appConfig.pages.concat(
      (appConfig.subPackages || appConfig.subpackages || []).flatMap((p) =>
        p.pages.map((route) => p.root + '/' + route),
      ),
    );
    for (const route of routes) {
      const config = JSON.parse(fs.readFileSync(path.join(ROOT, route + '.json'), 'utf8'));
      for (const key of ['enableShareAppMessage', 'enableShareTimeline'])
        assert.ok(!(key in config), route + '.json: 无效页面配置 ' + key);
    }
  });
  await test('页面注册、组件文件、事件处理与 WXML 标签完整', () => {
    const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json')));
    const routes = app.pages.concat(app.subPackages.flatMap((s) => s.pages.map((p) => s.root + '/' + p)));
    for (const route of routes)
      for (const ext of ['js', 'json', 'wxml', 'wxss'])
        assert.ok(fs.existsSync(path.join(ROOT, route + '.' + ext)), route + '.' + ext);
    for (const file of files(ROOT).filter((f) => f.endsWith('.json'))) {
      const json = JSON.parse(fs.readFileSync(file));
      for (const c of Object.values(json.usingComponents || {})) {
        const base = c.startsWith('/') ? path.join(ROOT, c) : path.resolve(path.dirname(file), c);
        for (const ext of ['js', 'json', 'wxml', 'wxss']) assert.ok(fs.existsSync(base + '.' + ext), base + '.' + ext);
      }
    }
    for (const file of files(ROOT).filter((f) => f.endsWith('.wxml'))) {
      const code = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
      const h = harness(),
        p = h.page(path.relative(ROOT, file).slice(0, -5));
      for (const m of code.matchAll(/(?:bind|catch)(?::)?[\w-]+="([A-Za-z_]\w*)"/g))
        assert.equal(typeof p[m[1]], 'function', file + ':' + m[1]);
      const stack = [];
      for (const m of code.matchAll(/<\/?[a-zA-Z][\w-]*(?:[^<>"']|"[^"]*"|'[^']*')*>/g)) {
        const tag = m[0],
          name = tag.match(/^<\/?([\w-]+)/)[1];
        if (tag.startsWith('</')) assert.equal(stack.pop(), name, file + ':' + tag);
        else if (!tag.endsWith('/>')) stack.push(name);
      }
      assert.equal(stack.length, 0, file + ' unclosed ' + stack);
      for (const m of code.matchAll(/\{\{([\s\S]*?)\}\}/g))
        assert.ok(!/\.(?:indexOf|includes|map|filter|find)\s*\(/.test(m[1]), file);
    }
  });
  await test('首页两入口与旧邮寄菜单链接归入堂食/外卖', () => {
    const h = harness(),
      home = h.page('pages/index/index');
    home.goMenu(ev({ mode: 'takeout' }));
    assert.equal(h.app.globalData.menuMode, 'takeout');
    eq(h.events.at(-1), ['tab', '/pages/menu/menu']);
    const menu = h.page('pages/menu/menu');
    menu.onLoad({ mode: 'mail' });
    assert.equal(h.app.globalData.menuMode, 'takeout');
    home.goMenu(ev({ mode: 'dinein' }));
    assert.equal(h.app.globalData.menuMode, 'dinein');
  });
  await test('特色商品保留后台顺序、可售价格与空单多项轮播状态', async () => {
    const h = harness(),
      p = h.page('pages/index/index');
    const first = {
      _id: 'first',
      name: '商品一',
      dinein: true,
      images: ['one.jpg'],
      skus: [{ price: 400, stock: null }],
    };
    const second = {
      _id: 'second',
      name: '商品二',
      pickup: true,
      images: ['two.jpg'],
      skus: [
        { price: 100, stock: 0 },
        { price: 800, stock: 2 },
        { price: 600, stock: 3 },
      ],
    };
    h.api(() => ({
      heroProducts: [
        second,
        first,
        second,
        { ...first, _id: 'archived', archived: true },
        { ...first, _id: 'off', onSale: false },
        { ...first, _id: 'sold', skus: [{ price: 200, stock: 0 }] },
      ],
      heroProduct: first,
      featured: [first],
      groups: [],
    }));
    await p.load();
    eq(
      p.data.heroProducts.map((product) => product._id),
      ['second', 'first'],
    );
    assert.equal(p.data.heroProducts[0].displayPrice, 600);
    assert.equal(p.data.heroProducts[0].priceFrom, true);
    p.goProduct(ev({ shelf: 'hero', i: 0 }));
    assert.equal(h.app.globalData.menuMode, 'takeout');
    p.goProduct(ev({ shelf: 'hero', i: 1 }));
    assert.equal(h.app.globalData.menuMode, 'dinein');
    p.onHeroChange(ev({}, { current: 1 }));
    h.api(() => ({ heroProducts: [first], featured: [], groups: [] }));
    await p.load();
    assert.equal(p.data.heroProducts.length, 1);
    assert.equal(p.data.heroIndex, 0);
    h.api(() => ({ heroProducts: [], featured: [first], groups: [] }));
    await p.load();
    assert.equal(p.data.heroProducts.length, 0);
    const template = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8');
    assert.ok(template.includes('wx:if="{{heroProducts.length}}"'));
    for (const attribute of ['circular', 'indicator-dots'])
      assert.ok(template.includes(attribute + '="{{heroProducts.length > 1}}"'));
    assert.ok(
      template.includes('autoplay="{{heroAutoplay && heroProducts.length > 1}}"'),
      '单项不轮换；触摸后停（UI5 P3-6）',
    );
    assert.ok(template.indexOf('feature-swiper') < template.indexOf('正在开团'));
  });
  await test('旧云端特色商品按旧主打优先去重，缺主打时使用今日商品', async () => {
    const h = harness(),
      p = h.page('pages/index/index');
    const one = { _id: 'one', name: '商品一', dinein: true, skus: [{ price: 100, stock: 2 }] };
    const two = { _id: 'two', name: '商品二', delivery: true, skus: [{ price: 200, stock: null }] };
    h.api(() => ({ heroProduct: two, featured: [one, two], groups: [] }));
    await p.load();
    eq(
      p.data.heroProducts.map((product) => product._id),
      ['two', 'one'],
    );
    h.api(() => ({ featured: [one, two], groups: [] }));
    await p.load();
    eq(
      p.data.heroProducts.map((product) => product._id),
      ['one', 'two'],
    );
    p.goProduct(ev({ i: 1 }));
    assert.equal(h.app.globalData.menuMode, 'takeout');
  });
  await test('手绘图只在店招且避让胶囊，入口保留大字和日期', () => {
    const h = harness(),
      p = h.page('pages/index/index');
    h.wx.getWindowInfo = () => ({ statusBarHeight: 44, windowWidth: 390 });
    h.wx.getMenuButtonBoundingClientRect = () => ({ left: 296 });
    p.onLoad();
    assert.equal(p.data.capsuleInset, 106);
    assert.ok(p.data.dateText);
    const template = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8');
    // 店招小logo：原图 hero.png 或其缩小派生图 hero-logo.png（由图片压缩分支提供），只出现一次
    const logo = template.match(/class="logo" src="\/images\/(hero(?:-logo)?\.png)"/);
    assert.ok(logo, '首页店招应使用 hero.png 或 hero-logo.png');
    assert.equal((template.match(/\/images\/hero(?:-logo)?\.png/g) || []).length, 1);
    if (!fs.existsSync(path.join(ROOT, 'images', logo[1])))
      console.warn('WARN 首页店招引用的 /images/' + logo[1] + ' 尚不存在，需与图片压缩分支一起合并');
    assert.ok(template.includes('padding-right: {{capsuleInset}}px'));
    assert.ok(!template.includes('door-s'));
    assert.ok(template.includes('进店坐坐') && template.includes('外卖跑腿'));
  });
  await test('快速切换菜单不会串商品或同步错购物车', async () => {
    const h = harness(),
      p = h.page('pages/menu/menu'),
      a = defer(),
      b = defer();
    h.api((action, params) => (params.mode === 'dinein' ? a.promise : b.promise));
    p.setData({ mode: 'dinein' });
    const first = p.loadMenu();
    p.setData({ mode: 'takeout' });
    const second = p.loadMenu();
    const product = (id) => ({ _id: id, name: id, categoryId: 'c', skus: [{ id: 's', price: 100, stock: 5 }] });
    b.resolve({ categories: [{ _id: 'c' }], products: [product('B')] });
    await second;
    a.resolve({ categories: [{ _id: 'c' }], products: [product('A')] });
    await first;
    assert.equal(p.products[0]._id, 'B');
    assert.equal(p.data.sections[0].products[0]._id, 'B');
  });
  await test('团购分类保持原下标，同商品多规格仍在托盘', async () => {
    const h = harness(),
      p = h.page('pages/group/group'),
      cart = h.load(path.join(ROOT, 'utils/cart.js'));
    p.onLoad({ id: 'g' });
    const line = (sku, cat) => ({
      productId: 'p',
      skuId: sku,
      name: '面包',
      skuName: sku,
      price: 100,
      stock: 10,
      sold: 0,
      categoryId: cat,
    });
    cart.change(p.scope, { ...line('s1', 'c1'), max: 10 }, 1);
    cart.change(p.scope, { ...line('s2', 'c2'), max: 10 }, 2);
    h.api(() => ({
      _id: 'g',
      title: '团',
      startAt: Date.now() - 1000,
      endAt: Date.now() + 10000,
      items: [line('s1', 'c1'), line('s2', 'c2')],
    }));
    await p.load();
    assert.equal(p.data.sum.count, 3);
    p.pickCategory(ev({ id: 'c2' }));
    assert.equal(p.data.visibleItems[0].originalIndex, 1);
    p.change(ev({ i: p.data.visibleItems[0].originalIndex }, { delta: 1 }));
    assert.equal(p.data.sum.bySku['p|s2'], 3);
    assert.equal(p.data.sum.bySku['p|s1'], 1);
  });
  await test('后端不可配送时禁付，过期报价不覆盖新选择', async () => {
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    p.setData({
      mode: 'takeout',
      fulfillment: 'courier',
      ship: { name: '顾客', phone: '13800000000', detail: '远处', lat: 1, lng: 2 },
      lines: [{ productId: 'p', skuId: 's', qty: 1 }],
    });
    h.api(() => ({
      fulfillment: 'courier',
      total: 100,
      options: [
        { fulfillment: 'courier', available: false, reason: '超出配送范围' },
        { fulfillment: 'express', available: false },
      ],
    }));
    await p.refreshQuote();
    assert.equal(p.data.quoteReady, false);
    await p.submit();
    assert.equal(h.calls.filter((c) => c.action === 'createOrder').length, 0);
    const a = defer(),
      b = defer();
    h.api((act, params) => (params.fulfillment === 'courier' ? a.promise : b.promise));
    const old = p.refreshQuote();
    p.setData({ fulfillment: 'pickup' });
    const current = p.refreshQuote();
    b.resolve({ fulfillment: 'pickup', total: 100, options: [{ fulfillment: 'pickup', available: true }] });
    await current;
    a.resolve({ fulfillment: 'courier', total: 900, options: [{ fulfillment: 'courier', available: true }] });
    await old;
    assert.equal(p.data.quote.fulfillment, 'pickup');
    assert.equal(p.data.quoteReady, true);
  });
  await test('余额足额才可整单支付，普通配送不会转换快递', async () => {
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    p.scope = 'takeout';
    p.token = 'stable';
    p.setData({
      mode: 'takeout',
      fulfillment: 'courier',
      method: 'balance',
      wallet: { availableBalance: 99 },
      quote: { total: 100 },
      quoteReady: true,
      ship: { name: '顾客', phone: '13800000000', detail: '小区', lat: 1, lng: 2 },
      lines: [{ productId: 'p', skuId: 's', qty: 2 }],
      remark: '少冰',
    });
    await p.submit();
    assert.equal(h.calls.length, 0);
    p.setData({ wallet: { availableBalance: 100 } });
    h.api((action) => (action === 'createOrder' ? { _id: 'O1' } : { paid: true }));
    await p.submit();
    eq(h.calls.find((c) => c.action === 'payOrder').params, { id: 'O1', method: 'balance' });
    const payload = h.calls.find((c) => c.action === 'createOrder').params;
    assert.equal(payload.source, 'menu');
    assert.equal(payload.fulfillment, 'courier');
    assert.equal(payload.address.detail, '小区');
    assert.equal(payload.requestId, 'stable');
  });
  await test('团购仅提供该团允许的模式与交付方式', async () => {
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    h.api((action) =>
      action === 'group'
        ? { allowedFulfillments: ['express'], items: [] }
        : action === 'wallet'
          ? { availableBalance: 0 }
          : { fulfillment: 'express', options: [{ fulfillment: 'express', available: true }], total: 100 },
    );
    h.storage.set('cart_v1', {
      'group:g': [{ productId: 'p', skuId: 's', name: '卷', skuName: '默认', price: 100, qty: 1 }],
    });
    await p.onLoad({ source: 'group', mode: 'dinein', groupId: 'g' });
    assert.equal(p.data.mode, 'takeout');
    assert.equal(p.data.canDinein, false);
    assert.equal(p.data.fulfillment, 'express');
    p.switchMode(ev({ mode: 'dinein' }));
    assert.equal(p.data.mode, 'takeout');
  });
  await test('支付确认只认成功状态，不误报 awaiting_payment', async () => {
    const h = harness(),
      p = h.load(path.join(ROOT, 'utils/pay.js'));
    h.api((action) => (action === 'payChange' ? { payment: { nonceStr: 'n' } } : { status: 'awaiting_payment' }));
    assert.equal(await p.payChange('C1'), false);
    h.api((action) => (action === 'payChange' ? { payment: { nonceStr: 'n' } } : { status: 'applied' }));
    assert.equal(await p.payChange('C1'), true);
  });
  await test('后台改单发送报价令牌，报价变化后清空预览', async () => {
    const h = harness(),
      p = h.page('admin/order/order');
    p.id = 'O1';
    p.setData({
      o: { items: [], status: 'paid' },
      changeLines: [{ productId: 'p', skuId: 's', qty: 1 }],
      changeAddress: { name: '顾客' },
      changePreview: { difference: 100, total: 200, quoteToken: 'quote-1' },
    });
    h.api((action) => {
      if (action === 'createOrderChange')
        throw Object.assign(new Error('报价已变化，请重新预览后确认'), { code: 'CHANGE_QUOTE_CHANGED' });
      return { items: [] };
    });
    await p.submitChange();
    assert.equal(h.calls[0].params.quoteToken, 'quote-1');
    assert.ok(h.calls[0].params.requestId);
    assert.equal(p.data.changePreview, null);
    p.setData({ changePreview: { total: 999 } });
    h.api(() => {
      throw new Error('不可修改');
    });
    await p.previewChange();
    assert.equal(p.data.changePreview, null);
  });
  await test('手工交寄保护已有面单，退款恢复库存使用行标识', async () => {
    const h = harness(),
      p = h.page('admin/order/order');
    p.setData({ o: { fulfillment: 'express', status: 'paid', shipmentId: 'waybill' } });
    p.openShip();
    assert.equal(p.data.shipOpen, false);
    p.setData({ o: { fulfillment: 'express', status: 'paid' } });
    p.openShip();
    assert.equal(p.data.shipOpen, true);
    p.id = 'O1';
    p.setData({
      o: {
        shippingFee: 500,
        items: [{ productId: 'p', skuId: 's', qty: 3, refundedQty: 1, price: 100 }],
        status: 'paid',
      },
    });
    p.refund();
    assert.equal(p.data.refundLines[0].maxQty, 2);
    assert.equal(p.data.refundLines[0].lineId, 'p:s');
    p.refundQty(ev({ i: 0 }, { value: '1' }));
    p.refundShipping(ev({}, { value: '1' }));
    h.api((action) => (action === 'refundOrder' ? { status: 'processing' } : { items: [] }));
    await p.submitRefund();
    const call = h.calls.find((c) => c.action === 'refundOrder');
    eq(call.params.items, [{ lineId: 'p:s', qty: 1 }]);
    assert.equal(call.params.shippingAmount, 100);
    assert.ok(!h.events.some((e) => e[0] === 'toast' && e[1].title === '退款成功'));
  });
  await test('合单邮费使用持久批次，未完成时不宣称已退款', async () => {
    const h = harness(),
      p = h.page('admin/group-summary/group-summary');
    p.onLoad({ id: 'g' });
    const group = { id: 'merge', totalShipping: 1000, expectedShippingYuan: '5', orderIds: ['O1', 'O2'] };
    p.setData({ s: { mergeGroups: [group] } });
    h.api((action) =>
      action === 'refundMergedShipping'
        ? { id: 'B1', status: 'processing', results: [{ orderId: 'O1', status: 'processing' }] }
        : action === 'shippingRefundBatch'
          ? { id: 'B1', status: 'success', results: [{ orderId: 'O1', status: 'success' }] }
          : { title: '团', orders: [], mergeGroups: [group] },
    );
    await p.refundMerged(ev({ i: 0 }));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.storage.get('shipping-refund:g'), 'B1');
    assert.equal(p.data.shippingBatch.status, 'processing');
    assert.equal(h.calls.filter((c) => c.action === 'refundOrder').length, 0);
    assert.ok(!h.events.some((e) => e[0] === 'toast' && e[1].title === '邮费差额已退回'));
    await p.pollShippingBatch();
    assert.equal(p.data.shippingBatch.statusText, '已完成');
    const restored = harness();
    restored.storage.set('shipping-refund:g', 'B1');
    const page = restored.page('admin/group-summary/group-summary');
    page.onLoad({ id: 'g' });
    assert.equal(page.shippingBatchId, 'B1');
  });
  await test('归档带恢复入口，备好状态立即更新', async () => {
    const h = harness(),
      p = h.page('admin/orders/orders');
    p.setData({ list: [{ _id: 'O1', type: 'pickup', status: 'paid', preparationStatus: 'preparing' }] });
    h.api(() => ({}));
    p.ready(ev({ id: 'O1' }));
    await new Promise((r) => setImmediate(r));
    assert.equal(p.data.list[0].preparationStatus, 'ready');
    p.toggleArchived(ev({}, { value: true }));
    await new Promise((r) => setImmediate(r));
    eq(h.calls.find((c) => c.action === 'adminOrders').params, { tab: 'all', page: 0, includeArchived: true });
    p.reload = async () => {};
    await p.restore(ev({ id: 'O1' }));
    eq(h.calls.find((c) => c.action === 'restoreOrder').params, { id: 'O1' });
  });
  await test('正式流水默认排除测试充值，切换后带 includeMock 重新读取，汇总以后端整段汇总为准', async () => {
    const h = harness(),
      p = h.page('admin/finance/finance');
    h.api((action, params) =>
      action === 'financeLedger'
        ? {
            ledger: params.includeMock
              ? [
                  { _id: 'm', mock: true, cashDelta: 500 },
                  { _id: 'r', cashDelta: 100 },
                ]
              : [{ _id: 'r', cashDelta: 100 }],
            topups: [{ _id: 'real' }, { _id: 'test', mock: true }],
            users: [],
            page: 0,
            hasMore: false,
            summary: { cash: params.includeMock ? 600 : 100, wallet: 0, sales: 0 },
          }
        : { refunds: [] },
    );
    await p.load();
    assert.equal(p.data.summary.cash, 100);
    assert.equal(p.data.topups.length, 1);
    assert.equal(h.calls.find((c) => c.action === 'financeLedger').params.includeMock, false);
    await p.toggleMock(ev({}, { value: true }));
    await new Promise((r) => setImmediate(r));
    assert.equal(p.data.summary.cash, 600);
    assert.equal(p.data.topups.length, 2);
    assert.equal(p.data.rows.length, 2);
    assert.equal(h.calls.filter((c) => c.action === 'financeLedger').at(-1).params.includeMock, true);
  });
  await test('资金流水分页：上滑按页追加，hasMore 为假后不再请求；结束日期包含当天最后一秒', async () => {
    const h = harness(),
      p = h.page('admin/finance/finance');
    h.api((action, params) =>
      action === 'financeLedger'
        ? {
            ledger: [{ _id: 'L' + params.page }],
            topups: [],
            users: [],
            page: params.page,
            hasMore: params.page < 1,
            summary: { cash: 300, wallet: 0, sales: 0 },
          }
        : { refunds: [] },
    );
    p.setData({ toDate: '2026-11-25' });
    await p.load();
    assert.equal(p.data.hasMore, true);
    const first = h.calls.find((c) => c.action === 'financeLedger').params;
    assert.equal(first.page, 0);
    assert.equal(first.to % 1000, 0);
    assert.equal(new Date(first.to).toISOString(), '2026-11-25T16:00:00.000Z');
    p.onReachBottom();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    eq(
      p.data.rows.map((r) => r._id),
      ['L0', 'L1'],
    );
    assert.equal(p.data.hasMore, false);
    assert.equal(p.data.summary.cash, 300, '汇总不随分页累加');
    const n = h.calls.length;
    await p.loadMore();
    assert.equal(h.calls.length, n);
  });
  await test('退款结案：店主在资金页和订单页可重试/线下已退/撤销，说明必填；CHANGE 不能重试或撤销；店员看不到结案按钮', async () => {
    const h = harness(),
      p = h.page('admin/finance/finance');
    const failed = {
      _id: 'F1',
      status: 'failed',
      amount: 1200,
      orderId: 'O1',
      purpose: 'order',
      error: '账户异常',
      errCode: 'USER_ACCOUNT_ABNORMAL',
    };
    const change = {
      _id: 'F2',
      status: 'failed',
      amount: 500,
      purpose: 'order',
      errCode: 'CHANGE',
      error: '银行卡异常',
    };
    const late = { _id: 'F3', status: 'processing', needsAttention: true, amount: 300, purpose: 'late' };
    h.api((action, params) =>
      action === 'financeLedger'
        ? { ledger: [], topups: [], users: [], page: 0, hasMore: false, summary: { cash: 0, wallet: 0, sales: 0 } }
        : action === 'refundIssues'
          ? { refunds: [failed, change, late] }
          : action === 'resolveRefund'
            ? { _id: params.id, status: params.resolution === 'cancel' ? 'cancelled' : 'success' }
            : {},
    );
    await p.load();
    eq(
      p.data.issues.map((r) => [r.canRetry, r.canCancel, r.resolvable]),
      [
        [true, true, true],
        [false, false, true],
        [true, false, true],
      ],
    );
    const tpl = fs.readFileSync(path.join(ROOT, 'admin/finance/finance.wxml'), 'utf8');
    assert.ok(tpl.includes('data-resolution="offline" bindtap="resolveRefund"'));
    let prompts = [];
    h.wx.showModal = (r) => {
      prompts.push(r);
      r.success({ confirm: true, content: r.editable ? '  ' : '' });
    };
    await p.resolveRefund(ev({ id: 'F1', resolution: 'offline' }));
    assert.equal(h.calls.filter((c) => c.action === 'resolveRefund').length, 0, '说明为空不提交');
    eq(h.events.at(-1), ['toast', { title: '请填写结案说明', icon: 'none' }]);
    h.wx.showModal = (r) => r.success({ confirm: true, content: r.editable ? '微信转账 凭证1' : '' });
    await p.resolveRefund(ev({ id: 'F1', resolution: 'offline' }));
    let c = h.calls.filter((c) => c.action === 'resolveRefund').at(-1);
    eq(c.params, { id: 'F1', resolution: 'offline', note: '微信转账 凭证1' });
    assert.ok(!('action' in c.params), '参数不能叫 action（与接口名冲突）');
    await p.resolveRefund(ev({ id: 'F1', resolution: 'retry' }));
    c = h.calls.filter((c) => c.action === 'resolveRefund').at(-1);
    eq(c.params, { id: 'F1', resolution: 'retry', note: '' });
    assert.equal(p.data.busy, false);
    h.wx.showModal = (r) => r.success({ confirm: false });
    const before = h.calls.length;
    await p.resolveRefund(ev({ id: 'F1', resolution: 'cancel' }));
    assert.equal(h.calls.length, before, '取消确认不提交');
    const o = harness(),
      op = o.page('admin/order/order');
    o.app.globalData.isOwner = true;
    o.api((action) =>
      action === 'adminOrder'
        ? { _id: 'O1', status: 'paid', items: [], refunds: [failed], locked: true }
        : action === 'resolveRefund'
          ? { status: 'success' }
          : {},
    );
    op.onLoad({ id: 'O1' });
    await op.load();
    assert.equal(op.data.refunds[0].resolvable, true);
    o.wx.showModal = (r) => r.success({ confirm: true, content: '顾客不要了' });
    await op.resolveRefund(ev({ id: 'F1', resolution: 'cancel' }));
    eq(o.calls.find((c) => c.action === 'resolveRefund').params, {
      id: 'F1',
      resolution: 'cancel',
      note: '顾客不要了',
    });
    const s = harness(),
      sp = s.page('admin/order/order');
    s.app.globalData.isOwner = false;
    s.api((action) => (action === 'adminOrder' ? { _id: 'O1', status: 'paid', items: [], refunds: [failed] } : {}));
    sp.onLoad({ id: 'O1' });
    await sp.load();
    await sp.resolveRefund(ev({ id: 'F1', resolution: 'cancel' }));
    assert.equal(s.calls.filter((c) => c.action === 'resolveRefund').length, 0, '店员不能结案');
    const otpl = fs.readFileSync(path.join(ROOT, 'admin/order/order.wxml'), 'utf8');
    assert.ok(otpl.includes('wx:if="{{item.resolvable && isOwner}}"'));
  });
  await test('付款结案（评审3 P2-3）：资金页列出需要核实的付款；确认入账、线下已处理必填说明；待核实只能确认；参数不叫 action', async () => {
    const h = harness(),
      p = h.page('admin/finance/finance');
    const v = { id: 'P1', kind: 'verify', amount: 1200, orderId: 'O1', reason: '付款人与下单人不一致' };
    const r = { id: 'P2', kind: 'review', amount: 800, reason: '微信查单缺少付款人' };
    h.api((action, params) =>
      action === 'financeLedger'
        ? { ledger: [], topups: [], users: [], page: 0, hasMore: false, summary: { cash: 0, wallet: 0, sales: 0 } }
        : action === 'refundIssues'
          ? { refunds: [] }
          : action === 'paymentIssues'
            ? { issues: [v, r] }
            : action === 'resolvePaymentIssue'
              ? { id: params.id, result: params.resolution === 'refund' ? 'refunding' : 'confirmed' }
              : {},
    );
    await p.load();
    eq(
      p.data.payIssues.map((x) => [x.kindText, x.canConfirm, x.canRefund, x.canOffline]),
      [
        ['付款核验不一致', true, true, true],
        ['付款人待核实', true, false, false],
      ],
    );
    const tpl = fs.readFileSync(path.join(ROOT, 'admin/finance/finance.wxml'), 'utf8');
    assert.ok(tpl.includes('data-resolution="offline" bindtap="resolvePayment"'));
    h.wx.showModal = (m) => m.success({ confirm: true, content: m.editable ? ' ' : '' });
    await p.resolvePayment(ev({ id: 'P1', resolution: 'confirm' }));
    assert.equal(h.calls.filter((c) => c.action === 'resolvePaymentIssue').length, 0, '说明为空不提交');
    h.wx.showModal = (m) => m.success({ confirm: true, content: m.editable ? '已电话核实代付' : '' });
    await p.resolvePayment(ev({ id: 'P1', resolution: 'confirm' }));
    let c = h.calls.filter((c) => c.action === 'resolvePaymentIssue').at(-1);
    eq(c.params, { id: 'P1', resolution: 'confirm', note: '已电话核实代付' });
    assert.ok(!('action' in c.params));
    await p.resolvePayment(ev({ id: 'P1', resolution: 'refund' }));
    c = h.calls.filter((c) => c.action === 'resolvePaymentIssue').at(-1);
    eq(c.params, { id: 'P1', resolution: 'refund', note: '' });
    assert.equal(p.data.busy, false);
    h.wx.showModal = (m) => m.success({ confirm: false });
    const before = h.calls.length;
    await p.resolvePayment(ev({ id: 'P1', resolution: 'offline' }));
    assert.equal(h.calls.length, before, '取消确认不提交');
    const ledger = require(path.join(ROOT, 'utils/util.js')).ledgerLabel('payment_resolution');
    assert.equal(ledger, '付款结案');
  });
  await test('改单退差价超店员限额：后端 NEED_OWNER 时提示需店主并换新请求号；资金核对与首页资金告警只给店主', async () => {
    const h = harness(),
      p = h.page('admin/order/order');
    let modal;
    h.wx.showModal = (r) => {
      modal = r;
      if (r.success) r.success({ confirm: true });
    };
    p.id = 'O1';
    p.setData({
      changePreview: { difference: -3000, quoteToken: 'q' },
      changeLines: [{ productId: 'p', skuId: 's', qty: 1 }],
    });
    h.api((action) => {
      if (action === 'createOrderChange')
        throw Object.assign(new Error('本单店员累计退款将超过 ¥200，需要店主操作'), {
          code: 'NEED_OWNER',
          errCode: 'NEED_OWNER',
        });
      return {};
    });
    await p.submitChange();
    assert.equal(modal.title, '金额较大，需店主操作');
    assert.match(modal.content, /店主/);
    assert.equal(p.changeToken, null);
    assert.equal(p.data.busy, false);
    eq(h.calls.find((c) => c.action === 'createOrderChange').opts.quietCodes, ['NEED_OWNER']);
    const f = harness(),
      fp = f.page('admin/finance/finance');
    f.api((action) =>
      action === 'fundsReconcile'
        ? {
            day: '2026-11-25',
            anomalyCount: 2,
            checked: { payments: 3, refunds: 1, cashLedger: 4 },
            anomalies: [
              { kind: 'payment_missing_ledger', ref: 'P1', expected: 100 },
              { kind: 'weird', ref: 'X' },
            ],
          }
        : {},
    );
    await fp.checkFunds();
    assert.match(fp.data.funds.statusText, /2 项异常/);
    eq(
      fp.data.funds.anomalies.map((a) => a.text),
      ['付款没有入账流水', 'weird'],
    );
    f.api((action) =>
      action === 'walletReconcile'
        ? { checked: 3, done: true, pending: [], differences: [], legacy: [{ openid: 'u', amount: 500 }] }
        : {},
    );
    await fp.check();
    assert.match(fp.data.reconcile.legacyText, /1 位顾客有旧格式余额/);
    for (const owner of [true, false]) {
      const i = harness(),
        ip = i.page('admin/index/index');
      i.app.login = async () => ({ isOwner: owner });
      i.api((action) =>
        action === 'fundsAlerts' ? { count: 1, text: '1 笔退款失败待结案' } : action === 'dashboard' ? {} : {},
      );
      await ip.load();
      assert.equal(
        i.calls.some((c) => c.action === 'fundsAlerts'),
        owner,
      );
      assert.equal(!!(ip.data.fundsAlert && ip.data.fundsAlert.count), owner);
    }
    const itpl = fs.readFileSync(path.join(ROOT, 'admin/index/index.wxml'), 'utf8');
    assert.ok(
      itpl.includes('wx:if="{{isOwner && fundsAlert && fundsAlert.count}}"') &&
        itpl.includes('data-url="/admin/finance/finance"'),
    );
    const e = harness(),
      ep = e.page('admin/index/index');
    e.api((action) => {
      if (action === 'fundsAlerts') throw Object.assign(new Error('x'), { code: 403 });
      return {};
    });
    await ep.load();
    assert.equal(ep.data.fundsAlert, null, '告警读取失败不影响首页');
  });
  await test('资金异常提醒（评审3 P2-2）：配置了模板时店主首页可点「允许」订阅；没配模板不显示；降级提示 notices 单独显示', async () => {
    const i = harness(),
      ip = i.page('admin/index/index');
    i.app.globalData.tmplIds = { fundsAlert: 'TPL' };
    i.api((action) =>
      action === 'fundsAlerts'
        ? { count: 0, items: [], notices: ['云支付没有提供对账单下载接口'], push: { enabled: true, lastPush: null } }
        : action === 'dashboard'
          ? {}
          : {},
    );
    await ip.load();
    assert.equal(ip.data.alertSubscribable, true);
    let asked = null;
    i.wx.requestSubscribeMessage = (o) => {
      asked = o.tmplIds;
      o.success({ TPL: 'accept' });
    };
    await ip.subscribeFundsAlert();
    eq(asked, ['TPL']);
    assert.match(i.events.at(-1)[1].title, /已开启/);
    const n = harness(),
      np = n.page('admin/index/index');
    n.api((action) => (action === 'fundsAlerts' ? { count: 0, items: [] } : action === 'dashboard' ? {} : {}));
    await np.load();
    assert.equal(np.data.alertSubscribable, false);
    const itpl = fs.readFileSync(path.join(ROOT, 'admin/index/index.wxml'), 'utf8');
    assert.ok(itpl.includes('bindtap="subscribeFundsAlert"') && itpl.includes('fundsAlert.notices'));
  });

  await test('推荐标识保留顾客选择，规格分析沿用后端净数量', async () => {
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    p.setData({ mode: 'takeout', fulfillment: 'pickup' });
    h.api(() => ({
      fulfillment: 'pickup',
      recommendedFulfillment: 'courier',
      options: [
        { fulfillment: 'pickup', available: true },
        { fulfillment: 'courier', available: true },
      ],
      total: 100,
    }));
    await p.refreshQuote();
    assert.equal(p.data.fulfillment, 'pickup');
    assert.equal(p.data.quote.recommendedFulfillment, 'courier');
    assert.ok(
      fs
        .readFileSync(path.join(ROOT, 'pages/checkout/checkout.wxml'), 'utf8')
        .includes('quote.recommendedFulfillment === item.fulfillment'),
    );
    const stats = h.page('admin/stats/stats');
    h.api(() => ({
      days: [{ date: '11-16', income: 100, count: 1 }],
      top: [],
      income: 100,
      count: 1,
      specifications: [{ id: 'p:s', name: '面包 · 小份', qty: 2, amount: 100 }],
    }));
    await stats.load();
    assert.equal(stats.data.s.specifications[0].qty, 2);
    assert.ok(
      fs.readFileSync(path.join(ROOT, 'admin/stats/stats.wxml'), 'utf8').includes('wx:for="{{s.specifications}}"'),
    );
  });
  await test('核销状态变化自动刷新凭证，已支付补款不重复展示付款按钮', async () => {
    const h = harness(),
      p = h.page('pages/order/order');
    p.id = 'O1';
    p.setData({ o: { status: 'paid', preparationStatus: 'queued' } });
    h.api(() => ({ status: 'paid', preparationStatus: 'queued', verificationAt: 123 }));
    let reloads = 0;
    p.load = async () => reloads++;
    await p.poll();
    assert.equal(reloads, 1);
    const h2 = harness(),
      other = h2.page('pages/order/order');
    other.id = 'O2';
    h2.api((action) =>
      action === 'order'
        ? { status: 'paid', items: [], pendingChange: { status: 'paid', difference: 100 } }
        : { availableBalance: 100 },
    );
    await other.load();
    assert.equal(other.data.canSupplement, false);
  });
  await test('会员余额明细隔离模拟来源，不在正式模式支付测试充值', async () => {
    const h = harness(),
      p = h.page('pages/member/member');
    h.api(() => ({
      mock: false,
      availableBalance: 100,
      topupTiers: [100],
      ledger: [
        { mock: true, walletDelta: 500 },
        { mock: false, walletDelta: 100 },
      ],
      topups: [
        { _id: 'T1', mock: true, status: 'unpaid', expireAt: Date.now() + 100000 },
        { _id: 'T2', mock: false, status: 'unpaid', expireAt: Date.now() + 100000 },
      ],
    }));
    await p.load();
    assert.equal(p.data.ledger.length, 1);
    assert.equal(p.data.topups[0].pending, false);
    assert.equal(p.data.topups[1].pending, true);
  });
  await test('商品标签未确认提交沿用原请求，成功后复打才创建新任务', async () => {
    const h = harness(),
      p = h.page('admin/label-printer/label-printer');
    p.onLoad({ orderId: 'O1' });
    const order = {
      _id: 'O1',
      orderNo: '261117123456789012',
      status: 'paid',
      items: [{ name: '海盐卷', skuName: '小份', qty: 3, refundedQty: 1 }],
    };
    let submissions = 0;
    h.api((action) => {
      if (action === 'createLabelPrintJob') {
        submissions++;
        if (submissions === 1) throw new Error('网络中断');
        return { id: 'J1', status: 'queued', labelCount: 2 };
      }
      return action === 'adminOrder'
        ? order
        : { devices: [{ id: 'D1', name: '标签机', lastSeenAt: Date.now() }], jobs: [] };
    });
    await p.load();
    assert.equal(p.data.order.count, 2);
    assert.equal(p.data.canPrint, true);
    await p.print();
    const firstRequest = h.calls.find((c) => c.action === 'createLabelPrintJob').params;
    assert.ok(firstRequest.requestId);
    assert.equal(p.data.pendingPrint, true);
    eq(h.storage.get('label-print-request:O1'), firstRequest);
    p.setData({ devices: [], canPrint: false });
    await p.print();
    const requests = h.calls.filter((c) => c.action === 'createLabelPrintJob');
    eq(requests[1].params, firstRequest);
    assert.equal(p.data.pendingPrint, false);
    assert.equal(h.storage.get('label-print-request:O1'), null);
    p.setData({ jobs: [{ id: 'J1', status: 'spooled' }] });
    await p.print();
    assert.notEqual(
      h.calls.filter((c) => c.action === 'createLabelPrintJob')[2].params.requestId,
      firstRequest.requestId,
    );
    const reopened = harness();
    reopened.storage.set('label-print-request:O1', firstRequest);
    const restored = reopened.page('admin/label-printer/label-printer');
    restored.onLoad({ orderId: 'O1' });
    assert.equal(restored.data.pendingPrint, true);
    eq(restored.pendingRequest, firstRequest);
  });
  await test('商品标签任务区分未知与队列受理，不能取消正在打印任务', async () => {
    const h = harness(),
      p = h.page('admin/label-printer/label-printer');
    p.onLoad({ orderId: 'O2' });
    h.api((action) =>
      action === 'adminOrder'
        ? { _id: 'O2', status: 'paid', financialLock: 'refund', items: [{ qty: 1 }] }
        : {
            devices: [],
            jobs: [
              { id: 'J1', status: 'printing' },
              { id: 'J2', status: 'uncertain' },
              { id: 'J3', status: 'spooled' },
              { id: 'J4', status: 'queued' },
            ],
          },
    );
    await p.load();
    assert.equal(p.data.canPrint, false);
    eq(
      p.data.jobs.map((j) => j.canCancel),
      [false, false, false, true],
    );
    await p.cancel(ev({ id: 'J2' }));
    assert.equal(h.calls.filter((c) => c.action === 'cancelLabelPrintJob').length, 0);
    assert.equal(p.data.jobs[1].statusText, '打印结果待现场核对');
    assert.equal(p.data.jobs[2].statusText, '已提交电脑打印队列');
    const page = fs.readFileSync(path.join(ROOT, 'admin/label-printer/label-printer.wxml'), 'utf8');
    assert.ok(page.includes('电脑已受理打印，请现场确认标签出纸'));
    const detail = h.page('admin/order/order');
    detail.id = 'O 2';
    detail.printLabels();
    eq(h.events.at(-1), ['navigate', '/admin/label-printer/label-printer?orderId=O%202']);
  });
  await test('北京时间工具与运单状态兼容不随设备时区变化', () => {
    const h = harness(),
      util = h.load(path.join(ROOT, 'utils/util.js'));
    const ts = Date.UTC(2026, 10, 24, 16, 30); // 北京时间 11-25 00:30
    assert.equal(util.cnDate(ts), '2026-11-25');
    assert.equal(util.cnHM(ts), '00:30');
    assert.equal(util.time(ts), '11-25 00:30');
    assert.equal(util.time(ts, true), '2026-11-25 00:30');
    assert.equal(util.cnTs('2026-11-25', '00:30'), ts);
    assert.equal(util.cnTs('2026-11-25', '23:59:59'), Date.UTC(2026, 10, 25, 15, 59, 59));
    assert.equal(util.cnTs('', '10:00'), 0);
    assert.equal(util.cnParts(ts).wd, 3);
    assert.equal(util.statusText({ status: 'paid', logisticsStatus: 'awaiting_pickup' }), '已创建运单 · 待交寄');
    assert.equal(util.statusText({ status: 'paid', shipmentStatus: 'picked_up' }), '配送中');
    assert.equal(util.statusText({ status: 'paid', shipment: { status: 'in_transit' } }), '配送中');
    assert.equal(util.statusText({ status: 'paid', preparationStatus: 'preparing' }), '制作中');
  });
  await test('页面栈接近10层时改用 redirectTo，栈浅时 navigateTo', () => {
    const h = harness(),
      util = h.load(path.join(ROOT, 'utils/util.js'));
    util.navigate('/admin/order/order?id=1');
    eq(h.events.at(-1), ['navigate', '/admin/order/order?id=1']);
    for (let i = 0; i < 9; i++) h.stack.push({});
    util.navigate('/admin/fulfillment/fulfillment');
    eq(h.events.at(-1), ['redirect', '/admin/fulfillment/fulfillment']);
  });
  await test('定时器：请求返回前离开订单页/团购页/首页，不会再建定时器', async () => {
    const h = harness(),
      p = h.page('pages/order/order'),
      d = defer();
    h.api(() => d.promise);
    p.onLoad({ id: 'O1' });
    p.onShow();
    const pending = p.load();
    p.onHide();
    d.resolve({ status: 'paid', items: [] });
    await pending;
    await new Promise((r) => setImmediate(r));
    assert.equal(h.timers.size, 0, '订单页隐藏后不应留下定时器');
    h.api(() => ({ status: 'unpaid', items: [], expireAt: Date.now() + 60000 }));
    p.onShow();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.timers.size, 1, '回到页面只保留一个定时器');
    p.onShow();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.timers.size, 1, '重复 onShow 不叠加定时器');
    p.onUnload();
    assert.equal(h.timers.size, 0);
    const h2 = harness(),
      g = h2.page('pages/group/group'),
      d2 = defer();
    h2.api(() => d2.promise);
    g.onLoad({ id: 'g' });
    g.onShow();
    g.onHide();
    d2.resolve({ _id: 'g', title: '团', startAt: Date.now() - 1000, endAt: Date.now() + 60000, items: [] });
    await new Promise((r) => setImmediate(r));
    assert.equal(h2.timers.size, 0, '团购页隐藏后不应留下定时器');
    assert.equal(g.data.g, null);
    const h3 = harness(),
      home = h3.page('pages/index/index'),
      ready = defer();
    h3.app.ready = ready.promise;
    home.onLoad();
    const shown = home.onShow();
    home.onHide();
    ready.resolve();
    await shown;
    assert.equal(h3.timers.size, 0, '首页在登录完成前切走不应建定时器');
    h3.app.ready = Promise.resolve();
    await home.onShow();
    await home.onShow();
    assert.equal(h3.timers.size, 1, '首页多次 onShow 只保留一个定时器');
    home.onHide();
    assert.equal(h3.timers.size, 0);
  });
  await test('倒计时每秒只提交变化的字段，不整体重提团列表', async () => {
    const h = harness(),
      p = h.page('pages/index/index'),
      now = Date.now();
    // 团 a 截止时间取整点中间，避免跨「小时」边界时文案变化导致用例偶发失败
    h.api(() => ({
      groups: [
        { _id: 'a', startAt: now - 1000, endAt: now + 3 * 86400e3 + 30 * 60e3, items: [{ price: 1 }] },
        { _id: 'b', startAt: now - 1000, endAt: now + 90e3, items: [{ price: 1 }] },
      ],
    }));
    await p.load();
    assert.equal(p.data.groups.length, 2);
    assert.ok(p.data.groups[1].cd);
    const patches = [];
    const raw = p.setData;
    p.setData = (patch) => {
      patches.push(Object.keys(patch));
      raw(patch);
    };
    p.data.groups[1].cd = 'stale';
    p.tick();
    assert.equal(patches.length, 1);
    assert.ok(
      patches[0].every((k) => /^groups\[\d+\]\.(cd|state)$/.test(k)),
      '只应提交倒计时路径：' + patches[0],
    );
    assert.ok(patches[0].includes('groups[1].cd'));
    assert.ok(!patches[0].includes('groups[0].cd'));
    patches.length = 0;
    p.tick();
    assert.ok(patches.length <= 1 && (!patches[0] || !patches[0].includes('groups')), '没有变化时不提交整个数组');
    const g = harness(),
      list = g.page('pages/groups/groups');
    g.api(() => [{ _id: 'x', startAt: now - 1000, endAt: now + 90e3, items: [{ price: 1 }] }]);
    await list.load();
    list.data.list[0].cd = 'stale';
    const keys = [];
    const raw2 = list.setData;
    list.setData = (patch) => {
      keys.push(...Object.keys(patch));
      raw2(patch);
    };
    list.tick();
    eq(keys, ['list[0].cd']);
  });
  await test('订单列表快速切 tab：过期响应丢弃，分页只在采纳时递增', async () => {
    const h = harness(),
      p = h.page('pages/orders/orders'),
      all = defer(),
      unpaid = defer();
    h.api((action, params) => (params.tab === 'all' ? all.promise : unpaid.promise));
    const first = p.reload();
    p.switchTab(ev({ k: 'unpaid' }));
    unpaid.resolve([{ _id: 'U1', status: 'unpaid', items: [] }]);
    await new Promise((r) => setImmediate(r));
    all.resolve([{ _id: 'C1', status: 'completed', items: [] }]);
    await first;
    eq(
      p.data.list.map((o) => o._id),
      ['U1'],
    );
    assert.equal(p.page, 1);
    assert.equal(p.data.loading, false);
    h.api(() => [{ _id: 'U2', status: 'unpaid', items: [] }]);
    await p.fetch();
    eq(
      p.data.list.map((o) => o._id),
      ['U1', 'U2'],
    );
    assert.equal(h.calls.at(-1).params.page, 1);
    const a = harness(),
      admin = a.page('admin/orders/orders'),
      dinein = defer(),
      ship = defer();
    a.api((action, params) => (params.tab === 'dinein' ? dinein.promise : ship.promise));
    const old = admin.reload();
    admin.switchTab(ev({ k: 'ship' }));
    ship.resolve([{ _id: 'S1', status: 'paid', fulfillment: 'express', items: [] }]);
    await new Promise((r) => setImmediate(r));
    dinein.resolve([{ _id: 'D1', status: 'paid', fulfillment: 'dinein', items: [] }]);
    await old;
    eq(
      admin.data.list.map((o) => o._id),
      ['S1'],
    );
    assert.equal(admin.page, 1);
    a.api(() => [{ _id: 'N1', status: 'paid', items: [] }]);
    admin.setData({ tab: 'all' });
    await admin.checkNew();
    eq(
      admin.data.list.map((o) => o._id),
      ['S1'],
      '切换条件后的轮询结果不覆盖当前列表',
    );
  });
  await test('结算携带 quoteToken；QUOTE_CHANGED 确认新金额后用新令牌重提，取消则不下单', async () => {
    const quote = (total, token) => ({
      fulfillment: 'pickup',
      total,
      quoteToken: token,
      options: [{ fulfillment: 'pickup', available: true }],
    });
    const changed = (q) => Object.assign(new Error('报价已变化'), { code: 'QUOTE_CHANGED', data: { quote: q } });
    const setup = () => {
      const h = harness(),
        p = h.page('pages/checkout/checkout');
      p.scope = 'takeout';
      p.token = 'req-1';
      p.setData({ mode: 'takeout', fulfillment: 'pickup', lines: [{ productId: 'p', skuId: 's', qty: 1 }] });
      return { h, p };
    };
    {
      const { h, p } = setup();
      let creates = 0,
        modal;
      h.wx.showModal = (r) => {
        modal = r;
        r.success({ confirm: true });
      };
      h.api((action, params) => {
        if (action === 'checkoutQuote') return quote(100, 'q1');
        if (action === 'createOrder') {
          creates++;
          if (creates === 1) throw changed(quote(120, 'q2'));
          return { _id: 'O1', total: 120 };
        }
        return { paid: true };
      });
      await p.refreshQuote();
      assert.equal(p.data.quote.quoteToken, 'q1');
      await p.submit();
      const orders = h.calls.filter((c) => c.action === 'createOrder');
      assert.equal(orders.length, 2);
      assert.equal(orders[0].params.quoteToken, 'q1');
      assert.equal(orders[1].params.quoteToken, 'q2');
      assert.notEqual(orders[1].params.requestId, orders[0].params.requestId, '新报价换新的防重号');
      assert.ok(
        /¥1(?!\d)/.test(modal.content) && /¥1\.2/.test(modal.content),
        '弹窗显示原金额与新金额：' + modal.content,
      );
      assert.equal(h.calls.filter((c) => c.action === 'payOrder').length, 1);
      eq(h.events.at(-1), ['redirect', '/pages/order/order?id=O1&fresh=1']);
      assert.ok(
        !h.events.some((e) => e[0] === 'toast' && e[1].title === '报价已变化'),
        'QUOTE_CHANGED 不弹通用错误提示',
      );
    }
    {
      const { h, p } = setup();
      h.wx.showModal = (r) => r.success({ confirm: false });
      h.api((action) => {
        if (action === 'checkoutQuote') return quote(100, 'q1');
        if (action === 'createOrder') throw changed(quote(150, 'q3'));
        return { paid: true };
      });
      await p.refreshQuote();
      await p.submit();
      assert.equal(h.calls.filter((c) => c.action === 'createOrder').length, 1);
      assert.equal(h.calls.filter((c) => c.action === 'payOrder').length, 0);
      assert.equal(p.data.quote.total, 150);
      assert.equal(p.data.quote.quoteToken, 'q3');
      assert.equal(p.data.quoteReady, true);
      assert.equal(p.data.submitting, false);
    }
    {
      const { h, p } = setup();
      p.setData({ method: 'balance', wallet: { availableBalance: 100 } });
      h.api((action) => {
        if (action === 'checkoutQuote') return quote(100, 'q1');
        if (action === 'createOrder') throw changed(quote(130, 'q4'));
        return { paid: true };
      });
      await p.refreshQuote();
      await p.submit();
      assert.equal(h.calls.filter((c) => c.action === 'createOrder').length, 1, '新金额超过余额时不再自动重提');
      assert.equal(h.calls.filter((c) => c.action === 'payOrder').length, 0);
      assert.equal(p.data.insufficient, true);
    }
    {
      const { h, p } = setup();
      let modals = 0;
      h.wx.showModal = (r) => {
        modals++;
        r.success({ confirm: false });
      };
      h.api((action) => {
        if (action === 'checkoutQuote') return quote(100, 'q1');
        if (action === 'createOrder') return { _id: 'O9', total: 180 };
        return { paid: true };
      });
      await p.refreshQuote();
      await p.submit();
      assert.equal(modals, 1, '旧后端建单金额与报价不一致时付款前确认');
      assert.equal(h.calls.filter((c) => c.action === 'payOrder').length, 0);
      eq(h.events.at(-1), ['redirect', '/pages/order/order?id=O9']);
    }
    // 评审4 P3-5：报价仅过期、金额不变 → 不弹窗，直接用新凭证重提；过期但金额变了仍要确认
    {
      const { h, p } = setup();
      let modals = 0,
        creates = 0;
      h.wx.showModal = (r) => {
        modals++;
        r.success({ confirm: true });
      };
      const expired = (q) =>
        Object.assign(new Error('报价已过期'), { code: 'QUOTE_CHANGED', data: { reason: 'expired', quote: q } });
      h.api((action) => {
        if (action === 'checkoutQuote') return quote(100, 'q1');
        if (action === 'createOrder') {
          creates++;
          if (creates === 1) throw expired(quote(100, 'q5'));
          return { _id: 'O5', total: 100 };
        }
        return { paid: true };
      });
      await p.refreshQuote();
      await p.submit();
      const orders = h.calls.filter((c) => c.action === 'createOrder');
      assert.equal(modals, 0, '金额未变不弹“费用有更新”');
      assert.equal(orders.length, 2);
      assert.equal(orders[1].params.quoteToken, 'q5');
      assert.equal(h.calls.filter((c) => c.action === 'payOrder').length, 1);
    }
    {
      const { h, p } = setup();
      let modals = 0,
        creates = 0;
      h.wx.showModal = (r) => {
        modals++;
        r.success({ confirm: true });
      };
      const expired = (q) =>
        Object.assign(new Error('报价已过期'), { code: 'QUOTE_CHANGED', data: { reason: 'expired', quote: q } });
      h.api((action) => {
        if (action === 'checkoutQuote') return quote(100, 'q1');
        if (action === 'createOrder') {
          creates++;
          if (creates === 1) throw expired(quote(110, 'q6'));
          return { _id: 'O6', total: 110 };
        }
        return { paid: true };
      });
      await p.refreshQuote();
      await p.submit();
      assert.equal(modals, 1, '过期且金额变化仍需确认');
      assert.equal(h.calls.filter((c) => c.action === 'createOrder').length, 2);
    }
  });
  await test('结算底栏显示缺项与合计，跑腿缺手机号不放行', async () => {
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    p.setData({ mode: 'takeout', fulfillment: 'courier', ship: { name: '顾客', lat: 1, lng: 2 }, goods: 300 });
    p.updateHint();
    assert.equal(p.data.missingHint, '还差：手机号');
    const tpl = fs.readFileSync(path.join(ROOT, 'pages/checkout/checkout.wxml'), 'utf8');
    assert.ok(
      tpl.includes('<price wx:if="{{quote}}" value="{{quote.total}}" size="lg" />'),
      '底栏合计（无报价时待核对，UI5 P3-14）',
    );
    assert.ok(tpl.includes('class="envelope"'));
  });
  await test('店员退款超阈值提示需店主，商品编辑附 stockBase，新建带 requestId 防重复', async () => {
    const h = harness(),
      p = h.page('admin/order/order');
    let modal;
    h.wx.showModal = (r) => {
      modal = r;
      if (r.success) r.success({ confirm: true });
    };
    p.id = 'O1';
    p.setData({ o: { shippingFee: 0, items: [{ productId: 'p', skuId: 's', qty: 1, price: 100 }], status: 'paid' } });
    p.refund();
    p.refundQty(ev({ i: 0 }, { value: '1' }));
    h.api((action) => {
      if (action === 'refundOrder') throw Object.assign(new Error('出错了'), { code: 'NEED_OWNER' });
      return { items: [] };
    });
    await p.submitRefund();
    assert.equal(modal.title, '金额较大，需店主操作');
    assert.equal(p.refundToken, null);
    assert.equal(p.data.busy, false);
    const e = harness(),
      edit = e.page('admin/product-edit/product-edit');
    e.api((action) =>
      action === 'products'
        ? {
            categories: [],
            products: [
              {
                _id: 'P1',
                name: '面包',
                images: [],
                dinein: true,
                skus: [{ id: 's1', name: '默认', price: 500, stock: 7 }],
              },
            ],
          }
        : {},
    );
    await edit.onLoad({ id: 'P1' });
    edit.onSku(ev({ i: 0, k: 'stock' }, { value: '10' }));
    await edit.save();
    const saved = e.calls.find((c) => c.action === 'saveProduct').params;
    assert.equal(saved.product.skus[0].stock, 10);
    assert.equal(saved.product.skus[0].stockBase, 7);
    assert.ok(saved.requestId, '评审2-UI #1：编辑也带请求号');
    const n = harness(),
      create = n.page('admin/product-edit/product-edit');
    let attempts = 0;
    n.api((action) => {
      if (action === 'products') return { categories: [], products: [] };
      if (action === 'saveProduct') {
        attempts++;
        if (attempts === 1) throw new Error('网络不太好');
      }
      return {};
    });
    await create.onLoad({});
    create.onInput(ev({ k: 'name' }, { value: '新面包' }));
    create.onSku(ev({ i: 0, k: 'price' }, { value: '5' }));
    await create.save();
    await create.save();
    const tries = n.calls.filter((c) => c.action === 'saveProduct');
    assert.equal(tries.length, 2);
    assert.ok(tries[0].params.requestId);
    assert.equal(tries[1].params.requestId, tries[0].params.requestId);
    const busy = harness(),
      dup = busy.page('admin/product-edit/product-edit');
    dup.setData({ saving: true });
    await dup.save();
    assert.equal(busy.calls.length, 0);
  });
  await test('测试模式横幅：模拟支付时显示，每个页面都挂载（后台首页另有详细提示）', async () => {
    const h = harness(),
      banner = h.page('components/mock-banner/mock-banner');
    h.app.globalData.mockPay = false;
    banner.refresh();
    await h.app.ready;
    assert.equal(banner.data.show, false);
    const ready = defer();
    h.app.ready = ready.promise;
    banner.refresh();
    assert.equal(banner.data.show, false);
    h.app.globalData.mockPay = true;
    ready.resolve();
    await ready.promise;
    await new Promise((r) => setImmediate(r));
    assert.equal(banner.data.show, true, '登录返回 mockPay 后刷新为显示');
    const tpl = fs.readFileSync(path.join(ROOT, 'components/mock-banner/mock-banner.wxml'), 'utf8');
    assert.ok(/wx:if="\{\{show\}\}"/.test(tpl) && tpl.includes('测试模式'));
    assert.equal(appConfig.usingComponents['mock-banner'], '/components/mock-banner/mock-banner');
    const routes = appConfig.pages.concat(
      packages.flatMap((p) => p.pages.map((r) => p.root.replace(/\/$/, '') + '/' + r)),
    );
    for (const route of routes)
      if (route !== 'admin/index/index')
        assert.ok(
          fs.readFileSync(path.join(ROOT, route + '.wxml'), 'utf8').includes('<mock-banner'),
          route + ' 缺少测试模式横幅',
        );
    assert.ok(fs.readFileSync(path.join(ROOT, 'admin/index/index.wxml'), 'utf8').includes('d.mockPay'));
  });
  await test('商品列表快速改库存走 adjustProductStock 并带 expectedStock，库存已变化时提示并刷新', async () => {
    const h = harness(),
      p = h.page('admin/products/products');
    let loads = 0;
    const product = {
      _id: 'P1',
      name: '面包',
      categoryId: 'c',
      skus: [{ id: 's1', name: '默认', price: 500, stock: 7 }],
    };
    h.api((action) => {
      if (action === 'products') {
        loads++;
        return { categories: [{ _id: 'c', name: '欧包' }], products: [JSON.parse(JSON.stringify(product))] };
      }
      return { _id: 'P1', skuId: 's1', stock: 12 };
    });
    await p.load();
    h.wx.showModal = (r) => r.success({ confirm: true, content: '12' });
    await p.quickStock(ev({ id: 'P1' }));
    await new Promise((r) => setImmediate(r));
    const call = h.calls.find((c) => c.action === 'adjustProductStock');
    eq(call.params, { id: 'P1', skuId: 's1', stock: 12, expectedStock: 7 });
    assert.ok(!h.calls.some((c) => c.action === 'saveProduct'), '不再用 saveProduct 整体覆盖库存');
    eq(call.opts.quietCodes, ['STOCK_CHANGED']);
    h.api((action) => {
      if (action === 'products') {
        loads++;
        return { categories: [], products: [product] };
      }
      throw Object.assign(new Error('库存已经变化（现在是5）'), { code: 'STOCK_CHANGED' });
    });
    const before = loads;
    let shown;
    h.wx.showModal = (r) => {
      if (r.editable) r.success({ confirm: true, content: '' });
      else shown = r;
    };
    await p.quickStock(ev({ id: 'P1' }));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.calls.filter((c) => c.action === 'adjustProductStock').at(-1).params.stock, null, '留空表示不限量');
    assert.equal(shown.title, '库存刚刚变了');
    assert.ok(loads > before, '库存冲突后自动刷新');
  });
  await test('余额对账分批未完成时显示「进行中」与继续核对，完成后显示差异数', async () => {
    const h = harness(),
      p = h.page('admin/finance/finance');
    h.api(() => ({ checked: 50, pending: [], differences: [], done: false }));
    await p.check();
    assert.ok(/进行中/.test(p.data.reconcile.statusText));
    assert.equal(p.data.reconcile.done, false);
    const tpl = fs.readFileSync(path.join(ROOT, 'admin/finance/finance.wxml'), 'utf8');
    assert.ok(tpl.includes("'继续核对'") && tpl.includes('reconcile.statusText'));
    h.api(() => ({
      checked: 120,
      pending: ['u1'],
      differences: [{ openid: 'u2', balance: 100, ledgerBalance: 90 }],
      done: true,
    }));
    await p.check();
    assert.ok(/1 位核对时余额有变动/.test(p.data.reconcile.statusText));
    h.api(() => ({
      checked: 120,
      pending: [],
      differences: [{ openid: 'u2', balance: 100, ledgerBalance: 90 }],
      done: true,
    }));
    await p.check();
    assert.equal(p.data.reconcile.statusText, '已核对 120 位顾客，1 项差异');
  });
  await test('原手绘 hero.png 只作素材保留：页面不引用，打包时排除（只用派生的 hero-logo.png）', () => {
    const project = JSON.parse(fs.readFileSync(path.join(ROOT, '../project.config.json'), 'utf8'));
    assert.ok(
      (project.packOptions.ignore || []).some((r) => r.type === 'file' && r.value === 'images/hero.png'),
      'packOptions.ignore 应排除 images/hero.png',
    );
    assert.ok(fs.existsSync(path.join(ROOT, 'images/hero.png')), '原素材保留，不删除不覆盖');
    for (const file of files(ROOT).filter((f) => /\.(wxml|wxss|js|json)$/.test(f)))
      assert.ok(
        !/\/images\/hero\.png|images\/hero\.png/.test(fs.readFileSync(file, 'utf8')),
        path.relative(ROOT, file) + ' 仍引用 hero.png',
      );
    assert.ok(fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8').includes('/images/hero-logo.png'));
  });
  await test('测试选桌只对店员开放（tableList 为店员接口），顾客在体验版也走扫码', () => {
    const h = harness(),
      p = h.page('pages/menu/menu');
    let scanned = 0;
    h.wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: 'trial' } });
    h.wx.scanCode = () => {
      scanned++;
    };
    h.app.globalData.isAdmin = false;
    p.scanTable();
    assert.equal(h.calls.filter((c) => c.action === 'tableList').length, 0);
    assert.equal(scanned, 1);
    h.app.globalData.isAdmin = true;
    h.api(() => []);
    p.scanTable();
    assert.equal(h.calls.filter((c) => c.action === 'tableList').length, 1);
    assert.equal(scanned, 1);
  });
  await test('sitemap 只收录公开页面，后台与交易页不收录', () => {
    const sitemap = JSON.parse(fs.readFileSync(path.join(ROOT, 'sitemap.json'), 'utf8'));
    const rules = sitemap.rules;
    const last = rules.at(-1);
    assert.equal(last.action, 'disallow');
    assert.equal(last.page, '*');
    const allowed = rules.filter((r) => r.action === 'allow').map((r) => r.page);
    for (const page of allowed)
      assert.ok(!/^admin\/|checkout|pages\/order\/|member|mine|orders/.test(page), '不应收录 ' + page);
    assert.ok(allowed.includes('pages/index/index'));
  });
  // ===== UI 第二轮（RU1–RU26）：加载/错误态、结算引导、读屏语义、令牌与对比度 =====
  await test('RU1 顾客订单列表：失败显示错误与重试而不是“还没有订单”，同 tab 刷新失败保留旧列表', async () => {
    const h = harness(),
      p = h.page('pages/orders/orders');
    h.api(() => {
      throw new Error('网络不太好');
    });
    await p.reload();
    assert.equal(p.data.loadError, '网络不太好');
    assert.equal(p.data.list.length, 0);
    assert.equal(p.data.loading, false);
    h.api(() => [{ _id: 'O1', status: 'paid', items: [] }]);
    p.retry();
    await new Promise((r) => setImmediate(r));
    eq(
      p.data.list.map((o) => o._id),
      ['O1'],
    );
    assert.equal(p.data.loadError, '');
    h.api(() => {
      throw new Error('超时');
    });
    await p.reload();
    eq(
      p.data.list.map((o) => o._id),
      ['O1'],
      '同一 tab 刷新失败不清空已加载的订单',
    );
    assert.equal(p.data.loadError, '超时');
    p.switchTab(ev({ k: 'done' }));
    await new Promise((r) => setImmediate(r));
    assert.equal(p.data.list.length, 0, '切到别的 tab 失败时不留上一个 tab 的订单');
    const tpl = fs.readFileSync(path.join(ROOT, 'pages/orders/orders.wxml'), 'utf8');
    assert.ok(tpl.indexOf('loadError && !list.length') < tpl.indexOf('还没有订单'), '失败分支在空列表分支之前');
    assert.ok(/wx:elif="\{\{!loading && !list.length\}\}" text="还没有订单"/.test(tpl));
    const a = harness(),
      admin = a.page('admin/orders/orders');
    a.api(() => {
      throw new Error('断网');
    });
    await admin.reload();
    assert.equal(admin.data.loadError, '断网');
    assert.ok(
      fs.readFileSync(path.join(ROOT, 'admin/orders/orders.wxml'), 'utf8').includes('catchtap="goFulfillment"'),
      'RU17 去发货直达发货页',
    );
    admin.goFulfillment();
    eq(a.events.at(-1), ['navigate', '/admin/fulfillment/fulfillment']);
    admin.goFulfillment(ev({ id: 'o9' }));
    eq(a.events.at(-1), ['navigate', '/admin/fulfillment/fulfillment?orderId=o9']);
  });
  await test('RU2 后台首页：数据未到不显示 ¥0/全关开关，失败给重试，设置失败不显示开关；暂停接单需确认', async () => {
    const h = harness(),
      p = h.page('admin/index/index');
    const tpl = fs.readFileSync(path.join(ROOT, 'admin/index/index.wxml'), 'utf8');
    assert.ok(
      tpl.includes('wx:if="{{!d && !loadError}}" class="state-loading"') && tpl.includes('<empty wx:elif="{{!d}}"'),
      '骨架与错误态包住数据',
    );
    assert.ok(tpl.indexOf('state-loading') < tpl.indexOf('todayIncome'), '收入数字在数据分支内');
    assert.equal(
      (tpl.match(/<switch [^>]*disabled="\{\{!settings \|\| switching\}\}"/g) || []).length,
      4,
      '四个接单开关在设置到达前禁用',
    );
    h.api(() => {
      throw new Error('网络不太好');
    });
    await p.load();
    assert.equal(p.data.d, null);
    assert.equal(p.data.loadError, '网络不太好');
    h.api((action) => {
      if (action === 'settings') throw new Error('超时');
      return { todayIncome: 100 };
    });
    await p.load();
    assert.equal(p.data.d.todayIncome, 100);
    assert.equal(p.data.settings, null);
    assert.equal(p.data.settingsError, true);
    h.api((action) => (action === 'settings' ? { dineinOpen: true } : { todayIncome: 100 }));
    await p.load();
    assert.equal(p.data.settingsError, false);
    assert.equal(p.data.settings.dineinOpen, true);
    let modal;
    h.wx.showModal = (r) => {
      modal = r;
      r.success({ confirm: false });
    };
    await p.toggle(ev({ key: 'dineinOpen' }, { value: false }));
    assert.ok(/暂停/.test(modal.title));
    assert.equal(h.calls.filter((c) => c.action === 'saveSettings').length, 0, '取消确认不保存');
    assert.equal(p.data.settings.dineinOpen, true, '开关拨回原状态');
    h.wx.showModal = (r) => r.success({ confirm: true });
    h.api(() => ({ dineinOpen: true, pickupOpen: true }));
    await p.toggle(ev({ key: 'pickupOpen' }, { value: true }));
    assert.equal(h.calls.filter((c) => c.action === 'saveSettings').length, 1, '打开不需要确认');
    const h403 = harness(),
      back = h403.page('admin/index/index');
    h403.api(() => {
      throw Object.assign(new Error('无权限'), { code: 403 });
    });
    await back.load();
    eq(h403.events.at(-1), ['back']);
  });
  await test('RU3 首页、会员、商品管理、营业数据：失败有可见的重试，不是一片空白或静默', async () => {
    const h = harness(),
      home = h.page('pages/index/index');
    h.api(() => {
      throw new Error('x');
    });
    await home.load();
    assert.equal(home.data.homeError, true);
    h.api(() => ({ groups: [], featured: [] }));
    home.retryHome();
    await new Promise((r) => setImmediate(r));
    assert.equal(home.data.homeError, false);
    assert.ok(fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8').includes('bindtap="retryHome"'));
    const cases = [
      ['pages/member/member', 'error', 'wx:if="{{!wallet && !error}}" class="state-loading"'],
      ['admin/products/products', 'loadError', 'wx:if="{{!loaded && !loadError}}" class="state-loading"'],
      ['admin/stats/stats', 'loadError', 'wx:if="{{!s && !loadError}}" class="state-loading"'],
    ];
    for (const [route, key, skeleton] of cases) {
      const x = harness(),
        page = x.page(route);
      x.api(() => {
        throw new Error('断网');
      });
      await page.load();
      assert.equal(page.data[key], '断网', route + ' 失败信息');
      const tpl = fs.readFileSync(path.join(ROOT, route + '.wxml'), 'utf8');
      assert.ok(tpl.includes(skeleton), route + ' 首次加载骨架');
      assert.ok(
        /<empty wx:elif=[^>]*plain="\{\{true\}\}"[^>]*>\s*<view class="btn small ghost"[^>]*bindtap="load"/.test(tpl),
        route + ' 失败态带重新加载',
      );
    }
  });
  await test('RU6–8 结算：缺桌码给按钮，未就绪点付款提示缺项并滚到该项，不可用方式不切换', async () => {
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    let scrolled;
    h.wx.pageScrollTo = (o) => {
      scrolled = o.selector;
    };
    h.app.globalData.tableId = '';
    p.setData({ mode: 'dinein', fulfillment: 'dinein', source: 'menu', quoteReady: false, quoting: false });
    p.updateHint();
    await p.submit();
    assert.equal(h.calls.filter((c) => c.action === 'createOrder').length, 0);
    assert.ok(h.events.some((e) => e[0] === 'toast' && e[1].title === '还差：桌码'));
    assert.equal(scrolled, '#need-table');
    p.setData({ mode: 'takeout', fulfillment: 'courier', ship: { name: '顾客', lat: 1, lng: 2 } });
    p.updateHint();
    await p.submit();
    assert.equal(scrolled, '#need-phone');
    p.setData({ quoting: true });
    scrolled = null;
    await p.submit();
    assert.equal(scrolled, null, '核对费用中只提示稍等');
    const tpl = fs.readFileSync(path.join(ROOT, 'pages/checkout/checkout.wxml'), 'utf8');
    assert.ok(
      tpl.includes('disabled="{{submitting}}"') && !tpl.includes('!quoteReady}}" loading'),
      '付款按钮只在提交中禁用',
    );
    assert.ok(tpl.includes('扫桌上的二维码') && tpl.includes('class="small hint'), '缺桌码按钮与两行缺项提示');
    for (const id of ['table', 'location', 'name', 'phone', 'address', 'fulfill'])
      assert.ok(tpl.includes('id="need-' + id + '"'), '缺项锚点 ' + id);
    p.setData({
      quoting: false,
      fulfillment: 'pickup',
      options: [
        { fulfillment: 'pickup', available: true },
        { fulfillment: 'courier', available: false, reason: '超出配送范围' },
      ],
    });
    p.chooseFulfillment(ev({ f: 'courier' }));
    assert.equal(p.data.fulfillment, 'pickup', '不可用方式不切换');
    assert.equal(h.events.at(-1)[1].title, '超出配送范围');
    assert.ok(tpl.includes("item.available === false ? 'off' : ''"), '不可用方式有置灰样式');
  });
  await test('RU9 跑腿：地图位置与门牌分开，改门牌不改标题，提交仍拼成原 detail 字段', async () => {
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    p.scope = 'takeout';
    p.token = 't';
    h.wx.chooseLocation = (o) =>
      o.success({ latitude: 1, longitude: 2, address: '北京市朝阳区某路 8 号', name: '某小区' });
    p.setData({ mode: 'takeout', fulfillment: 'courier', ship: { name: '顾客', phone: '13800000000', room: '' } });
    h.api(() => ({ fulfillment: 'courier', total: 100, options: [{ fulfillment: 'courier', available: true }] }));
    p.chooseShipLocation();
    p.onShipInput(ev({ k: 'room' }, { value: '3 栋 502' }));
    assert.equal(p.data.ship.address, '北京市朝阳区某路 8 号');
    assert.equal(p.data.ship.poiName, '某小区');
    assert.equal(p.data.ship.room, '3 栋 502');
    const payload = p.payload().address;
    assert.equal(payload.detail, '北京市朝阳区某路 8 号 某小区 3 栋 502');
    eq(Object.keys(payload).sort(), ['detail', 'lat', 'lng', 'name', 'phone', 'poiName']);
    p.onShipInput(ev({ k: 'room' }, { value: '' }));
    assert.equal(p.data.ship.poiName, '某小区', '清空门牌不影响地图位置');
    const legacy = harness();
    legacy.storage.set('last_ship', { name: 'A', phone: '13800000000', detail: '旧地址 小区', lat: 1, lng: 2 });
    const old = legacy.page('pages/checkout/checkout');
    legacy.api(() => ({ total: 1, options: [] }));
    await old.onLoad({ mode: 'takeout', fulfillment: 'courier' });
    assert.equal(old.data.ship.address, '旧地址 小区');
    assert.equal(old.data.ship.room, '');
    assert.equal(old.payload().address.detail, '旧地址 小区');
    const tpl = fs.readFileSync(path.join(ROOT, 'pages/checkout/checkout.wxml'), 'utf8');
    assert.ok(tpl.includes('value="{{ship.room}}" data-k="room"') && !tpl.includes('value="{{ship.detail}}"'));
  });
  await test('RU15/RU26 后台退款数量用 stepper 夹在可退范围；店员入口卡片 ?join=1 打开入口', async () => {
    const tpl = fs.readFileSync(path.join(ROOT, 'admin/order/order.wxml'), 'utf8');
    assert.ok(
      /<stepper value="\{\{item.selectedQty\}\}" min="0" max="\{\{item.maxQty\}\}"[^>]*bind:change="refundQty"/.test(
        tpl,
      ),
    );
    assert.ok(!tpl.includes('qty-input'));
    assert.ok(
      tpl.includes('placeholder="省"') && tpl.includes('type="number" maxlength="11" value="{{changeAddress.phone}}"'),
    );
    const h = harness(),
      p = h.page('admin/order/order');
    p.setData({ refundLines: [{ maxQty: 2, selectedQty: 0, price: 100, qty: 2 }], o: { items: [], shippingFee: 0 } });
    p.refundQty(ev({ i: 0 }, { value: 5, delta: 1 }));
    assert.equal(p.data.refundLines[0].selectedQty, 2);
    const m = harness(),
      mine = m.page('pages/mine/mine');
    mine.onLoad({ join: '1' });
    assert.equal(mine.data.joinOpen, true);
    await mine.join();
    assert.equal(m.calls.length, 0, '没填邀请码不提交');
    const s = harness(),
      staff = s.page('admin/staff/staff');
    eq(staff.onShareAppMessage().path, '/pages/mine/mine?join=1');
  });
  await test('RU4/RU21 读屏最小集：stepper、弹层、底栏、自绘复选、选择项都有语义', () => {
    const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const stepper = read('components/stepper/stepper.wxml');
    assert.ok(stepper.includes('减少一份') && stepper.includes('加一份') && stepper.includes('aria-role="button"'));
    const sheet = read('components/sheet/sheet.wxml');
    assert.ok(
      sheet.includes('aria-role="dialog"') &&
        sheet.includes('aria-hidden="{{!show}}"') &&
        sheet.includes('aria-label="关闭"') &&
        sheet.includes('class="grip"'),
    );
    const bar = read('custom-tab-bar/index.wxml');
    assert.ok(bar.includes('aria-role="tab"') && bar.includes('aria-selected="{{selected === index}}"'));
    for (const rel of [
      'admin/fulfillment/fulfillment.wxml',
      'admin/group-edit/group-edit.wxml',
      'admin/group-summary/group-summary.wxml',
    ])
      assert.ok(read(rel).includes('aria-role="checkbox"'), rel + ' 自绘复选');
    assert.ok(
      read('pages/checkout/checkout.wxml').includes('aria-role="radio"') &&
        read('pages/order/order.wxml').includes('aria-role="radio"'),
    );
    assert.ok(!read('pages/order/order.wxml').includes('取 餐 号'), '取餐号不用空格拉开');
    const all = files(ROOT)
      .filter((f) => f.endsWith('.wxml'))
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');
    assert.ok((all.match(/aria-/g) || []).length >= 100, 'aria 标注数量');
  });
  await test('RU5/RU10–12/RU25 令牌、对比度、点按反馈与 WXML 可维护性静态规则', () => {
    const app = fs.readFileSync(path.join(ROOT, 'app.wxss'), 'utf8');
    const tok = (name) => {
      const m = app.match(new RegExp('--' + name + ':\\s*(#[0-9a-fA-F]{6})'));
      assert.ok(m, '缺少颜色令牌 --' + name);
      return m[1];
    };
    // WCAG 2.x 相对亮度
    const linear = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    const lum = (hex) => {
      const c = [1, 3, 5].map((i) => linear(parseInt(hex.slice(i, i + 2), 16) / 255));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (a, b) => {
      const x = lum(tok(a)),
        y = lum(tok(b));
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    };
    for (const [fg, bg] of [
      ['ink', 'paper'],
      ['ink-2', 'paper-2'],
      ['muted', 'paper'],
      ['muted', 'card'],
      ['sky-ink', 'paper'],
      ['sky-ink', 'card'],
      ['stamp-ink', 'paper'],
      ['stamp-ink', 'card'],
      ['leaf', 'card'],
    ])
      assert.ok(ratio(fg, bg) >= 4.5, fg + ' / ' + bg + ' 文字对比度 ' + ratio(fg, bg).toFixed(2));
    for (const [fg, bg] of [
      ['line-ui', 'paper'],
      ['line-ui', 'card'],
      ['line-ui', 'paper-2'],
      ['crust-deep', 'paper-2'],
    ])
      assert.ok(ratio(fg, bg) >= 3, fg + ' / ' + bg + ' 非文字对比度 ' + ratio(fg, bg).toFixed(2));
    const rule = (sel) => {
      const m = app.match(new RegExp('\\n' + sel.replace(/\./g, '\\.') + '\\s*\\{([^}]*)\\}'));
      assert.ok(m, '缺少规则 ' + sel);
      return m[1];
    };
    assert.ok(!/opacity/.test(rule('.stamp')) && /--stamp-ink/.test(rule('.stamp')), '盖章不降透明度、字用 stamp-ink');
    assert.ok(!/opacity/.test(rule('.choice.off')) && /dashed/.test(rule('.choice.off')), '不可选项用虚线不降透明度');
    assert.ok(/--line-ui/.test(rule('.choice')), '未选中选项边框用 --line-ui');
    assert.ok(/--muted/.test(rule('.placeholder')));
    const wxss = files(ROOT).filter((f) => f.endsWith('.wxss') && !f.includes(path.sep + 'styles' + path.sep));
    for (const f of wxss) {
      const code = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      assert.ok(!/font-size:\s*\d+rpx/.test(code), path.relative(ROOT, f) + ': 字号请用 --fs-* 令牌');
    }
    const menu = fs.readFileSync(path.join(ROOT, 'pages/menu/menu.wxss'), 'utf8'),
      sheet = fs.readFileSync(path.join(ROOT, 'components/sheet/sheet.wxss'), 'utf8');
    assert.ok(
      menu.includes('bottom: var(--tray-bottom)') &&
        menu.includes('height: var(--tray-h)') &&
        sheet.includes('var(--tray-bottom'),
      '托盘与抽屉由布局令牌推出',
    );
    assert.ok(
      fs.readFileSync(path.join(ROOT, 'pages/menu/menu.wxml'), 'utf8').indexOf('<mock-banner') >
        fs.readFileSync(path.join(ROOT, 'pages/menu/menu.wxml'), 'utf8').indexOf('<view class="page">'),
      'RU16 菜单页横幅在 flex 列内',
    );
    let taps = 0,
      hovered = 0;
    for (const f of files(ROOT).filter((x) => x.endsWith('.wxml'))) {
      const code = fs.readFileSync(f, 'utf8').replace(/<!--[\s\S]*?-->/g, ''),
        rel = path.relative(ROOT, f);
      code
        .split('\n')
        .forEach((line, i) =>
          assert.ok(line.length <= 240, rel + ':' + (i + 1) + ' 行长 ' + line.length + ' 超过 240，请按元素换行'),
        );
      for (const m of code.matchAll(
        /\{\{[\s\S]*?\}\}|(?:color|indicator-color|indicator-active-color)="(#[0-9a-fA-F]{3,8})"/g,
      ))
        assert.ok(!m[1], rel + ': WXML 里不要写死颜色 ' + m[1] + '，用 /utils/theme.wxs');
      for (const m of code.matchAll(/<(?:view|text)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/g))
        if (/\b(?:bind|catch):?tap=/.test(m[1])) {
          taps++;
          if (/hover-class=/.test(m[1])) hovered++;
        }
    }
    assert.ok(hovered / taps >= 0.95, '点按反馈覆盖率 ' + hovered + '/' + taps);
  });
  await test('R2 P3-10 满减与运费规则只有店主能改：店员保存不提交这些字段、输入框禁用', async () => {
    const S = {
      notice: '',
      shippingFee: 1000,
      freeShippingOver: 0,
      fullReduceTiers: [{ over: 10000, off: 1000 }],
      deliveryTiers: [{ maxM: 3000, fee: 500 }],
      deliveryMaxM: 5000,
      deliveryFreeOver: 0,
      openingHours: [],
      memberLevels: [],
      topupTiers: [],
      heroProductIds: [],
    };
    for (const owner of [false, true]) {
      const h = harness();
      h.app.globalData.isOwner = owner;
      h.api((action) =>
        action === 'settings' ? JSON.parse(JSON.stringify(S)) : action === 'products' ? { products: [] } : S,
      );
      const p = h.page('admin/settings/settings');
      p.trackEdits = () => {};
      p.clearDirty = () => {};
      await p.onLoad();
      await p.save();
      const sent = h.calls.find((c) => c.action === 'saveSettings').params.settings;
      for (const k of ['shippingFee', 'freeShippingOver', 'fullReduceTiers', 'deliveryTiers', 'deliveryFreeOver'])
        assert.equal(k in sent, owner, k);
      assert.equal('deliveryMaxM' in sent, true);
    }
    const tpl = fs.readFileSync(path.join(ROOT, 'admin/settings/settings.wxml'), 'utf8');
    for (const k of [
      'shippingFee',
      'freeShippingOver',
      'item.over',
      'item.off',
      'item.maxKm',
      'item.fee',
      'deliveryFreeYuan',
    ])
      assert.ok(tpl.includes('disabled="{{!isOwner}}" value="{{' + k + '}}"'), k);
    assert.ok(
      tpl.includes('wx:if="{{isOwner}}" class="op mt-2" bindtap="addReduce"') &&
        tpl.includes('wx:if="{{isOwner}}" class="op mt-2" bindtap="addTier"'),
    );
  });
  await test('R2 P2-3 首页资金告警逐条列出「已收钱但卡住」等事项', async () => {
    const h = harness(),
      p = h.page('admin/index/index');
    h.app.login = async () => ({ isOwner: true });
    const items = [
      '1 笔改单补款已付但改单未生效',
      '2 笔余额已扣但订单未落账',
      '1 笔已发起微信付款超时未核对（可能已收款未入账）',
    ];
    h.api((action) => (action === 'fundsAlerts' ? { count: 3, items, text: items.join('；') } : {}));
    await p.load();
    eq(p.data.fundsAlert.items, items);
    const tpl = fs.readFileSync(path.join(ROOT, 'admin/index/index.wxml'), 'utf8');
    assert.ok(
      tpl.includes('wx:for="{{fundsAlert.items}}"') && tpl.includes('wx:if="{{!fundsAlert.items}}"'),
      '逐条列出，旧后端只有 text 时兜底',
    );
  });
  await test('评审3 P2-2 后台首页逐条提醒内部调用被拒（来源云函数 + 原因），店员和店主都能看到', async () => {
    for (const owner of [true, false]) {
      const h = harness(),
        p = h.page('admin/index/index');
      h.app.login = async () => ({ isOwner: owner });
      const alerts = [
        { source: 'payNotify', reason: 'mismatch', text: 'payNotify 的 INTERNAL_KEY 与 api 不一致' },
        { source: 'fulfillmentWorker', reason: 'missing', text: 'fulfillmentWorker 没带内部密钥' },
      ];
      h.api((action) => (action === 'dashboard' ? { internalAuthAlerts: alerts } : {}));
      await p.load();
      eq(p.data.d.internalAuthAlerts, alerts);
    }
    const tpl = fs.readFileSync(path.join(ROOT, 'admin/index/index.wxml'), 'utf8');
    assert.ok(
      tpl.includes('wx:if="{{d.internalAuthAlerts && d.internalAuthAlerts.length}}"') &&
        tpl.includes('wx:for="{{d.internalAuthAlerts}}" wx:key="source"') &&
        tpl.includes('{{item.text}}'),
      '逐条列出',
    );
  });
  await test('评审3 P2-9 后台首页在 timerOk 之外单独提醒“维护任务异常”，逐条列出子任务', async () => {
    const h = harness(),
      p = h.page('admin/index/index');
    const alerts = [{ task: 'finance', fails: 3, text: '退款核对与资金对账连续失败 3 轮：boom' }];
    h.api((action) => (action === 'dashboard' ? { timerOk: true, maintenanceAlerts: alerts } : {}));
    await p.load();
    eq(p.data.d.maintenanceAlerts, alerts);
    const tpl = fs.readFileSync(path.join(ROOT, 'admin/index/index.wxml'), 'utf8');
    assert.ok(
      tpl.includes('wx:if="{{d.maintenanceAlerts && d.maintenanceAlerts.length}}"') &&
        tpl.includes('维护任务异常') &&
        tpl.includes('wx:for="{{d.maintenanceAlerts}}" wx:key="task"'),
    );
    assert.ok(tpl.indexOf('d.timerOk === false') < tpl.indexOf('d.maintenanceAlerts'), '与心跳提醒并列、互不替代');
  });
  await test('R2 P2-2 资金页核对微信对账单：一致、差异与下载失败分别提示', async () => {
    const h = harness(),
      p = h.page('admin/finance/finance');
    h.api((action) =>
      action === 'wechatBillReconcile'
        ? {
            day: '20261125',
            status: 'done',
            anomalyCount: 1,
            anomalies: [{ kind: 'wx_paid_local_unpaid', ref: 'T1', expected: 100 }],
            totals: { tradeRows: 3, refundRows: 1 },
          }
        : {},
    );
    await p.checkWechatBill();
    assert.ok(p.data.wxBill.warn && /1 项差异/.test(p.data.wxBill.statusText));
    assert.equal(p.data.wxBill.anomalies[0].text, '微信已收款、本程序未入账');
    h.api(() => ({ day: '20261125', status: 'unavailable', error: '云支付没有下载对账单接口' }));
    await p.checkWechatBill();
    assert.ok(p.data.wxBill.warn && /商户平台/.test(p.data.wxBill.statusText));
    assert.ok(
      fs.readFileSync(path.join(ROOT, 'admin/finance/finance.wxml'), 'utf8').includes('bindtap="checkWechatBill"'),
    );
  });
  // ===== 评审2-UI 第三轮回归用例（#编号对应 docs/审计/评审2-UI.md） =====
  await test('评审2-UI #1/#16/#31 商品编辑：成功后保持禁用、编辑带请求号、加载失败与找不到商品有错误态', async () => {
    const h = harness();
    const product = {
      _id: 'p1',
      name: '卷',
      subtitle: '',
      description: '',
      images: [],
      categoryId: 'c1',
      dinein: true,
      pickup: true,
      delivery: true,
      mail: false,
      onSale: true,
      sort: 0,
      skus: [{ id: 's', name: '默认', price: 1200, stock: 5 }],
    };
    let fail = false;
    h.api(async (action) => {
      if (action === 'products') {
        if (fail) throw Object.assign(new Error('网络不太好，请重试'), {});
        return { categories: [{ _id: 'c1', name: '欧包' }], products: [product] };
      }
      return { _id: 'p1' };
    });
    const p = h.page('admin/product-edit/product-edit');
    p.onLoad({ id: 'p1' });
    await new Promise((r) => setImmediate(r));
    assert.equal(p.data.loaded, true);
    assert.equal(p.data.skus[0].stockBase, 5);
    p.onSku(ev({ i: 0, k: 'stock' }, { value: '8' }));
    await p.save();
    await p.save();
    const saves = h.calls.filter((c) => c.action === 'saveProduct');
    assert.equal(saves.length, 1, '成功后再点保存不会再发请求');
    assert.ok(/^product-edit/.test(saves[0].params.requestId), '编辑也带请求号');
    assert.equal(saves[0].params.product.skus[0].stockBase, 5);
    assert.equal(p.data.saved, true);
    assert.equal(p.data.saving, false);
    // 网络失败保留请求号，业务拒绝换新号
    const h2 = harness();
    let mode = 'net';
    h2.api(async (action) => {
      if (action === 'products') return { categories: [], products: [product] };
      if (mode === 'net') throw new Error('x');
      throw Object.assign(new Error('库存已经变化'), { code: 'STOCK_CHANGED' });
    });
    const p2 = h2.page('admin/product-edit/product-edit');
    p2.onLoad({ id: 'p1' });
    await new Promise((r) => setImmediate(r));
    await p2.save();
    const r1 = p2.saveRequestId;
    assert.ok(r1);
    assert.equal(p2.data.saving, false);
    await p2.save();
    assert.equal(
      h2.calls.filter((c) => c.action === 'saveProduct')[1].params.requestId,
      r1,
      '网络不确定时沿用同一请求号去重',
    );
    mode = 'biz';
    await p2.save();
    assert.equal(p2.saveRequestId, null, '业务拒绝后换新请求号');
    // 找不到商品 / 加载失败
    const h3 = harness();
    h3.api(async () => ({ categories: [], products: [] }));
    const p3 = h3.page('admin/product-edit/product-edit');
    p3.onLoad({ id: 'gone' });
    await new Promise((r) => setImmediate(r));
    assert.ok(p3.data.loadError && p3.data.missing);
    await p3.save();
    assert.equal(h3.calls.filter((c) => c.action === 'saveProduct').length, 0, '找不到商品时不能保存');
    const h4 = harness();
    h4.api(async () => {
      throw new Error('x');
    });
    const p4 = h4.page('admin/product-edit/product-edit');
    p4.onLoad({ id: 'p1' });
    await new Promise((r) => setImmediate(r));
    assert.ok(p4.data.loadError && !p4.data.missing);
    await p4.save();
    assert.equal(h4.calls.filter((c) => c.action === 'saveProduct').length, 0);
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/product-edit/product-edit.wxml'), 'utf8');
    assert.ok(
      /wx:elif="\{\{loadError\}\}"/.test(wxml) && /bindtap="load"/.test(wxml) && /saved/.test(wxml),
      '错误态和保存后禁用在页面上',
    );
    // #31 未保存离开提醒（行为：改动后开启一次离开确认，带说明文案）
    const h5 = harness(),
      p5 = h5.page('admin/product-edit/product-edit'),
      alerts = [];
    h5.wx.enableAlertBeforeUnload = (o) => alerts.push(o);
    p5.markDirty();
    p5.markDirty();
    assert.equal(alerts.length, 1, '#31 未保存离开提醒只开一次');
    assert.match(alerts[0].message, /还没保存/);
  });
  await test('评审2-UI #17 改单报价失效按错误码作废旧预览，不再靠文案正则', async () => {
    // 用错误码判断（行为：换了文案但带 CHANGE_QUOTE_CHANGED 作废预览；旧文案无错误码不作废，见下方两种情形）
    for (const [code, msg, reset] of [
      ['CHANGE_QUOTE_CHANGED', '换了说法的文案', true],
      [400, '报价已变化（旧文案但无错误码）', false],
    ]) {
      const h = harness(),
        p = h.page('admin/order/order');
      p.id = 'O1';
      p.setData({
        o: { status: 'paid' },
        changeLines: [{ productId: 'p', skuId: 's', qty: 1 }],
        changeAddress: {},
        changeRemark: '',
        changePreview: { difference: 0, quoteToken: 'q' },
      });
      h.api(async (action) => {
        if (action === 'createOrderChange') throw Object.assign(new Error(msg), { code });
        return {};
      });
      await p.submitChange();
      assert.equal(p.data.changePreview === null, reset, code + ' 是否作废预览');
      assert.equal(p.changeToken === null, reset);
      assert.equal(p.data.busy, false);
    }
  });
  await test('评审2-UI #2 切换堂食/外卖：先清空旧菜单禁止加购，加载失败显示错误态；已有菜单刷新失败显示失败条', async () => {
    const h = harness();
    const tick = () => new Promise((r) => setImmediate(r));
    const dine = {
      categories: [{ _id: 'c', name: '面包' }],
      products: [
        {
          _id: 'd1',
          name: '只堂食',
          categoryId: 'c',
          images: [],
          skus: [{ id: 's', name: '默认', price: 800, stock: 5 }],
        },
      ],
    };
    let gate = null;
    h.api(async (action, params) => {
      if (action === 'menu') {
        if (params.mode === 'takeout') {
          gate = defer();
          await gate.promise;
          throw new Error('网络不太好');
        }
        return dine;
      }
      return {};
    });
    const p = h.page('pages/menu/menu');
    await p.onShow();
    await tick();
    assert.equal(p.data.sections.length, 1);
    p.switchMode(ev({ mode: 'takeout' }));
    assert.equal(p.data.mode, 'takeout');
    assert.equal(p.data.sections.length, 0, '切换后旧菜单立即清空');
    assert.equal(p.products.length, 0);
    p.quickChange(ev({ id: 'd1' }, { delta: 1 }));
    p.openDetail(ev({ id: 'd1' }));
    const cart = h.load(path.join(ROOT, 'utils/cart.js'));
    assert.equal(cart.summary('takeout').count, 0, '旧模式商品不会进新模式托盘');
    assert.equal(p.data.detail, null);
    gate.resolve();
    await tick();
    await tick();
    assert.ok(p.data.loadError, '切换后加载失败：显示错误态和重试');
    assert.equal(p.data.sections.length, 0);
    // 已有菜单时刷新失败：保留菜单并显示失败条
    const h2 = harness();
    let fail = false;
    h2.api(async (action) => {
      if (action === 'menu') {
        if (fail) throw new Error('超时');
        return dine;
      }
      return {};
    });
    const p2 = h2.page('pages/menu/menu');
    await p2.onShow();
    await tick();
    fail = true;
    await p2.loadMenu();
    assert.equal(p2.data.sections.length, 1);
    assert.equal(p2.data.refreshError, '超时');
    assert.equal(p2.data.loadError, '');
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/menu/menu.wxml'), 'utf8');
    assert.ok(/refreshError && sections.length/.test(wxml), '失败条在页面上');
  });
  await test('评审2-UI #3/#4 菜单营业状态条与结算禁用；回到点单页超过 60 秒重新拉菜单，scroll-view 下拉刷新', async () => {
    const st = (h0) => h0.load(path.join(ROOT, 'utils/shop-status.js'));
    const h = harness(),
      S = st(h);
    const ts = Date.UTC(2026, 10, 26, 2, 0); // 北京时间 周四 10:00
    assert.equal(S.menuStatus({ dineinOpen: true }, 'dinein', ts).open, true);
    assert.match(S.menuStatus({ temporarilyClosed: true, pauseReason: '店主外出' }, 'dinein', ts).text, /店主外出/);
    assert.equal(S.menuStatus({ dineinOpen: false }, 'dinein', ts).open, false);
    assert.equal(
      S.menuStatus({ pickupOpen: false, deliveryOpen: true }, 'takeout', ts).open,
      true,
      '外卖：自取或跑腿有一个开着就算开放',
    );
    assert.equal(S.menuStatus({ pickupOpen: false, deliveryOpen: false }, 'takeout', ts).text, '外卖暂停接单');
    const sched = {
      scheduleEnabled: true,
      openingHours: [
        { day: 4, slots: [{ start: '14:00', end: '18:00' }] },
        { day: 5, slots: [{ start: '08:00', end: '12:00' }] },
      ],
    };
    assert.equal(S.menuStatus(sched, 'dinein', ts).text, '休息中 · 今天 14:00 开始接单');
    assert.equal(S.menuStatus(sched, 'dinein', Date.UTC(2026, 10, 26, 11, 0)).text, '休息中 · 明天 08:00 开始接单');
    assert.equal(S.menuStatus(sched, 'dinein', Date.UTC(2026, 10, 26, 7, 0)).open, true);
    // 页面：休息中禁止去结算
    h.app.globalData.settings = { temporarilyClosed: true, pauseReason: '临时休息' };
    const dine = {
      categories: [{ _id: 'c', name: '面包' }],
      products: [
        { _id: 'd1', name: '卷', categoryId: 'c', images: [], skus: [{ id: 's', name: '默认', price: 800, stock: 5 }] },
      ],
    };
    let loads = 0;
    h.api(async (action) => {
      if (action === 'menu') {
        loads++;
        return dine;
      }
      return {};
    });
    h.app.refreshSettings = async () => h.app.globalData.settings;
    const p = h.page('pages/menu/menu');
    await p.onShow();
    await new Promise((r) => setImmediate(r));
    assert.equal(p.data.status.open, false);
    p.setData({ tableId: 't1' });
    p.quickChange(ev({ id: 'd1' }, { delta: 1 }));
    p.checkout();
    assert.ok(!h.events.some((e) => e[0] === 'navigate'), '休息中不进结算');
    assert.ok(h.events.some((e) => e[0] === 'toast' && /临时休息/.test(e[1].title)));
    await p.onShow();
    assert.equal(loads, 1, '60 秒内回来不重复拉菜单');
    p.loadedAt = Date.now() - 61e3;
    await p.onShow();
    await new Promise((r) => setImmediate(r));
    assert.equal(loads, 2, '超过 60 秒回来重新拉菜单');
    await p.onRefresh();
    assert.equal(loads, 3);
    assert.equal(p.data.refreshing, false);
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/menu/menu.wxml'), 'utf8');
    assert.ok(
      /refresher-enabled/.test(wxml) &&
        /bindrefresherrefresh="onRefresh"/.test(wxml) &&
        /status.open/.test(wxml) &&
        /closed-bar/.test(wxml),
    );
    assert.ok(
      typeof harness().page('pages/menu/menu').onPullDownRefresh === 'undefined',
      'disableScroll 页面不留死代码',
    );
  });
  await test('评审2-UI #5 “起”价取可售规格最低价，菜单、团列表、首页共用', async () => {
    const h = harness(),
      { lowest } = h.load(path.join(ROOT, 'utils/price-range.js'));
    assert.deepEqual(
      clone(
        lowest([
          { price: 1800, stock: 3 },
          { price: 1200, stock: 0 },
          { price: 1500, stock: null },
        ]),
      ),
      { price: 1500, varies: true },
      '售罄规格不算',
    );
    assert.equal(
      lowest([
        { price: 900, stock: 0 },
        { price: 700, stock: 0 },
      ]).price,
      700,
      '全部售罄退回全部最低价',
    );
    assert.equal(
      lowest([
        { price: 900, stock: 10, sold: 10, originPrice: 1200 },
        { price: 1100, stock: 10, sold: 2, originPrice: 1500 },
      ]).origin,
      1500,
      '团购按 stock-sold 判断，划线价跟着最低价那件',
    );
    assert.equal(lowest([{ price: 900 }, { price: 900 }]).varies, false, '同价不标“起”');
    for (const rel of ['pages/menu/menu.wxml', 'pages/groups/groups.wxml', 'pages/index/index.wxml']) {
      const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(!/skus\[0\]\.price|items\[0\]\.price/.test(code), rel + ' 不再用第一个规格的价格');
      assert.ok(/fromPrice/.test(code) && /priceVaries/.test(code), rel);
    }
  });
  await test('评审2-UI #18/#24 托盘被同步修改时告诉顾客；各 tab 页同步托盘角标', async () => {
    const h = harness(),
      cart = h.load(path.join(ROOT, 'utils/cart.js'));
    cart.change('takeout', { productId: 'a', skuId: 's', name: '海盐卷', skuName: '默认', price: 100, max: null }, 3);
    cart.change('takeout', { productId: 'b', skuId: 's', name: '吐司', skuName: '整条', price: 100, max: null }, 2);
    cart.change('takeout', { productId: 'c', skuId: 's', name: '可颂', skuName: '默认', price: 100, max: null }, 1);
    const changes = cart.sync('takeout', [
      { _id: 'a', name: '海盐卷', skus: [{ id: 's', name: '默认', price: 100, stock: 1 }] },
      { _id: 'c', name: '可颂', skus: [{ id: 's', name: '默认', price: 100, stock: 0 }] },
    ]);
    assert.deepEqual(clone(changes.removed), ['吐司（整条）', '可颂']);
    assert.deepEqual(clone(changes.reduced), [{ name: '海盐卷', qty: 1 }]);
    assert.match(cart.syncNotice(changes), /吐司（整条）、可颂 已售罄或下架/);
    assert.match(cart.syncNotice(changes), /海盐卷 只剩 1 份/);
    assert.equal(cart.syncNotice({ removed: [], reduced: [] }), '');
    assert.equal(cart.trayCount('takeout'), 1);
    assert.equal(cart.trayCount('pickup'), 1, '旧模式名归到外卖');
    assert.equal(cart.trayCount('dinein'), 0);
    // 行为：各 tab 页 onShow 把当前模式托盘件数写到自定义底栏角标
    for (const rel of ['pages/index/index', 'pages/orders/orders', 'pages/mine/mine']) {
      const t = harness(),
        bars = [];
      t.storage.set('cart_v1', {
        takeout: [{ productId: 'a', skuId: 's', name: '海盐卷', price: 100, qty: 2 }],
        dinein: [{ productId: 'b', skuId: 's', name: '吐司', price: 100, qty: 5 }],
      });
      t.app.globalData.menuMode = 'takeout';
      t.api(async () => []);
      const tp = t.page(rel);
      tp.getTabBar = () => ({ setData: (d) => bars.push(d) });
      await tp.onShow();
      await new Promise((r) => setImmediate(r));
      assert.equal(bars[0] && bars[0].badge, 2, rel + ' 同步角标');
    }
    // 行为：菜单/团购页刷新后托盘被同步修改，弹窗告诉顾客
    const product = (id, stock) => ({ _id: id, name: id, categoryId: 'c', skus: [{ id: 's', price: 100, stock }] });
    const m = harness(),
      mModals = [];
    m.wx.showModal = (r) => mModals.push(r);
    m.storage.set('cart_v1', { takeout: [{ productId: 'gone', skuId: 's', name: '旧品', price: 100, qty: 1 }] });
    m.api(async () => ({ categories: [{ _id: 'c' }], products: [product('B', 3)] }));
    const mp = m.page('pages/menu/menu');
    mp.setData({ mode: 'takeout' });
    await mp.loadMenu();
    assert.ok(
      mModals.some((r) => r.title === '托盘有变化' && /旧品 已售罄或下架/.test(r.content)),
      '菜单页托盘变化弹窗',
    );
    const g = harness(),
      gModals = [];
    g.wx.showModal = (r) => gModals.push(r);
    g.storage.set('cart_v1', { 'group:g1': [{ productId: 'p', skuId: 's', name: '可颂', price: 100, qty: 3 }] });
    g.api(async () => ({
      _id: 'g1',
      title: '周末团',
      startAt: Date.now() - 3600e3,
      endAt: Date.now() + 3600e3,
      allowedFulfillments: ['pickup'],
      items: [{ productId: 'p', skuId: 's', name: '可颂', skuName: '默认', price: 100, stock: 5, sold: 4 }],
    }));
    const gp = g.page('pages/group/group');
    gp.onLoad({ id: 'g1' });
    await gp.load();
    assert.ok(
      gModals.some((r) => r.title === '托盘有变化' && /可颂 只剩 1 份/.test(r.content)),
      '团购页托盘变化弹窗',
    );
    gp.onUnload();
  });
  await test('评审2-UI #6/#7 结算：团信息失败显示页级错误不退回普通点单选项，空托盘显示空态不报价', async () => {
    const h = harness();
    let groupFail = true;
    h.storage.set('cart_v1', {
      'group:g': [{ productId: 'p', skuId: 's', name: '卷', skuName: '默认', price: 100, qty: 1 }],
    });
    h.api(async (action) => {
      if (action === 'group') {
        if (groupFail) throw new Error('网络不太好');
        return { allowedFulfillments: ['express'], items: [] };
      }
      if (action === 'wallet') return { availableBalance: 0 };
      return { fulfillment: 'express', options: [{ fulfillment: 'express', available: true }], total: 100 };
    });
    const p = h.page('pages/checkout/checkout');
    await p.onLoad({ source: 'group', mode: 'takeout', groupId: 'g' });
    assert.equal(p.data.groupError, '网络不太好');
    assert.equal(p.data.group, null);
    assert.equal(p.data.options.length, 0, '没有退回堂食/自取/跑腿');
    assert.ok(!h.calls.some((c) => c.action === 'checkoutQuote'), '团信息没到不报价');
    groupFail = false;
    await p.retryGroup();
    assert.equal(p.data.groupError, '');
    assert.ok(p.data.group);
    assert.deepEqual(clone(p.data.options.map((o) => o.fulfillment)), ['express']);
    assert.ok(h.calls.some((c) => c.action === 'checkoutQuote'));
    const e = harness();
    e.api(async () => ({}));
    const empty = e.page('pages/checkout/checkout');
    await empty.onLoad({ source: 'menu', mode: 'takeout' });
    assert.equal(empty.data.lines.length, 0);
    assert.equal(e.calls.length, 0, '空托盘不报价不拉钱包');
    empty.backToShop();
    assert.ok(e.events.some((x) => x[0] === 'tab' && x[1] === '/pages/menu/menu'));
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/checkout/checkout.wxml'), 'utf8');
    assert.ok(
      wxml.indexOf('!lines.length') < wxml.indexOf('class="page"') &&
        /groupError/.test(wxml) &&
        /bindtap="retryGroup"/.test(wxml),
      '空态与团错误态在付款按钮之前分支',
    );
  });
  await test('评审2-UI #8/#26 订单详情：只扫到核销码有说明和回首页；余额不足禁用余额支付并引导充值', async () => {
    const h = harness();
    h.app.globalData.isAdmin = false;
    const p = h.page('pages/order/order');
    await p.onLoad({ scene: 'v%3Dabc' });
    assert.match(p.data.loadError, /核销码/);
    assert.equal(p.data.noOrder, true);
    p.goHome();
    assert.ok(h.events.some((x) => x[0] === 'tab'));
    assert.ok(/bindtap="goHome"/.test(fs.readFileSync(path.join(ROOT, 'pages/order/order.wxml'), 'utf8')));
    const h2 = harness();
    h2.api(async (action) =>
      action === 'wallet'
        ? { availableBalance: 500 }
        : { _id: 'o1', status: 'unpaid', total: 1200, items: [], createdAt: Date.now(), expireAt: Date.now() + 60e3 },
    );
    const o = h2.page('pages/order/order');
    await o.onLoad({ id: 'o1' });
    o.setData({ method: 'balance' });
    await o.load();
    assert.equal(o.data.insufficient, true);
    assert.equal(o.data.method, 'wechat', '余额不够自动退回微信');
    o.balanceTap(ev({ method: 'balance' }));
    assert.ok(
      h2.events.some((x) => x[0] === 'navigate' && /member/.test(x[1])),
      '点余额支付去充值',
    );
    o.setData({ method: 'balance' });
    await o.pay();
    assert.ok(h2.events.some((x) => x[0] === 'toast' && /余额不足/.test(x[1].title)));
    // #28 死代码已删（行为：加载、付款流程走完后页面上没有 fresh 状态或方法）
    assert.ok(!('fresh' in o) && !('fresh' in o.data), '#28 死代码已删');
  });
  await test('评审2-UI #9/#29 自有隐私弹窗：onNeedPrivacyAuthorization 交给页面弹窗，同意/不同意回传平台；隐私接口失败都有提示', async () => {
    const h = harness(),
      privacy = h.load(path.join(ROOT, 'utils/privacy.js'));
    let handler;
    h.wx.onNeedPrivacyAuthorization = (fn) => {
      handler = fn;
    };
    privacy.init();
    assert.equal(typeof handler, 'function');
    const opened = [];
    const sheet = { active: true, open: (purpose) => opened.push(purpose) };
    privacy.register(sheet);
    const results = [];
    handler((r) => results.push(r), { referrer: 'chooseAddress' });
    assert.deepEqual(opened, ['选择收货地址']);
    privacy.agree('privacy-agree');
    assert.deepEqual(clone(results), [{ buttonId: 'privacy-agree', event: 'agree' }]);
    handler((r) => results.push(r), { referrer: 'scanCode' });
    privacy.disagree();
    assert.equal(results[1].event, 'disagree');
    privacy.unregister(sheet);
    let modal = null;
    h.wx.showModal = (r) => {
      modal = r;
    };
    handler((r) => results.push(r), { referrer: 'chooseMedia' });
    assert.ok(modal && /照片/.test(modal.content));
    assert.equal(results[2].event, 'disagree', '没有弹窗时不会卡住');
    // 失败提示
    h.events.length = 0;
    modal = null;
    privacy.explainFail({ errMsg: 'chooseAddress:fail cancel' }, '选择收货地址');
    assert.equal(modal, null);
    assert.equal(h.events.length, 0, '取消不提示');
    privacy.explainFail({ errMsg: 'chooseLocation:fail auth deny' }, '在地图上选择位置');
    assert.match(modal.title, /需要授权/);
    assert.equal(modal.confirmText, '去设置');
    privacy.explainFail(
      { errMsg: 'chooseAddress:fail api scope is not declared in the privacy agreement', errno: 112 },
      '选择收货地址',
    );
    assert.match(modal.title, /隐私/);
    privacy.explainFail({ errMsg: 'chooseMedia:fail unknown' }, '选择照片');
    assert.ok(h.events.some((x) => x[0] === 'toast' && /没能选择照片/.test(x[1].title)));
    // 调用隐私接口的页面都放了 <privacy-sheet />，且每个调用都有 fail 处理
    const API = /wx\.(chooseAddress|chooseLocation|chooseMedia|setClipboardData|saveImageToPhotosAlbum|scanCode)\(/g;
    const pagesUsing = new Set();
    for (const file of files(ROOT).filter((x) => x.endsWith('.js'))) {
      const code = fs.readFileSync(file, 'utf8'),
        rel = path.relative(ROOT, file);
      for (const m of code.matchAll(API)) {
        const call = code.slice(m.index, m.index + 900);
        let depth = 0,
          end = 0;
        for (let i = call.indexOf('('); i < call.length; i++) {
          if (call[i] === '(') depth++;
          if (call[i] === ')') {
            depth--;
            if (!depth) {
              end = i;
              break;
            }
          }
        }
        assert.ok(/fail:/.test(call.slice(0, end)), rel + ' ' + m[1] + ' 缺少 fail 提示');
        if (!rel.startsWith('utils' + path.sep) && !rel.startsWith('components' + path.sep))
          pagesUsing.add(rel.slice(0, -3));
      }
      if (
        /chooseImages\(/.test(code) &&
        !rel.startsWith('utils' + path.sep) &&
        !rel.startsWith('components' + path.sep)
      )
        pagesUsing.add(rel.slice(0, -3));
    }
    for (const page of pagesUsing)
      assert.ok(
        /<privacy-sheet \/>/.test(fs.readFileSync(path.join(ROOT, page + '.wxml'), 'utf8')),
        page + '.wxml 缺少 <privacy-sheet />',
      );
    assert.ok(pagesUsing.has('pages/checkout/checkout') && pagesUsing.size >= 12);
    const sheetWxml = fs.readFileSync(path.join(ROOT, 'components/privacy-sheet/privacy-sheet.wxml'), 'utf8');
    assert.ok(
      /open-type="agreePrivacyAuthorization"/.test(sheetWxml) &&
        /id="privacy-agree"/.test(sheetWxml) &&
        /openContract/.test(sheetWxml),
    );
    // 行为：小程序启动时接管 onNeedPrivacyAuthorization（自有隐私弹窗）
    const la = harness();
    let needHandler = null;
    la.wx.cloud = { init() {} };
    la.wx.onNeedPrivacyAuthorization = (fn) => (needHandler = fn);
    la.launchApp().onLaunch();
    assert.equal(typeof needHandler, 'function', 'app 启动时 privacy.init 注册隐私授权监听');
    // #29 我的-收货地址：选完有反馈
    const m = harness();
    m.wx.chooseAddress = (r) => r.success({ userName: '张三' });
    const mine = m.page('pages/mine/mine');
    mine.address();
    assert.ok(m.events.some((x) => x[0] === 'toast' && /已保存为默认收货地址/.test(x[1].title)));
  });
  await test('评审2-UI #13/#14/#28 后台订单：已出餐先确认、按钮显示处理中；后台首页也轮询待办并提醒，提示音可关', async () => {
    const h = harness();
    let modal = null;
    h.wx.showModal = (r) => {
      modal = r;
      r.success({ confirm: false });
    };
    h.api(async () => ({ notified: true }));
    const p = h.page('admin/orders/orders');
    p.setData({ tab: 'dinein', list: [{ _id: 'o1', fulfillment: 'dinein', status: 'paid', pickupNo: 'A12' }] });
    await p.serve(ev({ id: 'o1' }));
    assert.match(modal.title, /确认已出餐/);
    assert.match(modal.content, /A12 号/);
    assert.equal(h.calls.length, 0, '取消确认不发请求');
    h.wx.showModal = (r) => r.success({ confirm: true });
    await p.serve(ev({ id: 'o1' }));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.calls[0].action, 'serveOrder');
    assert.equal(p.data.busyIds.o1, false, '完成后解除处理中');
    const g = defer();
    h.api(async () => {
      await g.promise;
      return {};
    });
    p.setData({ list: [{ _id: 'o2', status: 'paid', preparationStatus: 'queued' }] });
    const run = p.start(ev({ id: 'o2' }));
    assert.equal(p.data.busyIds.o2, true, '请求中按钮显示处理中');
    g.resolve();
    await run;
    assert.equal(p.data.busyIds.o2, false);
    assert.equal(typeof p.deliver, 'undefined', '#28 无入口的 deliver 已删除');
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/orders/orders.wxml'), 'utf8');
    assert.equal(
      (wxml.match(/busyIds\[item\._id\] \? 'disabled'/g) || []).length,
      4,
      '三个推进按钮与恢复按钮都有处理中样式（恢复为第三轮 UI P3 新增）',
    );
    // #14 后台首页
    const a = harness();
    let pending = 1,
      rang = 0,
      played = 0;
    a.wx.vibrateLong = () => {
      rang++;
    };
    a.wx.createInnerAudioContext = () => ({
      stop() {},
      play() {
        played++;
      },
    });
    a.api(async (action) =>
      action === 'dashboard'
        ? { pendingDinein: pending, pendingDelivery: 0, pendingShip: 0 }
        : action === 'settings'
          ? {}
          : {},
    );
    a.app.login = async () => ({ isOwner: false });
    const idx = a.page('admin/index/index');
    await idx.onShow();
    await new Promise((r) => setImmediate(r));
    const timer = [...a.timers.values()].find((t) => t.ms === 30e3);
    assert.ok(timer, '后台首页 30 秒轮询待办');
    await idx.poll();
    assert.equal(rang, 0, '待办没变多不提醒');
    pending = 3;
    await idx.poll();
    assert.equal(rang, 1);
    assert.equal(played, 1, '默认开提示音');
    idx.toggleSound(ev({}, { value: false }));
    pending = 4;
    await idx.poll();
    assert.equal(rang, 2);
    assert.equal(played, 1, '关掉提示音只震动');
    idx.onHide();
    assert.equal([...a.timers.values()].filter((t) => t.ms === 30e3).length, 0, '离开页面停止轮询');
    assert.ok(fs.existsSync(path.join(ROOT, 'admin/sounds/new-order.wav')));
    // 行为：后台订单列表轮询发现新单时震动并提示；没有新单不提醒
    const ol = harness();
    let olRang = 0;
    ol.wx.vibrateLong = () => olRang++;
    ol.wx.createInnerAudioContext = () => ({ stop() {}, play() {} });
    let olList = [{ _id: 'A1', status: 'paid', items: [] }];
    ol.api(async () => olList);
    const olp = ol.page('admin/orders/orders');
    await olp.reload();
    await olp.checkNew();
    assert.equal(olRang, 0, '列表没变不提醒');
    olList = [{ _id: 'A2', status: 'paid', items: [] }].concat(olList);
    await olp.checkNew();
    assert.equal(olRang, 1, '订单列表轮询到新单震动提醒');
    assert.ok(ol.events.some((x) => x[0] === 'toast' && x[1].title === '有新订单'));
  });
  await test('评审2-UI #15/#16/#27 团汇总轮询离开即停；编辑开团找不到团有错误态；后台订单详情撤销/归档/恢复走 busy 守卫', async () => {
    const h = harness();
    h.storage.set('shipping-refund:g1', 'b1');
    h.api(async (action) =>
      action === 'shippingRefundBatch'
        ? { status: 'processing', results: [] }
        : { title: '团', orders: [], mergeGroups: [], bake: [] },
    );
    const p = h.page('admin/group-summary/group-summary');
    p.onLoad({ id: 'g1' });
    p.onShow();
    assert.equal([...h.timers.values()].filter((t) => t.ms === 10000).length, 1);
    p.onHide();
    assert.equal([...h.timers.values()].filter((t) => t.ms === 10000).length, 0, '隐藏后不再轮询');
    p.startShippingPoll();
    assert.equal([...h.timers.values()].filter((t) => t.ms === 10000).length, 0, '页面不可见时不启动新轮询');
    const e = harness();
    e.api(async (action) =>
      action === 'products' ? { products: [], categories: [] } : action === 'adminGroups' ? [] : {},
    );
    const ge = e.page('admin/group-edit/group-edit');
    await ge.onLoad({ id: 'gone' });
    assert.ok(ge.data.loadError && ge.data.missing);
    await ge.save();
    assert.ok(!e.calls.some((c) => c.action === 'saveGroup'), '找不到团时不能保存');
    const o = harness();
    const gate = defer();
    o.api(async () => {
      await gate.promise;
      return {};
    });
    const op = o.page('admin/order/order');
    op.id = 'O1';
    op.setData({ o: { archived: true } });
    const first = op.restore();
    await op.restore();
    assert.equal(o.calls.filter((c) => c.action === 'restoreOrder').length, 1, '恢复不能连点');
    assert.equal(op.data.busy, true);
    gate.resolve();
    await first;
    assert.equal(op.data.busy, false);
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/order/order.wxml'), 'utf8');
    for (const act of ['restore', 'cancelChange', 'remove'])
      assert.ok(new RegExp('is-busy[^>]*bindtap="' + act + '"').test(wxml), act + ' 有禁用态');
  });
  await test('评审2-UI #12/#19/#20/#25/#30 兼容与可达性静态规则：无 inset、顾客页关键布局不用 flex gap、热区、读屏语义、弹层拦拖动、后台无内联间距', async () => {
    const strip = (c) => c.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const f of files(ROOT).filter((x) => x.endsWith('.wxss')))
      assert.ok(
        !/(^|[;{\s])inset\s*:/.test(strip(fs.readFileSync(f, 'utf8'))),
        path.relative(ROOT, f) + ' 不要用 inset，改四边 0',
      );
    // 全部页面与组件（含后台、app.wxss）：flex 布局不用 gap，网格 gap（iOS 12+）可用
    for (const rel of files(ROOT)
      .filter((x) => x.endsWith('.wxss'))
      .map((x) => path.relative(ROOT, x))) {
      const code = strip(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const m of code.matchAll(/([^{}]+)\{([^}]*)\}/g))
        if (!/display:\s*grid/.test(m[2]) && !/^\s*(page|@)/.test(m[1].trim()))
          assert.ok(!/(^|;)\s*gap\s*:/.test(m[2]), rel + ' ' + m[1].trim() + ' 的 flex 布局不要用 gap');
    }
    const css = (rel) => normCss(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    assert.ok(
      /\.mode::after, \.table::after/.test(css('pages/menu/menu.wxss')) &&
        /\.group-cat::after/.test(css('pages/group/group.wxss')),
      '#19 伪元素扩热区',
    );
    assert.ok(
      /\.mode-chip \{[^}]*min-height: var\(--hit\)/.test(css('pages/checkout/checkout.wxss')) &&
        /\.fulfill \{[^}]*min-height: var\(--hit\)/.test(css('pages/checkout/checkout.wxss')) &&
        /\.r-row \{[^}]*min-height: var\(--hit\)/.test(css('pages/index/index.wxss')),
    );
    assert.ok(
      /right: calc\(54rpx - var\(--gutter, 32rpx\) - var\(--sp-4, 32rpx\)\)/.test(
        css('components/home-btn/home-btn.wxss'),
      ),
      '书签热区向右扩到卡片内容起点（UI5 P3-8：原 88rpx 会压住卡片内容）',
    );
    // #20 顾客页与组件：可点的 view/text/image 都有 aria-role
    // 后台也纳入（评审2-UI 收尾）；admin/index 的两条资金/邀请码提示与 fix/sec3 改同一行，合并 sec3 后再补，暂列豁免
    for (const f of files(ROOT).filter(
      (x) => x.endsWith('.wxml') && /^(pages|components|admin)/.test(path.relative(ROOT, x)),
    )) {
      const code = fs.readFileSync(f, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
      for (const m of code.matchAll(/<(?:view|text|image)\b((?:[^<>"']|"[^"]*"|'[^']*')*)>/g)) {
        if (!/\b(?:bind|catch):?tap=/.test(m[1]) || /aria-hidden="true"/.test(m[1]) || /bindtap="secret"/.test(m[1]))
          continue;
        if (!/^<image/.test(m[0]) && !/tap="noop"/.test(m[1]))
          assert.ok(
            /hover-class=/.test(m[1]),
            path.relative(ROOT, f) + ' 可点元素缺点按反馈：' + m[1].trim().slice(0, 60),
          );
        assert.ok(
          /aria-role=/.test(m[1]),
          path.relative(ROOT, f) + ' 可点元素缺 aria-role：' + m[1].trim().slice(0, 60),
        );
      }
    }
    for (const [rel, label] of [
      ['admin/groups/groups.wxml', '发起新团购'],
      ['admin/tables/tables.wxml', '新增桌台'],
      ['admin/products/products.wxml', '上新商品'],
    ])
      assert.ok(
        new RegExp('aria-label="' + label + '"[^>]*class="fab"|class="fab"[^>]*aria-label="' + label + '"').test(
          fs.readFileSync(path.join(ROOT, rel), 'utf8'),
        ),
        rel + ' 的 + 按钮要有读屏名称',
      );
    assert.match(
      fs.readFileSync(path.join(ROOT, 'admin/fulfillment/fulfillment.wxml'), 'utf8'),
      /aria-role="tablist"[\s\S]*aria-role="tab" aria-selected/,
    );
    assert.ok(
      /aria-role="tab"[\s\S]*aria-selected="\{\{activeCat === item\._id\}\}"/.test(
        fs.readFileSync(path.join(ROOT, 'pages/group/group.wxml'), 'utf8'),
      ),
      '团购分类有 tab 语义',
    );
    const sheet = fs.readFileSync(path.join(ROOT, 'components/sheet/sheet.wxml'), 'utf8');
    assert.ok(
      /class="head"[^>]*catchtouchmove="noop"/.test(sheet) &&
        /foot-wrap" catchtouchmove="noop"/.test(sheet) &&
        !/<scroll-view[^>]*catchtouchmove/.test(sheet),
      '#25 头尾拦拖动，body 照常滚动',
    );
    for (const f of files(path.join(ROOT, 'admin')).filter((x) => x.endsWith('.wxml'))) {
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/\sstyle="([^"]*)"/g))
        assert.ok(/\{\{|transform|^top:/.test(m[1]), path.relative(ROOT, f) + ' 内联样式请改用类和令牌：' + m[1]);
    }
  });
  await test('评审2-UI #21/#22/#23 自定义口号不用 .hand；故事包内图不调预览且有文字替代；订单列表返回时保留分页', async () => {
    const idx = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8');
    assert.ok(
      /wx:if="\{\{settings\.slogan\}\}" class="r-slogan">\{\{settings\.slogan\}\}/.test(idx) &&
        !/class="r-slogan hand">\{\{settings/.test(idx),
    );
    const h = harness();
    let previewed = 0;
    h.wx.previewImage = () => {
      previewed++;
    };
    h.app.refreshSettings = async () => ({});
    const st = h.page('pages/story/story');
    await st.onLoad();
    assert.equal(st.data.canPreview, false);
    st.preview();
    assert.equal(previewed, 0, '包内图不调 previewImage');
    h.app.refreshSettings = async () => ({ brandStoryImage: 'cloud://env/story.jpg' });
    await st.onLoad();
    st.preview();
    assert.equal(previewed, 1);
    assert.ok(/class="sr-only"/.test(fs.readFileSync(path.join(ROOT, 'pages/story/story.wxml'), 'utf8')));
    const o = harness();
    const pageOf = (p) =>
      Array.from({ length: p < 2 ? 20 : 5 }, (_, i) => ({ _id: p + '-' + i, status: 'paid', items: [], createdAt: 1 }));
    o.api(async (action, params) => pageOf(params.page));
    const list = o.page('pages/orders/orders');
    list.onShow();
    await new Promise((r) => setImmediate(r));
    await list.fetch();
    await list.fetch();
    assert.equal(list.data.list.length, 45);
    assert.equal(list.page, 3);
    o.calls.length = 0;
    list.onShow();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(list.data.list.length, 45, '返回时不截回第 1 页');
    assert.deepEqual(o.calls.map((c) => c.params.page).sort(), [0, 1, 2]);
    assert.equal(list.page, 3);
  });
  await test('评审2-UI #11 列表缩略图：商品/团购图上传时另存 360px 小图，列表按文件名取小图，旧图与大图预览仍用原图', async () => {
    const fmt = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'utils/fmt.wxs'), 'utf8'), {
      module: fmt,
      getRegExp: (p, f) => new RegExp(p, f),
    });
    const f = fmt.exports;
    assert.equal(f.thumb('cloud://env/products/1-ab_t.jpg'), 'cloud://env/products/1-ab_t_s.jpg');
    assert.equal(f.thumb('cloud://env/products/1-ab.jpg'), 'cloud://env/products/1-ab.jpg', '旧图没有小图，用原图');
    assert.equal(f.thumb(''), '/images/bread.png');
    assert.equal(f.thumb(undefined, '/images/hero-logo.png'), '/images/hero-logo.png');
    // 评审3 P2-4：图片经 api 云函数 uploadImage 代传，不再直传云存储；小图标记由服务端决定
    const h = harness();
    const sent = [];
    let failThumb = false,
      directUploads = 0;
    h.wx.compressImage = (r) => r.success({ tempFilePath: r.src + '@' + r.compressedWidth + '.jpg' });
    h.wx.cloud = {
      CDN: (o) => ({ cdn: o.type + ':' + o.filePath }),
      uploadFile: async () => {
        directUploads++;
        throw new Error('不应再直传云存储');
      },
    };
    h.api((action, params) => {
      assert.equal(action, 'uploadImage');
      sent.push(params);
      const base = 'cloud://env/' + params.dir + '/x' + sent.length,
        marked = !!params.thumb && !failThumb;
      return { fileID: base + (marked ? '_t' : '') + '.jpg', thumbFileID: marked ? base + '_t_s.jpg' : '' };
    });
    const up = h.load(path.join(ROOT, 'utils/upload.js'));
    const [id] = await up.uploadImages(['a.jpg'], 'products');
    assert.equal(sent.length, 1);
    eq(sent[0].file, { cdn: 'filePath:a.jpg@1280.jpg' });
    eq(sent[0].thumb, { cdn: 'filePath:a.jpg@360.jpg' });
    assert.match(id, /_t\.jpg$/);
    assert.equal(f.thumb(id), 'cloud://env/products/x1_t_s.jpg', '前端推出的小图就是服务端传的小图');
    failThumb = true;
    const [plain] = await up.uploadImages(['b.jpg'], 'groups');
    assert.ok(!/_t\./.test(plain), '小图失败时原图不带标记，列表不会去取不存在的小图');
    sent.length = 0;
    await up.uploadImages(['c.jpg'], 'shop');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].thumb, undefined, '店招/二维码不需要小图');
    assert.equal(directUploads, 0, '小程序端不再直传云存储');
    // 基础库不支持 CDN 时退回 base64；服务端拒绝时给出服务端原因并带上已传成功的
    const b = harness();
    const got = [];
    b.wx.compressImage = (r) => r.success({ tempFilePath: r.src });
    b.wx.cloud = {};
    b.wx.getFileSystemManager = () => ({ readFileSync: (fp, enc) => enc + ':' + fp });
    b.api((action, params) => {
      got.push(params);
      if (got.length > 1) throw Object.assign(new Error('只支持 JPG、PNG、WEBP、GIF 图片'), { code: 400 });
      return { fileID: 'cloud://env/shop/1.jpg' };
    });
    const upB = b.load(path.join(ROOT, 'utils/upload.js'));
    await assert.rejects(
      upB.uploadImages(['x.jpg', 'y.bmp'], 'shop'),
      (e) => /只支持/.test(e.message) && e.uploaded.length === 1,
    );
    assert.equal(got[0].file, 'base64:x.jpg');
    // 列表与托盘用小图，详情大图与预览仍用原图
    const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const [rel, cls] of [
      ['pages/menu/menu.wxml', 'pic'],
      ['pages/menu/menu.wxml', 'cart-thumb'],
      ['pages/orders/orders.wxml', 'thumb'],
      ['pages/order/order.wxml', 'thumb'],
      ['pages/checkout/checkout.wxml', 'thumb'],
      ['pages/index/index.wxml', 'loaf-img'],
      ['pages/index/index.wxml', 'ticket-img'],
      ['admin/products/products.wxml', 'thumb'],
    ]) {
      assert.ok(
        new RegExp('class="' + cls + '"[^>]*src="\\{\\{f\\.thumb\\(').test(read(rel)),
        rel + ' .' + cls + ' 用小图',
      );
    }
    assert.ok(
      /class="d-img" src="\{\{f\.img\(/.test(read('pages/menu/menu.wxml')) &&
        /class="feature-image" src="\{\{f\.img\(/.test(read('pages/index/index.wxml')),
      '大图仍用原图',
    );
  });
  await test('评审2-UI #10 手写字体不再内联进 app.wxss：启动时 loadFontFace 全局加载一次，https 优先、包内 Data URL 兜底，旧基础库楷体回退', async () => {
    const appWxss = fs.readFileSync(path.join(ROOT, 'app.wxss'), 'utf8');
    assert.ok(!/@import\s+["'][^"']*font\.wxss/.test(appWxss) && !/@font-face/.test(appWxss), 'app.wxss 不再内联字体');
    for (const f of files(ROOT).filter((x) => x.endsWith('.wxss')))
      assert.ok(
        fs.statSync(f).size < 40 * 1024 && !/base64,/.test(fs.readFileSync(f, 'utf8')),
        path.relative(ROOT, f) + ' 不能内联大资源',
      );
    assert.ok(/\.hand \{[^}]*"ShiyiHand", "Kaiti SC"/.test(normCss(appWxss)), '加载前/失败时楷体回退');
    // 行为：app 启动时按 config 全局加载一次手写字体
    {
      const la = harness(),
        fonts = [];
      la.wx.cloud = { init() {} };
      la.wx.getAppBaseInfo = () => ({ SDKVersion: '3.8.1' });
      la.wx.loadFontFace = (o) => {
        fonts.push(o);
        o.success({ status: 'loaded' });
      };
      la.launchApp().onLaunch();
      assert.equal(fonts.length, 1, 'app 启动时 loadHandFont 加载一次');
      assert.equal(fonts[0].family, 'ShiyiHand');
      assert.equal(fonts[0].global, true);
    }
    const run = async (sdk, url, failFirst) => {
      const h = harness();
      const loads = [];
      h.wx.getAppBaseInfo = () => ({ SDKVersion: sdk });
      h.wx.loadFontFace = (o) => {
        loads.push(o);
        if (failFirst && loads.length === 1) o.fail({ status: 'error' });
        else o.success({ status: 'loaded' });
      };
      const font = h.load(path.join(ROOT, 'utils/font.js'));
      const used = await font.loadHandFont({ HAND_FONT_URL: url });
      return { used, loads };
    };
    let r = await run('3.8.1', '');
    assert.equal(r.used, 'local');
    assert.equal(r.loads.length, 1);
    assert.equal(r.loads[0].global, true);
    assert.equal(r.loads[0].family, 'ShiyiHand');
    assert.match(r.loads[0].source, /^url\("data:font\/woff2;base64,/);
    r = await run('3.8.1', 'https://cdn.example.com/hand.woff');
    assert.equal(r.used, 'https://cdn.example.com/hand.woff');
    assert.equal(r.loads.length, 1, 'https 成功就不再加载包内');
    r = await run('3.8.1', 'https://cdn.example.com/hand.woff', true);
    assert.equal(r.used, 'local', 'https 失败退回包内');
    r = await run('3.6.0', '');
    assert.equal(r.used, '');
    assert.equal(r.loads.length, 0, '基础库不支持 Data URL 时不硬加载，楷体回退');
    r = await run('3.6.0', 'http://insecure/x.woff');
    assert.equal(r.loads.length, 0, '只接受 https');
    r = await run('2.30.0', 'https://cdn.example.com/hand.woff');
    assert.equal(r.used, 'https://cdn.example.com/hand.woff');
    const h = harness();
    delete h.wx.loadFontFace;
    assert.equal(await h.load(path.join(ROOT, 'utils/font.js')).loadHandFont({}), '', '没有接口也不报错');
    assert.ok(!fs.existsSync(path.join(ROOT, 'styles/font.wxss')));
    assert.match(h.load(path.join(ROOT, 'styles/hand-font.js')), /^data:font\/woff2;base64,/, '字体模块导出 Data URL');
    assert.match(
      fs.readFileSync(path.join(ROOT, '../tools/build-assets.mjs'), 'utf8'),
      /miniprogram\/styles\/hand-font\.js/,
      '字体生成脚本写 JS 模块',
    );
  });
  await test('金额格式统一：util.money / fmt.wxs / price 组件同一写法；店员输入元统一走 parseYuan（最多两位小数，格式不对提示而不是悄悄截断）', async () => {
    const h = harness();
    const util = h.load(path.join(ROOT, 'utils/util.js'));
    const fmt = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'utils/fmt.wxs'), 'utf8'), {
      module: fmt,
      getRegExp: (p, f) => new RegExp(p, f),
    });
    let priceDef;
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'components/price/price.js'), 'utf8'), {
      require: () => util,
      Component: (d) => {
        priceDef = d;
      },
    });
    for (const fen of [0, 1, 10, 105, 1200, 1250, 1999, 100000, -150, null]) {
      const inst = {
        data: {},
        setData(p) {
          Object.assign(this.data, p);
        },
      };
      priceDef.observers['value, origin'].call(inst, fen, 0);
      assert.equal(fmt.exports.money(fen), util.money(fen), 'fmt.wxs 与 util.money 一致：' + fen);
      assert.equal(inst.data.text, util.money(fen), 'price 组件一致：' + fen);
    }
    assert.equal(util.money(1250), '12.5');
    assert.equal(util.money(1205), '12.05');
    const P = util.parseYuan;
    assert.equal(P('12'), 1200);
    assert.equal(P('12.5'), 1250);
    assert.equal(P('0.07'), 7);
    assert.equal(P(' ¥19.99 '), 1999);
    assert.equal(P('1.10'), 110);
    for (const bad of ['', '12元', '1.234', 'abc', '-3', '1,000', '.5', '12.'])
      assert.ok(Number.isNaN(P(bad)), '拒绝：' + bad);
    assert.equal(P('-3.5', { allowNegative: true }), -350);
    assert.equal(util.yuanInput(1250), '12.5');
    assert.equal(util.yuanInput(null), '');
    // 后台各处元→分不再手写 *100 / parseFloat
    for (const rel of [
      'admin/finance/finance.js',
      'admin/fulfillment/fulfillment.js',
      'admin/group-summary/group-summary.js',
      'admin/order/order.js',
      'admin/product-edit/product-edit.js',
      'admin/settings/settings.js',
    ] /* group-edit 先用 parseYuan 校验再换算，见下 */) {
      const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(
        !/(?:Number|parseFloat)\([^)]*\)\s*\|\|\s*0\)\s*\*\s*100\b|(?:Number|parseFloat)\([^()]*\)\s*\*\s*100\b/.test(
          code,
        ),
        rel + ' 元→分请用 parseYuan',
      );
    }
    // 行为：开团价先按统一格式校验（「12元」、0、空都拦下，不发 saveGroup）
    for (const [price, tip] of [
      ['12元', /团购价格式不对/],
      ['0', /团购价格式不对/],
      ['', /请填团购价/],
    ]) {
      const ge = harness(),
        gp = ge.page('admin/group-edit/group-edit');
      gp.setData({
        g: { title: '团', description: '', allowedFulfillments: ['express'], defaultCarrier: '' },
        items: [{ productId: 'p', skuId: 's', name: '可颂', price, stock: '' }],
        startDate: '2026-11-26',
        startTime: '08:00',
        endDate: '2026-11-27',
        endTime: '08:00',
        blocks: [],
        loaded: true,
      });
      await gp.save();
      assert.ok(
        ge.events.some((x) => x[0] === 'toast' && tip.test(x[1].title)),
        '开团价先按统一格式校验：' + JSON.stringify(price),
      );
      assert.ok(!ge.calls.some((c) => c.action === 'saveGroup'), '格式不对不提交');
    }
    // 时间格式统一：页面不自己拼 UTC+8，全部走 util 的北京时间函数
    for (const f of files(ROOT).filter((x) => x.endsWith('.js') && !x.endsWith(path.join('utils', 'util.js'))))
      assert.ok(
        !/\+ 8 \* 3600e3|toISOString\(\)\.slice/.test(fs.readFileSync(f, 'utf8')),
        path.relative(ROOT, f) + ' 北京时间请用 util.cnDate/cnHM/time',
      );
    // 行为：退款运费格式不对时提示，不发请求；商品价格「12元」被拦
    const o = harness();
    const op = o.page('admin/order/order');
    op.id = 'O1';
    op.setData({ o: { shippingFee: 1000 }, refundLines: [], shippingAmount: '3.456' });
    await op.submitRefund();
    assert.ok(o.events.some((x) => x[0] === 'toast' && /格式不对/.test(x[1].title)));
    assert.ok(!o.calls.some((c) => c.action === 'refundOrder'));
    const pe = harness();
    const pp = pe.page('admin/product-edit/product-edit');
    pp.setData({
      loaded: true,
      loadError: '',
      p: { name: '卷', dinein: true, images: [] },
      skus: [{ id: '', name: '默认', price: '12元', stock: '', dailyStock: '' }],
      multi: false,
      categories: [],
      catIndex: -1,
    });
    await pp.save();
    assert.ok(pe.events.some((x) => x[0] === 'toast' && /价格格式不对/.test(x[1].title)));
    assert.ok(!pe.calls.some((c) => c.action === 'saveProduct'));
    const st = harness();
    const sp = st.page('admin/settings/settings');
    sp.setData({
      s: {},
      shippingFee: '8.888',
      freeShippingOver: '',
      reduces: [],
      tiers: [],
      deliveryMaxKm: '5',
      deliveryFreeYuan: '',
      levels: [],
      topups: [],
      openingDays: [],
      isOwner: false,
    });
    await sp.save();
    assert.ok(st.events.some((x) => x[0] === 'toast' && /邮费格式不对/.test(x[1].title)));
    assert.ok(!st.calls.some((c) => c.action === 'saveSettings'));
  });
  await test('三态完整：后台团购/桌台/店员/标签页加载中不显示假空态，失败有说明和重试；所有有 load() 的页面都有加载中与失败分支', async () => {
    for (const [rel, action, empty] of [
      ['admin/groups/groups', 'adminGroups', /还没开过团/],
      ['admin/tables/tables', 'tables', /还没有桌台/],
    ]) {
      const h = harness();
      let fail = true;
      h.api(async (a) => {
        if (a === action && fail) throw new Error('网络不太好');
        return [];
      });
      const p = h.page(rel);
      await p.load();
      assert.equal(p.data.loaded, false);
      assert.equal(p.data.loadError, '网络不太好', rel + ' 失败要有说明');
      const wxml = fs.readFileSync(path.join(ROOT, rel + '.wxml'), 'utf8');
      assert.ok(
        /wx:if="\{\{!loaded && !loadError\}\}"/.test(wxml) && /bindtap="load"/.test(wxml),
        rel + ' 有骨架与重试',
      );
      const emptyTag = wxml.match(/<empty wx:if="([^"]*)"[^>]*>/g).find((x) => empty.test(x));
      assert.match(emptyTag, /loaded &&/, rel + ' 空态只在加载成功后显示');
      fail = false;
      await p.load();
      assert.equal(p.data.loaded, true);
      assert.equal(p.data.loadError, '');
    }
    assert.match(
      fs.readFileSync(path.join(ROOT, 'admin/staff/staff.wxml'), 'utf8'),
      /wx:if="\{\{!loaded && !loadError\}\}"[\s\S]*bindtap="load"/,
    ); // 第三轮 UI P3 起改为加载中/失败/列表三态
    assert.match(
      fs.readFileSync(path.join(ROOT, 'admin/label-printer/label-printer.wxml'), 'utf8'),
      /loadError[^>]*bindtap="refresh"|bindtap="refresh"[^>]*>\{\{loadError\}\}/,
    );
    // 静态：后台页面凡有 load() 且调接口的，WXML 都要有失败或未加载分支
    const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
    const routes = app.subPackages.flatMap((sp) => sp.pages.map((pg) => sp.root + '/' + pg));
    for (const r of routes) {
      const js = fs.readFileSync(path.join(ROOT, r + '.js'), 'utf8'),
        wxml = fs.readFileSync(path.join(ROOT, r + '.wxml'), 'utf8');
      if (!/async load\(/.test(js) || !/api\.call\(/.test(js)) continue;
      assert.ok(/loadError|!loaded|\berror\b/.test(wxml), r + ' 缺少加载中/失败状态');
    }
  });
  await test('长文本与小屏：全局可断长串，订单号/运单号在两端对齐行里可收缩换行，动态名字单行处有省略', async () => {
    const css = fs.readFileSync(path.join(ROOT, 'app.wxss'), 'utf8');
    assert.match(css, /page \{[^}]*overflow-wrap: break-word/, '全局长串可断行');
    assert.match(css, /\.break-all \{[^}]*word-break: break-all;[^}]*min-width: 0/);
    for (const rel of ['pages/order/order.wxml', 'admin/order/order.wxml'])
      assert.match(
        fs.readFileSync(path.join(ROOT, rel), 'utf8'),
        /class="break-all" data-v="\{\{o\.orderNo\}\}"/,
        rel + ' 订单号可换行',
      );
    // 所有 white-space: nowrap 的规则要么带省略，要么是固定文案/滚动容器/装饰（登记在此）
    const allowed =
      /\.(shop|en|tick|xlabel|hval|t|price|pick-cats|group-cats|shelf|sr-only|ellipsis|hero-product-name)\b/;
    for (const f of files(ROOT).filter((x) => x.endsWith('.wxss'))) {
      const code = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of code.matchAll(/([^{}]+)\{([^}]*white-space:\s*nowrap[^}]*)\}/g))
        assert.ok(
          /text-overflow:\s*ellipsis/.test(m[2]) || allowed.test(m[1]),
          path.relative(ROOT, f) + ' ' + m[1].trim() + ' 不换行却没有省略，长文本会撑破小屏',
        );
    }
  });
  await test('订单分支 O16 反馈：结算取货时间按营业时段列出，跨午夜时段可约次日凌晨，与后端 pickupPlan 同口径', async () => {
    const h = harness();
    const util = h.load(path.join(ROOT, 'utils/util.js'));
    const st = h.load(path.join(ROOT, 'utils/shop-status.js'));
    const all = (slots) => ({
      scheduleEnabled: true,
      openingHours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, slots })),
    });
    const night = all([{ start: '18:00', end: '02:00' }]);
    let opts = st.pickupOptions(night, util.cnTs('2026-11-26', '23:30'));
    const hms = clone(opts.map((o) => o.hm));
    assert.deepEqual(hms.slice(0, 2), ['23:30', '23:45']);
    assert.ok(hms.includes('01:00') && hms.includes('02:00') && !hms.includes('02:15'), '可约次日凌晨到时段结束');
    const one = opts.find((o) => o.hm === '01:00');
    assert.equal(one.label, '次日 01:00');
    assert.equal(one.at, util.cnTs('2026-11-27', '01:00'));
    // 后端口径：凌晨时刻必须早于“现在−10分钟”，否则算今天
    opts = st.pickupOptions(night, util.cnTs('2026-11-26', '19:00'));
    assert.equal(opts[0].label, '今天 19:00');
    assert.ok(opts.some((o) => o.label === '次日 00:30'));
    // 不营业时不列次日；只列今天营业时段内
    opts = st.pickupOptions(night, util.cnTs('2026-11-26', '15:00'));
    assert.equal(opts[0].hm, '18:00');
    assert.ok(!opts.some((o) => /次日/.test(o.label)), '现在不营业时不接受次日凌晨');
    // 凌晨 01:00 下单：今天 01:00–02:00 属于昨天的跨午夜时段
    opts = st.pickupOptions(night, util.cnTs('2026-11-27', '01:05'));
    assert.deepEqual(clone(opts.slice(0, 2).map((o) => o.label)), ['今天 01:15', '今天 01:30']);
    // 没开营业时段：只能约今天
    opts = st.pickupOptions({}, util.cnTs('2026-11-26', '23:20'));
    assert.deepEqual(clone(opts.map((o) => o.hm)), ['23:30', '23:45']);
    // 页面：选择器用生成的列表；选项提交 hm；过期的选择自动改为尽快
    const c = harness();
    c.app.globalData.settings = night;
    c.storage.set('cart_v1', {
      'menu:takeout': [{ productId: 'p', skuId: 's', name: '卷', skuName: '默认', price: 100, qty: 1 }],
    });
    c.api(async (a) =>
      a === 'wallet'
        ? { availableBalance: 0 }
        : { fulfillment: 'pickup', options: [{ fulfillment: 'pickup', available: true }], total: 100 },
    );
    const page = c.page('pages/checkout/checkout');
    page.data.settings = night;
    page.updateClock();
    assert.equal(page.data.pickupLabels.length, page.data.pickupOptions.length);
    if (page.data.pickupOptions.length) {
      page.onPickupTime(ev({}, { value: 0 }));
      assert.equal(page.data.pickupTime, page.data.pickupOptions[0].hm);
    }
    page.setData({ pickupTime: '99:99', pickupLabel: 'x' });
    page.updateClock();
    assert.equal(page.data.pickupTime, '');
    assert.ok(c.events.some((x) => x[0] === 'toast' && /已改为尽快/.test(x[1].title)));
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/checkout/checkout.wxml'), 'utf8');
    assert.ok(
      !/mode="time" start="\{\{nowTime\}\}"/.test(wxml) && /range="\{\{pickupLabels\}\}"/.test(wxml),
      '不再用 mode=time 的 start 卡住凌晨',
    );
    // 与后端 rules.pickupPlan 的逐个核对在 tools/test/pickup-options.test.js（需要模拟云 SDK）
  });
  /* UI3_TESTS_END */
  await test('P3-7 编辑已有团不带 closed（截团只走列表开关），新开团仍带 closed:false', async () => {
    const h = harness(),
      p = h.page('admin/group-edit/group-edit');
    h.api(() => ({}));
    const base = {
      g: {
        title: '周末团',
        description: '',
        cover: '',
        shipNote: '',
        freeShipping: false,
        allowedFulfillments: ['express'],
        defaultCarrier: '',
      },
      items: [{ productId: 'p', skuId: 's', name: '可颂', price: '10', stock: '' }],
      startDate: '2026-11-26',
      startTime: '08:00',
      endDate: '2026-11-27',
      endTime: '08:00',
      closed: false,
      blocks: [],
      pickupDate: '',
      pickupStartTime: '',
      pickupEndTime: '',
      shipDate: '',
      shipTime: '',
      loaded: true /* fix/ui3 #16：未加载完不能保存 */,
    };
    p.setData({ ...base, id: 'G1' });
    await p.save();
    const edit = h.calls.find((c) => c.action === 'saveGroup').params;
    assert.equal(edit.group._id, 'G1');
    assert.ok(!('closed' in edit.group), '编辑不带 closed');
    const n = harness(),
      q = n.page('admin/group-edit/group-edit');
    n.api(() => ({}));
    q.setData({ ...base, id: '' });
    await q.save();
    assert.equal(n.calls.find((c) => c.action === 'saveGroup').params.group.closed, false);
  });
  await test('P3-8 自取时间：不选即“尽快”，提交空串；选了的时间原样提交给后端校验', async () => {
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/checkout/checkout.wxml'), 'utf8');
    assert.ok(wxml.includes("pickupLabel || '尽快（点这里选时间）'"), '未选时间显示“尽快”');
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    p.refreshQuote = () => {};
    p.setData({ pickupOptions: [{ hm: '15:30', label: '今天 15:30' }] });
    p.onPickupTime(ev({}, { value: 0 }));
    assert.equal(p.data.pickupTime, '15:30');
    /* 选择器改为按营业时段列出的时刻（O16 反馈），提交仍是 HH:MM */ p.clearPickupTime();
    assert.equal(p.data.pickupTime, '');
  });
  await test('O19 挑选团购商品时保留团里已被归档、不在候选里的原条目', async () => {
    const h = harness(),
      p = h.page('admin/group-edit/group-edit');
    h.api(() => ({}));
    p.setData({
      candidates: [
        { key: 'p|s', productId: 'p', skuId: 's', name: '可颂', originPrice: 1000, on: true },
        { key: 'q|s', productId: 'q', skuId: 's', name: '吐司', originPrice: 800, on: true },
      ],
      items: [
        { key: 'old|x', productId: 'old', skuId: 'x', name: '老面包', price: '7', stock: '', sold: 3 },
        { key: 'p|s', productId: 'p', skuId: 's', name: '可颂', price: '9', stock: '', sold: 0 },
      ],
    });
    p.confirmPick();
    const keys = p.data.items.map((i) => i.key);
    assert.deepEqual(keys, ['old|x', 'p|s', 'q|s']);
    assert.equal(p.data.items[1].price, '9', '已选条目保留原团购价');
  });
  /* UI4_TESTS_START */
  await test('第三轮UI P1 发货页加载失败显示失败态和重试，不显示“没有待安排”假空态', async () => {
    const h = harness(),
      p = h.page('admin/fulfillment/fulfillment');
    p.selected = new Set();
    h.api(async () => {
      throw new Error('网络断了');
    });
    await p.load();
    assert.equal(p.data.loaded, false);
    assert.equal(p.data.loading, false);
    assert.match(p.data.loadError, /网络断了/);
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/fulfillment/fulfillment.wxml'), 'utf8');
    assert.ok(
      /<empty wx:if="\{\{loaded && !groups\.length\}\}" text="没有待安排的配送订单"/.test(wxml),
      '空态只在加载成功后出现',
    );
    assert.ok(
      /wx:elif="\{\{loadError && !loaded\}\}"[^>]*text="待发货订单没拿到/.test(wxml) &&
        /bindtap="load"[^>]*>重新加载/.test(wxml),
      '失败态带重新加载',
    );
    h.api(async () => ({
      groups: [{ id: 'g1', fulfillment: 'express', orderIds: ['o1'], orders: [], totalShipping: 0, receiver: {} }],
      shipments: [],
      availability: {},
    }));
    await p.load();
    assert.equal(p.data.loaded, true);
    assert.equal(p.data.loadError, '');
    assert.equal(p.data.groups.length, 1);
    h.api(async () => {
      throw new Error('又断了');
    });
    await p.load();
    assert.equal(p.data.groups.length, 1, '刷新失败保留原列表');
    assert.match(p.data.loadError, /又断了/);
  });
  await test('第三轮UI P2 核销页列表加载失败不与“没有待核销”空态同时出现，也不占用查单错误', async () => {
    const h = harness(),
      p = h.page('admin/verification/verification');
    h.api(async () => {
      throw new Error('网络断了');
    });
    await p.load();
    assert.equal(p.data.listLoaded, false);
    assert.match(p.data.listError, /网络断了/);
    assert.equal(p.data.error, '', '查单错误区不显示列表失败');
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/verification/verification.wxml'), 'utf8');
    assert.ok(
      /<empty wx:if="\{\{listLoaded && !orders\.length\}\}" text="没有待核销/.test(wxml),
      '空态只在加载成功后出现',
    );
    assert.ok(/wx:elif="\{\{listError && !listLoaded\}\}"/.test(wxml), '首次失败显示失败态');
    h.api(async () => ({ orders: [{ _id: 'o1', status: 'paid', fulfillment: 'pickup', items: [] }] }));
    await p.load();
    assert.equal(p.data.listLoaded, true);
    assert.equal(p.data.listError, '');
    assert.equal(p.data.orders.length, 1);
  });
  await test('第三轮UI P2 资金页流水加载失败不显示 ¥0 汇总和“没有流水”空态，给重新加载', async () => {
    const h = harness(),
      p = h.page('admin/finance/finance');
    p.onLoad({});
    h.api(async (a) => {
      if (a === 'financeLedger') throw new Error('网络断了');
      return { refunds: [] };
    });
    await p.load();
    assert.equal(p.data.loaded, false);
    assert.match(p.data.error, /网络断了/);
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/finance/finance.wxml'), 'utf8');
    assert.ok(/<view wx:if="\{\{loaded\}\}" class="card summary">/.test(wxml), '汇总只在加载成功后显示');
    assert.ok(
      /<block wx:if="\{\{loaded\}\}">[\s\S]*没有充值记录[\s\S]*没有流水[\s\S]*<\/block>/.test(wxml),
      '空态只在加载成功后显示',
    );
    assert.ok(
      /<empty wx:elif="\{\{!loaded\}\}" plain="\{\{true\}\}" text="资金流水没拿到/.test(wxml),
      '首次失败显示失败态',
    );
    h.api(async (a) =>
      a === 'financeLedger'
        ? { ledger: [], users: [], topups: [], summary: { cash: 100, wallet: 0, sales: 100 } }
        : { refunds: [] },
    );
    await p.load();
    assert.equal(p.data.loaded, true);
    assert.equal(p.data.error, '');
    assert.equal(p.data.summary.cash, 100);
  });
  await test('第三轮UI P2 支付取消/失败/出错都离开结算页进订单详情，可在详情继续付款', async () => {
    for (const mode of ['cancel', 'fail', 'throw']) {
      const h = harness(),
        p = h.page('pages/checkout/checkout');
      p.scope = 'dinein';
      p.token = 't';
      p.setData({
        quoteReady: true,
        quote: { total: 100, quoteToken: 'q' },
        lines: [{ productId: 'p', skuId: 's', qty: 1 }],
      });
      h.wx.requestPayment = (r) =>
        mode === 'throw'
          ? (() => {
              throw new Error('boom');
            })()
          : r.fail({ errMsg: mode === 'cancel' ? 'requestPayment:fail cancel' : 'requestPayment:fail' });
      h.api(async (a) =>
        a === 'createOrder' ? { _id: 'O1', total: 100 } : a === 'payOrder' ? { payment: { timeStamp: '1' } } : {},
      );
      await p.submit();
      const nav = h.events.filter((x) => x[0] === 'redirect');
      assert.equal(nav.length, 1, mode + ' 应跳到订单详情');
      assert.match(nav[0][1], /^\/pages\/order\/order\?id=O1$/);
      if (mode === 'cancel')
        assert.ok(
          h.events.some((x) => x[0] === 'toast' && /订单保留/.test(x[1].title)),
          '取消付款提示订单保留可继续付款',
        );
      assert.equal(p.data.submitting, false);
    }
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    p.scope = 'dinein';
    p.token = 't';
    p.setData({
      quoteReady: true,
      quote: { total: 100, quoteToken: 'q' },
      lines: [{ productId: 'p', skuId: 's', qty: 1 }],
    });
    h.api(async (a) =>
      a === 'createOrder'
        ? { _id: 'O2', total: 100 }
        : a === 'payOrder'
          ? { payment: {} }
          : a === 'confirmPay'
            ? { paid: true }
            : {},
    );
    await p.submit();
    assert.deepEqual(
      h.events.filter((x) => x[0] === 'redirect').map((x) => x[1]),
      ['/pages/order/order?id=O2&fresh=1'],
    );
  });
  await test('第三轮UI P2 结算页重新报价时保留上一份金额（置灰禁付），不闪成商品价；失败才清空', async () => {
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    p.setData({ lines: [{ productId: 'p', skuId: 's', qty: 1 }], goods: 1000 });
    h.api(async () => ({ total: 1500, shippingFee: 500, goodsAmount: 1000, quoteToken: 'a', options: [] }));
    await p.refreshQuote();
    assert.equal(p.data.quote.total, 1500);
    const d = defer();
    h.api(() => d.promise);
    const pending = p.refreshQuote();
    assert.equal(p.data.quoting, true);
    assert.equal(p.data.quoteReady, false, '核对中不能付款');
    assert.equal(p.data.quote.total, 1500, '核对中仍显示上一份金额');
    d.resolve({ total: 1600, shippingFee: 600, goodsAmount: 1000, quoteToken: 'b', options: [] });
    await pending;
    assert.equal(p.data.quote.total, 1600);
    assert.equal(p.data.quoting, false);
    h.api(async () => {
      throw new Error('超出配送范围');
    });
    await p.refreshQuote();
    assert.equal(p.data.quote, null);
    assert.match(p.data.quoteError, /超出/);
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/checkout/checkout.wxml'), 'utf8');
    assert.ok(
      wxml.includes("{{quote ? '¥' + f.money(quote.shippingFee) : '待核对'}}"),
      '没有报价时运费显示待核对，不显示 ¥0',
    );
    assert.ok(/receipt-edge \{\{quoting \? 'quoting' : ''\}\}/.test(wxml), '核对中置灰');
  });
  await test('第三轮UI P2 余额读取失败显示“没拿到 · 重试”不显示 ¥0，选余额支付先提示重试', async () => {
    for (const rel of ['pages/checkout/checkout', 'pages/order/order']) {
      const wxml = fs.readFileSync(path.join(ROOT, rel + '.wxml'), 'utf8');
      assert.ok(
        /wx:if="\{\{wallet\}\}"[^>]*>(可用)?余额 ¥\{\{f\.money\(wallet\.availableBalance\)\}\}/.test(wxml),
        rel + ' 只有拿到余额才显示金额',
      );
      assert.ok(
        /wx:elif="\{\{walletError\}\}"[^>]*bindtap="retryWallet"[^>]*>余额没拿到 · 点这里重试/.test(wxml),
        rel + ' 失败显示重试',
      );
    }
    const h = harness(),
      p = h.page('pages/checkout/checkout');
    h.api(async () => {
      throw new Error('网络断了');
    });
    await p.loadWallet();
    assert.equal(p.data.wallet, null);
    assert.match(p.data.walletError, /网络断了/);
    p.chooseMethod(ev({ method: 'balance' }));
    assert.equal(p.data.method, 'wechat');
    assert.ok(h.events.some((x) => x[0] === 'toast' && /余额还没拿到/.test(x[1].title)));
    h.api(async () => ({ availableBalance: 5000 }));
    await p.retryWallet();
    assert.equal(p.data.walletError, '');
    assert.equal(p.data.wallet.availableBalance, 5000);
    h.api(async () => {
      throw new Error('又断了');
    });
    await p.loadWallet();
    assert.equal(p.data.wallet.availableBalance, 5000, '刷新失败保留原余额');
    assert.equal(p.data.walletError, '');
    const o = harness(),
      q = o.page('pages/order/order');
    q.loadSeq = 1;
    q.setData({ o: { status: 'unpaid', total: 100 } });
    o.api(async () => {
      throw new Error('网络断了');
    });
    await q.loadWallet(1);
    assert.match(q.data.walletError, /网络断了/);
    q.setData({ method: 'balance' });
    assert.equal(q.balanceOk(), false);
    o.api(async () => ({ availableBalance: 50 }));
    await q.retryWallet();
    assert.equal(q.data.insufficient, true);
    assert.equal(q.data.method, 'wechat');
  });
  await test('第三轮UI P2 后台订单详情“已出餐”先二次确认，取消则不调用；底栏履约按钮处理中置灰', async () => {
    const h = harness(),
      p = h.page('admin/order/order');
    p.id = 'O1';
    p.load = async () => {};
    p.setData({ o: { _id: 'O1', pickupNo: 'A12', status: 'paid' } });
    h.api(async () => ({}));
    let modal = null;
    h.wx.showModal = (r) => {
      modal = r;
      r.success({ confirm: false });
    };
    await p.serve();
    assert.ok(
      modal && /确认已出餐/.test(modal.title) && /A12 号/.test(modal.content) && /不能撤销/.test(modal.content),
    );
    assert.ok(!h.calls.some((c) => c.action === 'serveOrder'), '取消不出餐');
    h.wx.showModal = (r) => r.success({ confirm: true });
    await p.serve();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.calls.filter((c) => c.action === 'serveOrder').length, 1);
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/order/order.wxml'), 'utf8');
    for (const a of ['start', 'ready', 'serve', 'fulfillment'])
      assert.ok(new RegExp('aria-disabled="\\{\\{busy\\}\\}"\\s+bindtap="' + a + '"').test(wxml), a + ' 处理中置灰');
  });
  await test('第三轮UI P2 团购列表封面不用原图：团购图另存 750px 中图，列表取中图，中图失败退回小图，旧图原样', async () => {
    const fmt = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'utils/fmt.wxs'), 'utf8'), {
      module: fmt,
      getRegExp: (p, fl) => new RegExp(p, fl),
    });
    const f = fmt.exports;
    assert.equal(f.cover('cloud://e/groups/1-a_tm.jpg'), 'cloud://e/groups/1-a_t_m.jpg');
    assert.equal(f.thumb('cloud://e/groups/1-a_tm.jpg'), 'cloud://e/groups/1-a_t_s.jpg', '带中图的图小图路径不变');
    assert.equal(f.cover('cloud://e/products/1-a_t.jpg'), 'cloud://e/products/1-a_t_s.jpg', '只有小图时用小图');
    assert.equal(f.cover('cloud://e/groups/old.jpg'), 'cloud://e/groups/old.jpg');
    assert.equal(f.cover(''), '/images/bread.png');
    // 合并 fix/sec4 后：图片经 uploadImage 代传，中图以 medium 交给服务端，_tm/_t 标记由服务端按上传结果决定
    const h = harness();
    const sent = [];
    let failMid = false;
    h.wx.compressImage = (r) => r.success({ tempFilePath: r.src + '@' + r.compressedWidth + '.jpg' });
    h.wx.cloud = {
      CDN: (o) => ({ cdn: o.filePath }),
      uploadFile: async () => {
        throw new Error('不应再直传云存储');
      },
    };
    h.api((action, params) => {
      assert.equal(action, 'uploadImage');
      sent.push(params);
      const base = 'cloud://e/' + params.dir + '/1-x' + sent.length;
      const mark = params.thumb ? (params.medium && !failMid ? '_tm' : '_t') : '';
      return { fileID: base + mark + '.jpg' };
    });
    const up = h.load(path.join(ROOT, 'utils/upload.js'));
    const [id] = await up.uploadImages(['a.jpg'], 'groups');
    assert.match(id, /_tm\.jpg$/);
    eq(sent[0].medium, { cdn: 'a.jpg@750.jpg' }, '中图 750px');
    eq(sent[0].thumb, { cdn: 'a.jpg@360.jpg' });
    assert.equal(f.cover(id), id.replace('_tm.', '_t_m.'));
    assert.equal(f.thumb(id), id.replace('_tm.', '_t_s.'));
    sent.length = 0;
    failMid = true;
    const [b] = await up.uploadImages(['b.jpg'], 'groups');
    assert.match(b, /_t\.jpg$/, '中图失败只标小图');
    sent.length = 0;
    failMid = false;
    const [c] = await up.uploadImages(['c.jpg'], 'products');
    assert.match(c, /_t\.jpg$/);
    assert.equal(sent[0].medium, undefined, '商品图不传中图');
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/groups/groups.wxml'), 'utf8');
    assert.ok(/class="cover"[^>]*src="\{\{f\.cover\(/.test(wxml), '团购列表封面用中图');
  });
  await test('第三轮UI P2 首页特色商品/今日出炉点进去直接打开该商品详情；菜单里没有时提示原因', async () => {
    const h = harness(),
      home = h.page('pages/index/index');
    home.setData({
      heroProducts: [{ _id: 'p1', dinein: false, name: '可颂' }],
      featured: [{ _id: 'p2', dinein: true, name: '吐司' }],
    });
    home.goProduct(ev({ shelf: 'hero', i: 0 }));
    assert.equal(h.app.globalData.openProductId, 'p1');
    assert.equal(h.app.globalData.menuMode, 'takeout');
    eq(h.events.at(-1), ['tab', '/pages/menu/menu']);
    const menu = h.page('pages/menu/menu');
    menu.setData({ mode: 'takeout' });
    h.api(async () => ({
      categories: [{ _id: 'c', name: '面包' }],
      products: [
        {
          _id: 'p1',
          categoryId: 'c',
          name: '可颂',
          images: [],
          skus: [{ id: 's', name: '默认', price: 800, stock: null }],
        },
      ],
    }));
    await menu.loadMenu();
    assert.equal(menu.data.detail && menu.data.detail._id, 'p1', '打开了详情');
    assert.equal(h.app.globalData.openProductId, '', '只打开一次');
    menu.setData({ detail: null });
    home.goProduct(ev({ i: 0 }));
    h.app.globalData.menuMode = 'takeout';
    menu.openPendingProduct();
    assert.equal(menu.data.detail, null);
    assert.ok(h.events.some((x) => x[0] === 'toast' && /不在当前菜单/.test(x[1].title)));
  });
  await test('第三轮UI P3 店员页：加载失败给原因和重试；改称呼不能为空；移除/转交/换码处理中不能连点', async () => {
    const h = harness(),
      p = h.page('admin/staff/staff');
    h.api(async () => {
      throw new Error('网络断了');
    });
    await p.load();
    assert.equal(p.data.loaded, false);
    assert.match(p.data.loadError, /网络断了/);
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/staff/staff.wxml'), 'utf8');
    assert.ok(/<empty wx:elif="\{\{!loaded\}\}" plain="\{\{true\}\}" text="店员列表没拿到/.test(wxml));
    h.api(async (a) =>
      a === 'staff'
        ? [
            { _id: 'u1', me: true, owner: true, nickname: '十一', createdAt: 1 },
            { _id: 'u2', nickname: '小王', createdAt: 1 },
          ]
        : a === 'inviteInfo'
          ? { code: 'abc12345', oneTime: true, active: true, expiresAt: 2 }
          : {},
    );
    await p.load();
    assert.equal(p.data.loaded, true);
    assert.equal(p.data.list.length, 2);
    h.wx.showModal = (r) => r.success({ confirm: true, content: '   ' });
    await p.rename();
    assert.ok(!h.calls.some((c) => c.action === 'renameStaff'), '空称呼不提交');
    const d = defer();
    h.api(async (a) => (a === 'removeStaff' ? d.promise : []));
    h.wx.showModal = (r) => r.success({ confirm: true });
    const first = p.remove(ev({ i: 1 }));
    await new Promise((r) => setImmediate(r));
    assert.equal(p.data.busy, true);
    await p.remove(ev({ i: 1 }));
    await p.transfer(ev({ i: 1 }));
    d.resolve({});
    await first;
    assert.equal(h.calls.filter((c) => c.action === 'removeStaff').length, 1);
    assert.ok(!h.calls.some((c) => c.action === 'transferOwner'));
    assert.equal(p.data.busy, false);
  });
  await test('第三轮UI P3 桌台页：新增/删除处理中防连点、桌名不能为空、加载失败不重复弹提示、按钮有无障碍说明', async () => {
    const h = harness(),
      p = h.page('admin/tables/tables');
    h.api(async () => [{ _id: 't1', name: '1 号桌', sort: 0 }]);
    await p.load();
    assert.equal(h.calls[0].opts.silent, true, '加载失败只显示页内失败态');
    h.wx.showModal = (r) => r.success({ confirm: true, content: '  ' });
    await p.add();
    assert.ok(!h.calls.some((c) => c.action === 'saveTable'));
    assert.ok(h.events.some((x) => x[0] === 'toast' && /不能为空/.test(x[1].title)));
    const d = defer();
    h.api(async (a) => (a === 'saveTable' ? d.promise : []));
    h.wx.showModal = (r) => r.success({ confirm: true, content: '窗边' });
    const first = p.add();
    await new Promise((r) => setImmediate(r));
    await p.add();
    await p.del(ev({ i: 0 }));
    d.resolve({});
    await first;
    assert.equal(h.calls.filter((c) => c.action === 'saveTable').length, 1, '连点只建一张');
    assert.ok(!h.calls.some((c) => c.action === 'deleteTable'));
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/tables/tables.wxml'), 'utf8');
    assert.ok(
      /aria-label="\{\{item\.name\}\}，点按改名"/.test(wxml) &&
        /aria-label="删除\{\{item\.name\}\}"/.test(wxml) &&
        /aria-label="\{\{qrName\}\}的点单二维码/.test(wxml),
    );
  });
  await test('第三轮UI P3 标签打印页：加载失败不与“还没有配对/暂无任务”空态同时出现，失败不重复弹提示，首次加载有骨架', async () => {
    const h = harness(),
      p = h.page('admin/label-printer/label-printer');
    p.onLoad({ orderId: 'O1' });
    p.visible = true;
    h.api(async () => {
      throw new Error('网络断了');
    });
    await p.load();
    assert.equal(p.data.loaded, false);
    assert.match(p.data.loadError, /网络断了/);
    assert.ok(
      h.calls.every((c) => c.opts && c.opts.silent),
      '失败只在页内显示',
    );
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/label-printer/label-printer.wxml'), 'utf8');
    assert.ok(
      /<empty wx:if="\{\{loaded && !devices\.length\}\}"/.test(wxml) &&
        /<empty wx:if="\{\{loaded && !jobs\.length\}\}"/.test(wxml),
      '空态只在加载成功后显示',
    );
    assert.ok(/wx:if="\{\{loading && !loaded\}\}" class="state-loading"/.test(wxml));
    h.api(async (a) =>
      a === 'labelPrintJobs'
        ? { devices: [], jobs: [] }
        : a === 'adminOrder'
          ? { _id: 'O1', status: 'paid', items: [] }
          : {},
    );
    await p.load();
    assert.equal(p.data.loaded, true);
    assert.equal(p.data.loadError, '');
    p.onUnload();
  });
  await test('第三轮UI P3 团购汇总：失败文案带上下文；订单筛选后为空有说明；退差额处理中置灰', async () => {
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/group-summary/group-summary.wxml'), 'utf8');
    assert.ok(wxml.includes('text="团购汇总没拿到：{{loadError}}"'));
    assert.ok(
      wxml.includes('wx:if="{{onlyUnshipped ? !s.unshipped : !s.orders.length}}"') &&
        /没有待发货的订单/.test(wxml) &&
        /这个团还没有订单/.test(wxml),
    );
    assert.ok(
      /class="op \{\{mergingBusy \? 'is-busy' : ''\}\}"[^>]*bindtap="refundMerged"[^>]*aria-disabled="\{\{mergingBusy\}\}"/.test(
        wxml,
      ),
    );
    const h = harness(),
      p = h.page('admin/group-summary/group-summary');
    p.onLoad({ id: 'G1' });
    h.api(async () => {
      throw new Error('网络断了');
    });
    await p.load();
    assert.match(p.data.loadError, /网络断了/);
  });
  await test('第三轮UI P3 商品管理：清空分类名删除分类先确认；上下架处理中防连点；加载前不显示“共 0 个商品”', async () => {
    const h = harness(),
      p = h.page('admin/products/products');
    h.api(async () => ({ categories: [], products: [] }));
    const modals = [];
    h.wx.showModal = (r) => {
      modals.push(r);
      r.success(modals.length === 1 ? { confirm: true, content: '' } : { confirm: false });
    };
    await p.editCat({ _id: 'c1', name: '吐司' });
    assert.equal(modals.length, 2);
    assert.match(modals[1].title, /删除分类「吐司」/);
    assert.ok(!h.calls.some((c) => c.action === 'deleteCategory'), '取消确认不删除');
    h.wx.showModal = (r) => r.success({ confirm: true, content: '' });
    await p.editCat({});
    assert.ok(!h.calls.some((c) => c.action === 'saveCategory'), '新建空名不提交');
    const d = defer();
    h.api(async (a) => (a === 'saveProduct' ? d.promise : { categories: [], products: [] }));
    const first = p.toggleSale(ev({ id: 'p1', on: true }));
    assert.equal(p.data.togglingId, 'p1');
    await p.toggleSale(ev({ id: 'p1', on: true }));
    d.resolve({});
    await first;
    assert.equal(h.calls.filter((c) => c.action === 'saveProduct').length, 1);
    assert.equal(p.data.togglingId, '');
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/products/products.wxml'), 'utf8');
    assert.ok(wxml.includes("loaded ? '共 ' + total"));
    assert.ok(/aria-label="\{\{item\.onSale \? '下架' : '上架'\}\}\{\{item\.name\}\}"/.test(wxml));
  });
  await test('第三轮UI P3 团购管理：截团/重新开放说明后果并防连点；加载失败只显示页内失败态', async () => {
    const h = harness(),
      p = h.page('admin/groups/groups');
    h.api(async () => []);
    await p.load();
    assert.equal(h.calls[0].opts.silent, true);
    let m = null;
    h.wx.showModal = (r) => {
      m = r;
      r.success({ confirm: true });
    };
    const d = defer();
    h.api(async (a) => (a === 'closeGroup' ? d.promise : []));
    p.close(ev({ id: 'G1', closed: true }));
    assert.match(m.content, /重新开放后/);
    await new Promise((r) => setImmediate(r));
    assert.equal(p.data.closingId, 'G1');
    p.close(ev({ id: 'G1', closed: true }));
    d.resolve({});
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.calls.filter((c) => c.action === 'closeGroup').length, 1);
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/groups/groups.wxml'), 'utf8');
    assert.ok(/aria-disabled="\{\{closingId === item\._id\}\}"/.test(wxml));
  });
  await test('第三轮UI P3 后台订单列表：“去发货”带上这一单进发货页预选；恢复归档单防连点', async () => {
    const h = harness(),
      p = h.page('admin/orders/orders');
    p.goFulfillment(ev({ id: 'O 1' }));
    assert.ok(
      h.events.some(
        (x) => (x[0] === 'navigate' || x[0] === 'redirect') && x[1] === '/admin/fulfillment/fulfillment?orderId=O%201',
      ),
    );
    const d = defer();
    h.api(async (a) => (a === 'restoreOrder' ? d.promise : []));
    p.reload = async () => {};
    const first = p.restore(ev({ id: 'A' }));
    await p.restore(ev({ id: 'A' }));
    d.resolve({});
    await first;
    assert.equal(h.calls.filter((c) => c.action === 'restoreOrder').length, 1);
    assert.equal(p.data.busyIds.A, false);
  });
  await test('第三轮UI P3 店铺设置：保存中按钮显示“保存中…”并置灰；删除档位按钮写清删什么', async () => {
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/settings/settings.wxml'), 'utf8');
    assert.ok(wxml.includes("{{saving ? '保存中…' : '保存'}}") && /aria-disabled="\{\{saving\}\}"/.test(wxml));
    assert.ok(!/aria-role="button">删<\/text>/.test(wxml), '不再用单字“删”');
    for (const fn of ['delReduce', 'delTier', 'deleteTopup', 'deleteLevel'])
      assert.ok(new RegExp('bindtap="' + fn + '"[^>]*aria-label="删除').test(wxml), fn);
    // 行为：保存请求在途时 saving 为 true（按钮“保存中…”且重复点按不再提交），结束（含失败）后复位
    for (const fail of [false, true]) {
      const hs = harness(),
        sp = hs.page('admin/settings/settings'),
        d = defer();
      hs.api(async (action) => {
        if (action !== 'saveSettings') return {};
        await d.promise;
        if (fail) throw new Error('网络不太好');
        return {};
      });
      sp.setData({
        s: {},
        shippingFee: '',
        freeShippingOver: '',
        reduces: [],
        tiers: [],
        deliveryMaxKm: '5',
        deliveryFreeYuan: '',
        levels: [],
        topups: [],
        openingDays: [],
        isOwner: false,
      });
      const run = sp.save();
      assert.equal(sp.data.saving, true, '保存中按钮状态');
      await sp.save();
      assert.equal(hs.calls.filter((c) => c.action === 'saveSettings').length, 1, '保存中再点不重复提交');
      d.resolve();
      await run;
      assert.equal(sp.data.saving, false, fail ? '失败后恢复可点' : '保存完成恢复');
    }
  });
  await test('第三轮UI P3 商品编辑：归档后先清掉未保存提醒再返回并提示；新建空分类名给提示', async () => {
    const h = harness(),
      p = h.page('admin/product-edit/product-edit');
    let disabled = 0;
    h.wx.disableAlertBeforeUnload = () => disabled++;
    h.wx.enableAlertBeforeUnload = () => {};
    p.setData({ id: 'P1' });
    p.markDirty();
    h.api(async () => ({}));
    p.remove();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.ok(disabled > 0, '归档后关闭离开提醒');
    assert.equal(p.dirty, false);
    assert.ok(h.events.some((x) => x[0] === 'toast' && x[1].title === '已归档'));
    eq(h.events.at(-1), ['back']);
    h.wx.showModal = (r) => r.success({ confirm: true, content: ' ' });
    await p.newCategory();
    assert.ok(!h.calls.some((c) => c.action === 'saveCategory'));
    assert.ok(h.events.some((x) => x[0] === 'toast' && /分类名不能为空/.test(x[1].title)));
  });
  await test('第三轮UI P3 无障碍：所有 <image> 要么 aria-hidden（装饰/与文字重复），要么有 aria-label（二维码、封面、可点图）', () => {
    for (const file of files(ROOT).filter((f) => f.endsWith('.wxml'))) {
      const code = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
      for (const m of code.matchAll(/<image\b(?:[^<>"']|"[^"]*"|'[^']*')*>/g))
        assert.ok(
          /aria-hidden=|aria-label=/.test(m[0]),
          path.relative(ROOT, file) + ': ' + m[0].slice(0, 80) + ' 缺 aria-hidden 或 aria-label',
        );
    }
  });
  await test('第三轮UI P3 布局：订单号/对账引用等无空格长串可换行，不撑出屏幕；资金页订单号写明可点按复制', () => {
    const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(
      (
        read('admin/finance/finance.wxml').match(/class="small break-all">\{\{item\.text\}\} · \{\{item\.ref\}\}/g) ||
        []
      ).length,
      2,
    );
    assert.ok(
      /class="small muted break-all"[^>]*bindtap="copy"[^>]*>订单 \{\{item\.orderId\}\}（点按复制）/.test(
        read('admin/finance/finance.wxml'),
      ),
    );
    assert.ok(
      /shippingBatch\.results\}\}" wx:key="orderId" class="small break-all"/.test(
        read('admin/group-summary/group-summary.wxml'),
      ),
    );
    assert.ok(/class="order-ref break-all"[^>]*>原单 \{\{oid\}\}/.test(read('admin/fulfillment/fulfillment.wxml')));
    assert.ok(/\.break-all \{ word-break: break-all;/.test(normCss(read('app.wxss'))));
  });
  /* UI4_TESTS_END */

  /* ORDERS4_TESTS_START */
  await test('O4-P2 一键补货没在本次做完时明确提示后台继续处理，做完则只轻提示', async () => {
    const h = harness(),
      p = h.page('admin/products/products');
    p.dailyCount = 3;
    const modals = [];
    const show = h.wx.showModal;
    h.wx.showModal = (r) => {
      modals.push(r);
      show(r);
    };
    h.api(async (a) =>
      a === 'restock'
        ? { products: 2, skus: 2, carryPending: true, restockPending: 1 }
        : { categories: [], products: [] },
    );
    p.load = () => {};
    p.restock();
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(modals.some((m) => /后台继续处理/.test(m.content || '') && /还有 1 个商品/.test(m.content || '')));
    const n = harness(),
      q = n.page('admin/products/products');
    q.dailyCount = 3;
    q.load = () => {};
    n.api(async () => ({ products: 3, skus: 3 }));
    q.restock();
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(n.events.some((x) => x[0] === 'toast' && /已补货 3 个商品/.test(x[1].title)));
  });
  await test('O4-P2 改团同步领取时间：保存后告诉店员同步了几张订单并提醒通知顾客；顾客订单页显示调整提示、截止取较晚者', async () => {
    const h = harness(),
      p = h.page('admin/group-edit/group-edit');
    const modals = [];
    const show = h.wx.showModal;
    h.wx.showModal = (r) => {
      modals.push(r);
    };
    h.api(async () => ({ _id: 'G1', timesChanged: ['pickupEndAt'], syncedOrders: 4 }));
    p.setData({
      g: {
        title: '团',
        description: '',
        cover: '',
        shipNote: '',
        freeShipping: false,
        allowedFulfillments: ['express'],
        defaultCarrier: '',
      },
      items: [{ productId: 'p', skuId: 's', name: '可颂', price: '10', stock: '' }],
      startDate: '2026-11-26',
      startTime: '08:00',
      endDate: '2026-11-27',
      endTime: '08:00',
      closed: false,
      blocks: [],
      pickupDate: '',
      pickupStartTime: '',
      pickupEndTime: '',
      shipDate: '',
      shipTime: '',
      loaded: true,
      id: 'G1',
    });
    await p.save();
    h.wx.showModal = show;
    assert.ok(modals.some((m) => /已同步到 4 张未完成订单/.test(m.content) && /通知已下单的顾客/.test(m.content)));
    const util = h.load(path.join(ROOT, 'utils/util.js'));
    const o = util.decorateOrder({
      status: 'paid',
      fulfillment: 'pickup',
      source: 'group',
      items: [],
      pickupStartAt: 1,
      pickupEndAt: 2000,
      pickupExtendedUntil: 5000,
      groupTimesChangedAt: 100,
    });
    assert.equal(o.pickupTimeText, util.time(1) + ' — ' + util.time(5000));
    assert.ok(/调整了领取\/发货时间/.test(o.timesChangedText));
    assert.equal(
      util.decorateOrder({ status: 'completed', items: [], groupTimesChangedAt: 100 }).timesChangedText,
      '',
      '已完成的订单不再提示',
    );
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/order/order.wxml'), 'utf8');
    assert.ok(/wx:if="\{\{o\.timesChangedText\}\}"/.test(wxml));
  });
  await test('O4-P2 跑腿被平台取消：后台首页告警可点、列出订单并直达跑腿页；发货页订单标出需重新发单', async () => {
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/index/index.wxml'), 'utf8');
    const line = wxml.split('\n').find((l) => /d\.courierCancelled\}\}/.test(l)) || '';
    assert.ok(
      /aria-role="button"/.test(line) && /hover-class=/.test(line) && /fulfillment\?kind=courier/.test(line),
      '告警可点并直达跑腿页',
    );
    assert.ok(/wx:for="\{\{d\.courierCancelledOrders\}\}"/.test(wxml));
    const h = harness();
    h.api(async () => ({ groups: [], shipments: [], batches: [], availability: {}, carriers: [] }));
    const p = h.page('admin/fulfillment/fulfillment');
    await p.onLoad({ kind: 'courier' });
    assert.equal(p.data.kind, 'courier');
    assert.ok(
      /o\.courierCancelledAt/.test(fs.readFileSync(path.join(ROOT, 'admin/fulfillment/fulfillment.wxml'), 'utf8')),
    );
  });
  /* ORDERS4_TESTS_END */
  /* ORDERS5_TESTS_START */
  await test('O5-P2-1 运单异常：后台首页告警列出订单并可点进订单详情；发货页订单标出运单异常', async () => {
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/index/index.wxml'), 'utf8');
    assert.ok(/wx:if="\{\{d\.transportException\}\}"/.test(wxml));
    const row = wxml.split('\n').find((l) => /wx:for="\{\{d\.transportExceptionOrders\}\}"/.test(l)) || '';
    assert.ok(
      /aria-role="button"/.test(row) &&
        /hover-class=/.test(row) &&
        /admin\/order\/order\?id=\{\{item\._id\}\}/.test(row) &&
        /bindtap="go"/.test(row),
      '每单可点进订单详情',
    );
    assert.ok(
      /o\.logisticsExceptionAt/.test(fs.readFileSync(path.join(ROOT, 'admin/fulfillment/fulfillment.wxml'), 'utf8')),
    );
  });
  await test('O5-P2-3 改团时间同步失败：保存成功但提示订单时间稍后自动补做', async () => {
    const h = harness(),
      p = h.page('admin/group-edit/group-edit');
    const modals = [];
    const show = h.wx.showModal;
    h.wx.showModal = (r) => {
      modals.push(r);
    };
    h.api(async () => ({ _id: 'G1', timesChanged: ['pickupEndAt'], syncedOrders: 0, syncPending: true }));
    p.setData({
      g: {
        title: '团',
        description: '',
        cover: '',
        shipNote: '',
        freeShipping: false,
        allowedFulfillments: ['express'],
        defaultCarrier: '',
      },
      items: [{ productId: 'p', skuId: 's', name: '可颂', price: '10', stock: '' }],
      startDate: '2026-11-26',
      startTime: '08:00',
      endDate: '2026-11-27',
      endTime: '08:00',
      closed: false,
      blocks: [],
      pickupDate: '',
      pickupStartTime: '',
      pickupEndTime: '',
      shipDate: '',
      shipTime: '',
      loaded: true,
      id: 'G1',
    });
    await p.save();
    h.wx.showModal = show;
    assert.ok(modals.some((m) => /没成功/.test(m.content) && /自动补做/.test(m.content)));
  });
  await test('O5-P2-2A 改单预览显示满减口径提示（退过款的订单保留原分摊优惠）', async () => {
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/order/order.wxml'), 'utf8');
    assert.ok(/wx:if="\{\{changePreview\.promotionNote\}\}"[^>]*>\{\{changePreview\.promotionNote\}\}/.test(wxml));
  });
  /* ORDERS5_TESTS_END */
  /* UI5_TESTS_START */
  const flush = async (n = 6) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const lastTimer = (h) => [...h.timers.values()].pop();
  const withClock = async (start, fn) => {
    const real = Date.now;
    let t = start;
    Date.now = () => t;
    try {
      await fn(
        (ms) => {
          t += ms;
        },
        () => t,
      );
    } finally {
      Date.now = real;
    }
  };
  await test('UI5 P1 订单倒计时到期：只立即刷新一次，之后 15–30 秒低频查单且有上限，“去付款”置灰显示已超时', async () => {
    await withClock(1e12, async (advance, now) => {
      const h = harness(),
        p = h.page('pages/order/order');
      const expireAt = now() + 2000;
      h.api(async (a) =>
        a === 'order' ? { _id: 'o1', status: 'unpaid', expireAt, items: [], total: 100 } : { availableBalance: 0 },
      );
      await p.onLoad({ id: 'o1' });
      p.onShow();
      await flush();
      const orders = () => h.calls.filter((c) => c.action === 'order').length,
        wallets = () => h.calls.filter((c) => c.action === 'wallet').length;
      assert.equal(orders(), 1);
      assert.equal(p.data.expired, false);
      assert.equal(wallets(), 1);
      advance(3000);
      lastTimer(h).fn();
      await flush();
      assert.equal(orders(), 2, '到期只刷新一次');
      assert.equal(p.data.expired, true);
      for (let i = 0; i < 10; i++) {
        lastTimer(h).fn();
        await flush();
      }
      assert.equal(orders(), 2, '服务端仍返回待付款时不再立即重读（原来 3 秒 30 次）');
      assert.equal(wallets(), 1, '已超时不再读钱包');
      advance(15001);
      lastTimer(h).fn();
      await flush();
      assert.equal(orders(), 3, '15 秒后低频查一次');
      lastTimer(h).fn();
      await flush();
      assert.equal(orders(), 3);
      advance(20001);
      lastTimer(h).fn();
      await flush();
      assert.equal(orders(), 4, '退避到 20 秒');
      for (let i = 0; i < 40 && h.timers.size; i++) {
        advance(30001);
        lastTimer(h).fn();
        await flush();
      }
      assert.equal(orders(), 2 + 10, '最多低频查 10 次');
      assert.equal(h.timers.size, 0, '用尽后停表');
      assert.match(p.data.waitGaveUp, /下拉刷新/);
      await p.pay();
      assert.equal(h.calls.filter((c) => c.action === 'payOrder').length, 0, '已超时不能付款');
      assert.ok(h.events.some((x) => x[0] === 'toast' && /已超时，等待关单/.test(x[1].title)));
      p.onPullDownRefresh();
      await flush();
      assert.equal(p.data.waitGaveUp, '', '下拉刷新重新计数');
      assert.equal(h.timers.size, 1);
      // 服务端关单后恢复正常显示
      h.api(async (a) => (a === 'order' ? { _id: 'o1', status: 'cancelled', items: [], total: 100 } : {}));
      advance(15001);
      lastTimer(h).fn();
      await flush();
      assert.equal(p.data.o.status, 'cancelled');
      assert.equal(p.data.expired, false);
      // 改单补款到期同样只刷新一次
      const h2 = harness(),
        q = h2.page('pages/order/order');
      const cAt = now() + 1000;
      h2.api(async (a) =>
        a === 'order'
          ? {
              _id: 'o2',
              status: 'paid',
              items: [],
              total: 100,
              pendingChange: { _id: 'c1', status: 'awaiting_payment', difference: 100, expireAt: cAt },
            }
          : { availableBalance: 0 },
      );
      await q.onLoad({ id: 'o2' });
      q.onShow();
      await flush();
      advance(2000);
      lastTimer(h2).fn();
      await flush();
      for (let i = 0; i < 5; i++) {
        lastTimer(h2).fn();
        await flush();
      }
      assert.equal(h2.calls.filter((c) => c.action === 'order').length, 2);
      assert.equal(q.data.changeExpired, true);
      await q.paySupplement();
      assert.equal(h2.calls.filter((c) => c.action === 'payChange').length, 0);
    });
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/order/order.wxml'), 'utf8');
    assert.ok(/disabled="\{\{busy \|\| confirming \|\| expired\}\}"[^>]*bindtap="pay"/.test(wxml), '去付款超时置灰');
    assert.ok(wxml.includes('已超时，等待关单'));
    assert.ok(/disabled="\{\{busy \|\| confirming \|\| changeExpired\}\}"[^>]*bindtap="paySupplement"/.test(wxml));
  });
  await test('UI5 P2-1 付款后“确认中”：带 paying=1 进详情显示确认中、禁用去付款，每 5 秒查单直到状态变化，最多约 1 分钟', async () => {
    // pay.js：微信已付但 confirmPay 没确认到时回调 onConfirming
    const hp = harness();
    const pay = hp.load(path.join(ROOT, 'utils/pay.js'));
    let hooked = 0;
    hp.api(async (a) => (a === 'payOrder' ? { payment: { timeStamp: '1' } } : { status: 'unpaid' }));
    assert.equal(await pay.payOrder('o1', 'wechat', { onConfirming: () => hooked++ }), false);
    assert.equal(hooked, 1);
    hp.api(async (a) => {
      if (a === 'payOrder') return { payment: {} };
      throw new Error('超时');
    });
    await pay.payOrder('o1', 'wechat', { onConfirming: () => hooked++ });
    assert.equal(hooked, 2);
    hp.wx.requestPayment = (r) => r.fail({ errMsg: 'requestPayment:fail cancel' });
    await pay.payOrder('o1', 'wechat', { onConfirming: () => hooked++ });
    assert.equal(hooked, 2, '取消付款不算确认中');
    // 结算页：确认中跳详情带 paying=1
    const hc = harness(),
      c = hc.page('pages/checkout/checkout');
    c.scope = 'takeout';
    hc.api(async (a) => (a === 'payOrder' ? { payment: {} } : { status: 'unpaid' }));
    c.setData({ method: 'wechat', quote: null, pickupPhone: '' });
    await c.payAndOpen({ _id: 'o9' });
    assert.ok(hc.events.some((x) => x[0] === 'redirect' && x[1] === '/pages/order/order?id=o9&paying=1'));
    await withClock(1e12, async (advance, now) => {
      const h = harness(),
        p = h.page('pages/order/order');
      let status = 'unpaid';
      const expireAt = now() + 600000;
      h.api(async (a) =>
        a === 'order' ? { _id: 'o1', status, expireAt, items: [], total: 100 } : { availableBalance: 500 },
      );
      await p.onLoad({ id: 'o1', paying: '1' });
      p.onShow();
      await flush();
      const orders = () => h.calls.filter((x) => x.action === 'order').length;
      assert.equal(p.data.confirming, true);
      assert.equal(h.calls.filter((x) => x.action === 'wallet').length, 0);
      await p.pay();
      assert.equal(h.calls.filter((x) => x.action === 'payOrder').length, 0, '确认中不能再付');
      lastTimer(h).fn();
      await flush();
      assert.equal(orders(), 1, '未到 5 秒不查');
      advance(5001);
      lastTimer(h).fn();
      await flush();
      assert.equal(orders(), 2);
      status = 'paid';
      advance(5001);
      lastTimer(h).fn();
      await flush();
      assert.equal(p.data.o.status, 'paid');
      assert.equal(p.data.confirming, false);
      // 一直确认不到：最多 12 次后恢复去付款并提示勿重复支付
      const h2 = harness(),
        q = h2.page('pages/order/order');
      h2.api(async (a) =>
        a === 'order' ? { _id: 'o2', status: 'unpaid', expireAt, items: [], total: 100 } : { availableBalance: 500 },
      );
      await q.onLoad({ id: 'o2', paying: '1' });
      q.onShow();
      await flush();
      for (let i = 0; i < 30 && q.data.confirming; i++) {
        advance(5001);
        lastTimer(h2).fn();
        await flush();
      }
      assert.equal(h2.calls.filter((x) => x.action === 'order').length, 1 + 12 + 1, '12 次查单后再读一次订单恢复付款');
      assert.equal(q.data.confirming, false);
      assert.equal(q.data.confirmTimeout, true);
      assert.equal(q.data.wallet.availableBalance, 500);
      for (let i = 0; i < 5; i++) {
        advance(5001);
        lastTimer(h2).fn();
        await flush();
      }
      assert.equal(h2.calls.filter((x) => x.action === 'order').length, 14, '超时后不再确认轮询');
      // 详情页付款后没确认到：进入确认中
      h2.api(async (a) =>
        a === 'payOrder'
          ? { payment: {} }
          : a === 'confirmPay'
            ? { status: 'unpaid' }
            : a === 'order'
              ? { _id: 'o2', status: 'unpaid', expireAt, items: [], total: 100 }
              : { availableBalance: 500 },
      );
      await q.pay();
      assert.equal(q.data.confirming, true);
      assert.equal(q.data.confirmTimeout, false);
    });
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/order/order.wxml'), 'utf8');
    assert.ok(wxml.includes('支付确认中，请勿重复付款') && wxml.includes('如已扣款请勿重复支付'));
  });
  await test('UI5 P2-2 结算入口防连点：同一页面 800ms 内重复跳转只打开一次；所有跳转统一走 navigate；结算页回到前台发现托盘已下单清空时转空态、不能再下单', async () => {
    await withClock(2e12, async (advance) => {
      const h = harness(),
        util = h.load(path.join(ROOT, 'utils/util.js'));
      const navs = () => h.events.filter((x) => x[0] === 'navigate').length;
      const menu = h.page('pages/menu/menu');
      menu.setData({ mode: 'takeout', sum: { count: 2 }, tableId: '', status: { open: true } });
      menu.checkout();
      menu.checkout();
      assert.equal(navs(), 1, '双击去结算只开一个结算页');
      advance(300);
      menu.checkout();
      assert.equal(navs(), 1);
      advance(900);
      menu.checkout();
      assert.equal(navs(), 2, '过了节流时间可以再进');
      util.navigate('/pages/order/order?id=a');
      util.navigate('/pages/order/order?id=b');
      assert.equal(navs(), 4, '不同页面不互相拦');
      const g = h.page('pages/group/group');
      g.id = 'G1';
      g.setData({ state: 'active', sum: { count: 1 }, g: { allowedFulfillments: ['express'] } });
      advance(1000);
      g.join();
      g.join();
      assert.equal(navs(), 5, '双击我要接龙只开一次');
    });
    for (const file of files(ROOT).filter((f) => f.endsWith('.js') && !f.endsWith(path.join('utils', 'util.js'))))
      assert.ok(
        !/wx\.navigateTo\(/.test(fs.readFileSync(file, 'utf8')),
        path.relative(ROOT, file) + ': 页面跳转请用 util.navigate（防连点、页面栈满兜底）',
      );
    // 结算页：另一个结算页已下单清空托盘后，回到这页不能再用内存里的旧明细下单
    const h = harness(),
      cart = h.load(path.join(ROOT, 'utils/cart.js'));
    cart.change(
      'takeout',
      { productId: 'p1', skuId: 's1', name: '可颂', skuName: '默认', price: 1200, image: '', max: null },
      2,
    );
    h.api(async (a) =>
      a === 'checkoutQuote'
        ? { total: 2400, quoteToken: 'q', options: [{ fulfillment: 'pickup', available: true }] }
        : a === 'wallet'
          ? { availableBalance: 0 }
          : {},
    );
    const c = h.page('pages/checkout/checkout');
    await c.onLoad({ source: 'menu', mode: 'takeout' });
    await flush();
    assert.equal(c.data.lines.length, 1);
    assert.equal(c.data.quoteReady, true);
    cart.clear('takeout');
    const before = h.calls.length;
    c.onShow();
    await flush();
    assert.equal(c.data.lines.length, 0, '托盘已清空：结算页转空态');
    assert.equal(c.data.quoteReady, false);
    assert.ok(!h.calls.slice(before).some((x) => x.action === 'checkoutQuote'), '空托盘不再报价');
    await c.submit();
    assert.ok(!h.calls.some((x) => x.action === 'createOrder'), '不能用旧明细下单');
    assert.ok(h.events.some((x) => x[0] === 'toast' && /托盘已经下单或清空/.test(x[1].title)));
    // 托盘被改了数量：回到前台按最新托盘重新报价
    const h3 = harness(),
      cart3 = h3.load(path.join(ROOT, 'utils/cart.js'));
    const line = { productId: 'p1', skuId: 's1', name: '可颂', skuName: '默认', price: 1200, image: '', max: null };
    cart3.change('takeout', line, 2);
    h3.api(async (a) =>
      a === 'checkoutQuote' ? { total: 2400, quoteToken: 'q', options: [] } : { availableBalance: 0 },
    );
    const c3 = h3.page('pages/checkout/checkout');
    await c3.onLoad({ source: 'menu', mode: 'takeout' });
    await flush();
    cart3.change('takeout', line, 1);
    c3.onShow();
    await flush();
    assert.equal(c3.data.lines[0].qty, 3);
    assert.equal(c3.data.goods, 3600);
    assert.equal(h3.calls.filter((x) => x.action === 'checkoutQuote').at(-1).params.items[0].qty, 3);
  });
  await test('UI5 P2-3 店主调整余额：提交前最终确认“给谁、增加/扣减多少、原因”（警示色），取消不提交；处理中防连点', async () => {
    const h = harness(),
      p = h.page('admin/finance/finance');
    const modals = [];
    let answers = [];
    h.wx.showModal = (r) => {
      modals.push(r);
      const a = answers.shift() || { confirm: false };
      r.success(a);
    };
    p.load = async () => {};
    p.setData({
      users: [
        { _id: '', label: '全部顾客' },
        { _id: 'U1', name: '小王', label: '小王 · 余额¥80.00' },
      ],
      userIndex: 1,
    });
    let resolve;
    h.api((a) =>
      a === 'adjustBalance'
        ? new Promise((r) => {
            resolve = r;
          })
        : {},
    );
    answers = [{ confirm: true, content: '-50' }, { confirm: true, content: '多充了' }, { confirm: false }];
    await p.adjust();
    assert.equal(modals.length, 3, '金额、原因之后还有一步最终确认');
    const last = modals[2];
    assert.match(last.title, /扣减/);
    assert.match(last.title + last.content, /小王/);
    assert.match(last.title, /¥50(?!\d)/);
    assert.match(last.content, /多充了/);
    assert.equal(last.confirmColor, '#c9573d');
    assert.ok(!h.calls.some((c) => c.action === 'adjustBalance'), '最终确认取消不提交');
    answers = [{ confirm: true, content: '20' }, { confirm: true, content: '补偿' }, { confirm: true }];
    const run = p.adjust();
    await flush();
    assert.match(modals[5].title, /增加/);
    assert.equal(p.data.busy, true, '提交中 busy');
    const n = modals.length;
    await p.adjust();
    assert.equal(modals.length, n, '处理中再点不弹输入框');
    resolve({});
    await run;
    assert.equal(p.data.busy, false);
    assert.equal(h.calls.filter((c) => c.action === 'adjustBalance').length, 1);
    assert.equal(h.calls.find((c) => c.action === 'adjustBalance').params.delta, 2000);
    const wxml = fs.readFileSync(path.join(ROOT, 'admin/finance/finance.wxml'), 'utf8');
    assert.ok(/class="op\{\{busy \? ' is-busy' : ''\}\}" bindtap="adjust"/.test(wxml), '调整余额入口处理中置灰');
  });
  await test('UI5 P2-4 首页首屏：特色商品到达前占同高骨架，到达后无商品才收起；上次内容缓存先显示；失败收起骨架给重试；触摸轮播后停自动轮播', async () => {
    const hero = { _id: 'h1', name: '可颂', dinein: true, images: ['a.jpg'], skus: [{ price: 1200, stock: null }] };
    const h = harness(),
      p = h.page('pages/index/index'),
      gate = defer();
    h.api(() =>
      gate.promise.then(() => ({
        heroProducts: [hero],
        featured: [],
        groups: [{ _id: 'g1', title: '团', startAt: 0, endAt: Date.now() + 9e6, items: [] }],
      })),
    );
    p.onLoad();
    assert.equal(p.data.homeLoaded, false, '首次加载中显示骨架');
    const loading = p.load();
    assert.equal(p.data.homeLoaded, false);
    gate.resolve();
    await loading;
    assert.equal(p.data.homeLoaded, true);
    assert.equal(p.data.heroProducts.length, 1);
    const cached = h.storage.get('home_cache_v1');
    assert.ok(cached && cached.heroProducts.length === 1, '成功后缓存首页内容');
    // 再次打开：先用缓存渲染，布局不跳
    const h2 = harness(),
      q = h2.page('pages/index/index');
    h2.storage.set('home_cache_v1', cached);
    h2.api(() => new Promise(() => {}));
    q.onLoad();
    assert.equal(q.data.homeLoaded, true);
    eq(
      q.data.heroProducts.map((x) => x._id),
      ['h1'],
    );
    assert.equal(q.data.groups.length, 1);
    // 没有特色商品：收起骨架
    const h3 = harness(),
      r = h3.page('pages/index/index');
    h3.api(async () => ({ heroProducts: [], featured: [], groups: [] }));
    r.onLoad();
    await r.load();
    assert.equal(r.data.homeLoaded, true);
    assert.equal(r.data.heroProducts.length, 0);
    // 失败且没有内容：收起骨架，显示重试
    const h4 = harness(),
      s = h4.page('pages/index/index');
    h4.api(async () => {
      throw new Error('net');
    });
    s.onLoad();
    await s.load();
    assert.equal(s.data.homeLoaded, true);
    assert.equal(s.data.homeError, true);
    // 触摸后停止自动轮播（P3-6）
    assert.equal(p.data.heroAutoplay, true);
    p.pauseHero();
    assert.equal(p.data.heroAutoplay, false);
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8'),
      wxss = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxss'), 'utf8');
    assert.ok(/<view wx:if="\{\{!homeLoaded\}\}" class="feature-skel"[^>]*aria-hidden="true"/.test(wxml), '首屏骨架');
    assert.ok(wxml.indexOf('feature-skel') < wxml.indexOf('class="doors"'));
    const skelH = (wxss.match(/\.feature-skel \{[^}]*height: (\d+)rpx/) || [])[1],
      swiperH = (wxss.match(/\.feature-swiper \{[^}]*height: (\d+)rpx/) || [])[1];
    assert.ok(skelH && swiperH && Number(skelH) >= Number(swiperH), '骨架不矮于轮播');
    assert.ok(/bindtouchstart="pauseHero"/.test(wxml));
  });
  await test('UI5 P2-5 团购详情图片：商品图用 360px 小图并懒加载、封面用中图，预览仍传原图；P3-11/12 无图不可点“查看大图”，读屏说明是哪一款', async () => {
    const g = fs.readFileSync(path.join(ROOT, 'pages/group/group.wxml'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const imgs = [...g.matchAll(/<image\b(?:[^<>"']|"[^"]*"|'[^']*')*>/g)].map((m) => m[0]);
    assert.ok(
      imgs.every((t) => !/\ssrc="\{\{(?:f\.img\()?(?:item\.image|g\.cover)\)?\}\}"/.test(t)),
      '团购详情不再直接加载原图',
    );
    const item = imgs.find((t) => /bindtap="preview"/.test(t)) || '';
    assert.ok(
      /src="\{\{f\.thumb\(item\.image\)\}\}"/.test(item) &&
        /\blazy-load\b/.test(item) &&
        /data-src="\{\{item\.image\}\}"/.test(item),
      '商品图小图+懒加载，预览原图',
    );
    assert.ok(/aria-label="\{\{item\.name\}\}，查看大图"/.test(item), '读屏说明是哪一款');
    assert.ok(/wx:if="\{\{item\.image\}\}"/.test(item), '有图才可点');
    assert.ok(
      imgs.some(
        (t) => /class="it-img"/.test(t) && /wx:else/.test(t) && /aria-hidden="true"/.test(t) && !/bindtap/.test(t),
      ),
      '无图占位不可点',
    );
    assert.ok(
      imgs.some((t) => /class="cover"/.test(t) && /src="\{\{f\.cover\(g\.cover\)\}\}"/.test(t)),
      '封面用中图',
    );
    const m = fs.readFileSync(path.join(ROOT, 'pages/menu/menu.wxml'), 'utf8');
    const dimgs = [...m.matchAll(/<image\b(?:[^<>"']|"[^"]*"|'[^']*')*>/g)]
      .map((x) => x[0])
      .filter((t) => /class="d-img"/.test(t));
    assert.ok(
      dimgs.some(
        (t) =>
          /wx:if="\{\{item\}\}"/.test(t) &&
          /bindtap="previewImg"/.test(t) &&
          /aria-label="\{\{detail\.name\}\}，查看大图"/.test(t),
      ),
    );
    assert.ok(
      dimgs.some((t) => /wx:else/.test(t) && /aria-hidden="true"/.test(t) && !/bindtap/.test(t)),
      '菜单详情无图占位不可点',
    );
    const h = harness(),
      p = h.page('pages/menu/menu');
    let previews = 0;
    h.wx.previewImage = () => previews++;
    p.setData({ detail: { images: [] } });
    p.previewImg(ev({ src: '' }));
    assert.equal(previews, 0, '空图不打开预览');
  });
  await test('UI5 P3-1/2/3 文案统一：余额整单支付同一叫法；顾客端统一“联系店家”；负数金额写“-¥”，余额增减写“+¥/-¥”', async () => {
    const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const rel of ['pages/checkout/checkout.wxml', 'pages/order/order.wxml']) {
      assert.ok(read(rel).includes('余额支付（整单）'), rel);
      assert.ok(!/余额支付整单|足额余额支付/.test(read(rel)), rel);
    }
    for (const file of files(ROOT).filter((f) => /\.(wxml|js)$/.test(f)))
      assert.ok(!/联系店铺/.test(fs.readFileSync(file, 'utf8')), path.relative(ROOT, file) + ': 统一写“联系店家”');
    const fmt = { exports: {} };
    vm.runInNewContext(read('utils/fmt.wxs'), { module: fmt, getRegExp: (p, f) => new RegExp(p, f) });
    const h = harness(),
      util = h.load(path.join(ROOT, 'utils/util.js'));
    for (const [fen, yuan, signed] of [
      [-1250, '-¥12.5', '-¥12.5'],
      [1250, '¥12.5', '+¥12.5'],
      [0, '¥0', '¥0'],
      [-1, '-¥0.01', '-¥0.01'],
    ]) {
      assert.equal(fmt.exports.yuan(fen), yuan);
      assert.equal(util.yuan(fen), yuan);
      assert.equal(fmt.exports.signed(fen), signed);
      assert.equal(util.signedYuan(fen), signed);
    }
    const fin = read('admin/finance/finance.wxml');
    for (const k of ['summary.cash', 'summary.sales', 'summary.wallet'])
      assert.ok(fin.includes('{{f.yuan(' + k + ')}}') && !fin.includes('¥{{f.money(' + k + ')}}'), k);
    const p = h.page('admin/finance/finance');
    p.rawRows = [
      { type: 'adjust', walletDelta: -500, createdAt: 1 },
      { type: 'adjust', walletDelta: 300, createdAt: 2 },
    ];
    p.renderRows();
    eq(
      p.data.rows.map((r) => r.walletText),
      ['-¥5', '+¥3'],
    );
    // 行为：会员页余额明细的变动金额带正负号
    const mh = harness(),
      mp = mh.page('pages/member/member');
    mh.api(() => ({
      mock: false,
      availableBalance: 100,
      topupTiers: [],
      ledger: [
        { type: 'adjust', walletDelta: -500, createdAt: 1 },
        { type: 'topup', balanceDelta: 300, createdAt: 2 },
      ],
      topups: [],
    }));
    await mp.load();
    eq(
      mp.data.ledger.map((r) => r.deltaText),
      ['-¥5', '+¥3'],
    );
  });
  await test('UI5 P3-4/5 对比度：“确认并付款”报价未就绪不再整体降透明度（虚线描边、文字 ≥4.5:1）；说明色 --muted 在纸底 2 色上也 ≥4.5:1', () => {
    const app = fs.readFileSync(path.join(ROOT, 'app.wxss'), 'utf8');
    const tok = (name) => app.match(new RegExp('--' + name + ':\\s*(#[0-9a-fA-F]{6})'))[1];
    const linear = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    const lum = (hex) => {
      const c = [1, 3, 5].map((i) => linear(parseInt(hex.slice(i, i + 2), 16) / 255));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (a, b) => {
      const x = lum(tok(a)),
        y = lum(tok(b));
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    };
    assert.ok(ratio('muted', 'paper-2') >= 4.5, 'muted / paper-2 ' + ratio('muted', 'paper-2').toFixed(2));
    for (const file of files(ROOT).filter((f) => f.endsWith('.wxss'))) {
      const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const mm of code.matchAll(/--muted(?:\s*:|,)\s*(#[0-9a-fA-F]{6})/g))
        assert.equal(
          mm[1].toLowerCase(),
          tok('muted').toLowerCase(),
          path.relative(ROOT, file) + ': --muted 兜底色与 app.wxss 一致',
        );
    }
    const m = app.match(/\n\.btn\.pending\s*\{([^}]*)\}/);
    assert.ok(m, '缺少 .btn.pending');
    assert.ok(!/opacity/.test(m[1]) && /dashed/.test(m[1]), '待就绪按钮用虚线描边，不降透明度');
    const color = (m[1].match(/(?:^|;)\s*color:\s*var\(--([\w-]+)\)/) || [])[1],
      bg = (m[1].match(/background:\s*var\(--([\w-]+)\)/) || [])[1];
    assert.ok(color && bg && ratio(color, bg) >= 4.5, '待就绪按钮文字对比度 ≥4.5');
  });
  await test('UI5 P3-9/10 列表 key 与分类跳转：wx:key 不得写成循环下标变量名（会去取 item 上不存在的字段）；再点同一分类也能滚回去，离开页面清定时器', () => {
    for (const file of files(ROOT).filter((f) => f.endsWith('.wxml'))) {
      const code = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
      for (const m of code.matchAll(/<[\w-]+\b(?:[^<>"']|"[^"]*"|'[^']*')*\bwx:for=(?:[^<>"']|"[^"]*"|'[^']*')*>/g)) {
        const idx = (m[0].match(/wx:for-index="(\w+)"/) || [])[1],
          key = (m[0].match(/wx:key="([^"]+)"/) || [])[1];
        assert.ok(
          !idx || idx === 'index' || key !== idx,
          path.relative(ROOT, file) + ': wx:key="' + key + '" 是下标变量名，应写 wx:key="index" 或唯一字段',
        );
      }
    }
    assert.ok(
      /wx:for="\{\{sections\}\}"[^>]*wx:key="key"/.test(
        fs.readFileSync(path.join(ROOT, 'pages/menu/menu.wxml'), 'utf8'),
      ),
      '菜单分区用分类 key',
    );
    const h = harness(),
      p = h.page('pages/menu/menu'),
      seen = [];
    h.wx.nextTick = (fn) => fn();
    const set = p.setData;
    p.setData = (patch) => {
      if ('scrollInto' in patch) seen.push(patch.scrollInto);
      set(patch);
    };
    p.tapCat(ev({ i: 1 }));
    p.tapCat(ev({ i: 1 }));
    eq(seen, ['', 'sec-1', '', 'sec-1'], '先置空再设值，同一分类再次点按也会触发滚动');
    // 行为：点分类后的滚动锁定时器在离开页面时清掉
    assert.ok(p.lockTimer && h.timeouts.has(p.lockTimer), '点分类开了滚动锁定时器');
    const lock = p.lockTimer;
    p.onUnload();
    assert.ok(!h.timeouts.has(lock), '离开菜单页清掉滚动锁定时器');
  });
  await test('UI5 P3-13/14/15/30 结算页：建单后金额变化弹窗按“继续付款”说明订单已建好；没有报价时合计显示“待核对”；自取电话填了不足 11 位提示并拦截；首份报价前底栏写“正在核对费用…”', async () => {
    const h = harness(),
      c = h.page('pages/checkout/checkout');
    const modals = [];
    h.wx.showModal = (r) => {
      modals.push(r);
      r.success({ confirm: false });
    };
    c.scope = 'takeout';
    c.setData({ method: 'wechat', quote: { total: 1000 }, pickupPhone: '' });
    await c.payAndOpen({ _id: 'o1', total: 1200 });
    assert.match(modals[0].title, /订单金额已更新/);
    assert.match(modals[0].content, /¥12/);
    assert.match(modals[0].content, /订单已保存/);
    assert.equal(modals[0].confirmText, '继续付款');
    assert.ok(!h.calls.some((x) => x.action === 'payOrder'), '不确认不付款');
    assert.ok(
      h.events.some((x) => x[0] === 'redirect' && x[1] === '/pages/order/order?id=o1'),
      '取消后进订单详情，可稍后付款',
    );
    const fresh = harness().page('pages/checkout/checkout');
    assert.equal(fresh.data.missingHint, '正在核对费用…', '首份报价前不留空白提示行');
    // 自取电话
    const h2 = harness(),
      d = h2.page('pages/checkout/checkout');
    d.scope = 'takeout';
    d.setData({
      fulfillment: 'pickup',
      mode: 'takeout',
      quoteReady: true,
      quote: { total: 100 },
      lines: [{ productId: 'p', skuId: 's', qty: 1 }],
      pickupPhone: '138',
    });
    await d.submit();
    assert.ok(!h2.calls.some((x) => x.action === 'createOrder'), '电话不足 11 位不下单');
    assert.ok(h2.events.some((x) => x[0] === 'toast' && /联系电话需 ?11 ?位/.test(x[1].title)));
    const wxml = fs.readFileSync(path.join(ROOT, 'pages/checkout/checkout.wxml'), 'utf8');
    assert.ok(/wx:if="\{\{pickupPhone && pickupPhone\.length !== 11\}\}"[^>]*>需11位/.test(wxml), '电话输入框旁提示');
    assert.equal(
      (wxml.match(/<price wx:if="\{\{quote\}\}" value="\{\{quote\.total\}\}"/g) || []).length,
      2,
      '两处合计只在有报价时显示金额',
    );
    assert.equal((wxml.match(/<text wx:else class="[^"]*">待核对<\/text>/g) || []).length, 2);
  });
  await test('UI5 P3-16/17/18/19 后台订单：从详情返回保留已加载页数；待出餐/待配送都写明自动刷新；单号为空点交寄有提示；归档后返回失败改回订单列表；改单候选商品读取失败显示错误和重试而非“没有可选商品”', async () => {
    const h = harness(),
      p = h.page('admin/orders/orders');
    const rows = (n, off = 0) =>
      Array.from({ length: n }, (_, i) => ({ _id: 'o' + (off + i), status: 'paid', items: [] }));
    h.api(async (a, q) => (a === 'adminOrders' ? rows(20, q.page * 20) : {}));
    p.onShow();
    await flush();
    p.onReachBottom();
    await flush();
    assert.equal(p.data.list.length, 40);
    assert.equal(p.page, 2);
    p.onHide();
    const before = h.calls.length;
    p.onShow();
    await flush();
    const pages = h.calls
      .slice(before)
      .filter((c) => c.action === 'adminOrders')
      .map((c) => c.params.page);
    eq(pages.sort(), [0, 1], '返回时按已加载页数整体刷新');
    assert.equal(p.data.list.length, 40);
    assert.equal(p.page, 2);
    const ow = fs.readFileSync(path.join(ROOT, 'admin/orders/orders.wxml'), 'utf8');
    assert.ok(
      /wx:if="\{\{tab === 'dinein' \|\| tab === 'delivery'\}\}"[^>]*>每 20 秒自动刷新/.test(ow),
      '两个轮询 tab 都提示',
    );
    const h2 = harness(),
      d = h2.page('admin/order/order');
    d.id = 'O1';
    d.setData({ expressNo: '' });
    await d.ship();
    assert.ok(h2.events.some((x) => x[0] === 'toast' && /请先填写快递单号/.test(x[1].title)));
    h2.wx.navigateBack = (r) => (r && r.fail ? r.fail({}) : null);
    h2.api(async () => ({}));
    await d.remove();
    assert.ok(
      h2.events.some((x) => x[0] === 'redirect' && x[1] === '/admin/orders/orders'),
      '分享/扫码直接进入时返回失败改回列表',
    );
    const h3 = harness(),
      c = h3.page('admin/order/order');
    h3.api(async (a) => {
      if (a === 'products') throw new Error('网络断了');
      return {};
    });
    c.setData({ o: { editable: true, items: [], source: 'menu' } });
    await c.openChange();
    assert.equal(c.data.candidates.length, 0);
    assert.match(c.data.candidatesError, /网络断了/);
    h3.api(async (a) =>
      a === 'products'
        ? {
            products: [
              { _id: 'p', name: '可颂', onSale: true, images: [], skus: [{ id: 's', name: '默认', price: 100 }] },
            ],
          }
        : {},
    );
    await c.retryCandidates();
    assert.equal(c.data.candidatesError, '');
    assert.equal(c.data.candidates.length, 1);
    const dw = fs.readFileSync(path.join(ROOT, 'admin/order/order.wxml'), 'utf8');
    assert.ok(
      /wx:if="\{\{candidatesError\}\}"[^>]*bindtap="retryCandidates"/.test(dw) &&
        /<empty wx:elif="\{\{!candidates\.length\}\}" text="没有可选商品"/.test(dw),
    );
  });
  await test('UI5 自查 返回上一页都带兜底：从分享/扫码/通知直接进入（没有上一页）时不卡住，util.back 返回失败改用 reLaunch', () => {
    for (const file of files(ROOT).filter((f) => f.endsWith('.js')))
      assert.ok(
        !/wx\.navigateBack\(\s*\)/.test(fs.readFileSync(file, 'utf8')),
        path.relative(ROOT, file) + ': navigateBack 需带 fail 兜底（可用 util.back）',
      );
    const h = harness(),
      util = h.load(path.join(ROOT, 'utils/util.js'));
    const seen = [];
    h.wx.navigateBack = (r) => r.fail({});
    h.wx.reLaunch = (r) => seen.push(r.url);
    util.back('/admin/index/index');
    eq(seen, ['/admin/index/index']);
  });
  await test('UI5 P3-20/21/22/23 后台表单：资金页只首次全屏读取、店主身份只查一次；暂停恢复时间用 picker-box、会员等级输入有读屏标签；满减/配送无效档保存前点明是哪一档；编辑团购未保存离开提醒', async () => {
    const h = harness(),
      p = h.page('admin/finance/finance');
    let logins = 0;
    h.app.login = async () => {
      logins++;
      return { isOwner: true };
    };
    h.api(async (a) =>
      a === 'financeLedger'
        ? { ledger: [], users: [], topups: [], summary: { cash: 0, wallet: 0, sales: 0 } }
        : { refunds: [] },
    );
    await p.onLoad({});
    await p.onShow();
    await flush();
    await p.onShow();
    await flush();
    const loads = h.calls.filter((c) => c.action === 'financeLedger');
    assert.equal(loads.length, 2);
    assert.equal(loads[0].opts.loading, '读取流水');
    assert.ok(!loads[1].opts.loading, '返回时静默刷新');
    assert.equal(logins, 1, '店主身份只查一次');
    const sw = fs.readFileSync(path.join(ROOT, 'admin/settings/settings.wxml'), 'utf8');
    assert.ok(
      /bindchange="onPauseTime"><view class="picker-box">\{\{pauseTime\}\}<\/view><\/picker>/.test(sw),
      '恢复时间 picker-box',
    );
    assert.ok(
      /data-k="name" bindinput="onLevel"[^>]*aria-label="会员等级名称"/.test(sw) &&
        /data-k="thresholdYuan" bindinput="onLevel"[^>]*aria-label="净消费门槛（元）"/.test(sw),
    );
    const S = {
      notice: '',
      shippingFee: 0,
      freeShippingOver: 0,
      fullReduceTiers: [{ over: 5000, off: 1000 }],
      deliveryTiers: [{ maxM: 3000, fee: 500 }],
      deliveryMaxM: 5000,
      deliveryFreeOver: 0,
      openingHours: [],
      memberLevels: [],
      topupTiers: [],
      heroProductIds: [],
    };
    const hs = harness();
    hs.app.globalData.isOwner = true;
    hs.api((a) => (a === 'settings' ? clone(S) : a === 'products' ? { products: [] } : S));
    const s = hs.page('admin/settings/settings');
    s.trackEdits = () => {};
    s.clearDirty = () => {};
    await s.onLoad();
    s.setData({ 'reduces[0].off': '60' });
    await s.save();
    assert.ok(!hs.calls.some((c) => c.action === 'saveSettings'));
    assert.ok(
      hs.events.some((x) => x[0] === 'toast' && /满减第 1 档/.test(x[1].title)),
      '减免不小于门槛时点明哪一档',
    );
    s.setData({ 'reduces[0].off': '10', 'tiers[0].maxKm': '0.05' });
    await s.save();
    assert.ok(!hs.calls.some((c) => c.action === 'saveSettings'));
    assert.ok(
      hs.events.some((x) => x[0] === 'toast' && /跑腿第 1 档/.test(x[1].title)),
      '配送档不足 100 米点明哪一档',
    );
    s.setData({ 'tiers[0].maxKm': '3', reduces: s.data.reduces.concat({ over: '', off: '' }) });
    await s.save();
    assert.ok(
      hs.calls.some((c) => c.action === 'saveSettings'),
      '空白新档照常忽略，能保存',
    );
    const hg = harness(),
      g = hg.page('admin/group-edit/group-edit');
    let on = 0,
      off = 0;
    hg.wx.enableAlertBeforeUnload = () => on++;
    hg.wx.disableAlertBeforeUnload = () => off++;
    g.setData({ g: { title: '' } });
    g.onInput(ev({ k: 'title' }, { value: '周末团' }));
    g.onInput(ev({ k: 'title' }, { value: '周末团2' }));
    assert.equal(on, 1, '改动后开启离开提醒（只开一次）');
    hg.api(async () => ({ _id: 'G1' }));
    g.setData({
      g: {
        title: '团',
        description: '',
        cover: '',
        shipNote: '',
        freeShipping: false,
        allowedFulfillments: ['express'],
        defaultCarrier: '',
      },
      items: [{ productId: 'p', skuId: 's', name: '可颂', price: '10', stock: '' }],
      startDate: '2026-11-26',
      startTime: '08:00',
      endDate: '2026-11-27',
      endTime: '08:00',
      closed: false,
      blocks: [],
      pickupDate: '',
      pickupStartTime: '',
      pickupEndTime: '',
      shipDate: '',
      shipTime: '',
      loaded: true,
      id: 'G1',
    });
    await g.save();
    assert.ok(off >= 1, '保存成功后关闭离开提醒');
  });
  await test('UI5 P3-8/26/27/28/29 杂项：回首页书签可点区域只上下扩、不压卡片；提示音移到后台分包；手写字体补 Android 衬线回退；核销二维码裂图时重新生成；拨号失败（非取消）复制号码兜底', async () => {
    const hb = fs.readFileSync(path.join(ROOT, 'components/home-btn/home-btn.wxss'), 'utf8');
    const after = (hb.match(/\.home::after\s*\{([^}]*)\}/) || [])[1] || '';
    assert.ok(
      /left:\s*0/.test(after) &&
        !/var\(--hit/.test(after) &&
        /right: calc\(54rpx - var\(--gutter, 32rpx\) - var\(--sp-4, 32rpx\)\)/.test(after),
      '可点区域向右只到卡片内容起点',
    );
    assert.ok(
      !fs.existsSync(path.join(ROOT, 'sounds/new-order.wav')) &&
        fs.existsSync(path.join(ROOT, 'admin/sounds/new-order.wav')),
      '提示音在后台分包',
    );
    // 行为：新单提醒播放后台分包里的提示音
    const oa = harness(),
      audios = [];
    oa.wx.vibrateLong = () => {};
    oa.wx.createInnerAudioContext = () => {
      const a = {
        played: 0,
        stop() {},
        play() {
          a.played++;
        },
      };
      audios.push(a);
      return a;
    };
    oa.load(path.join(ROOT, 'utils/order-alert.js')).ring();
    assert.equal(audios.length, 1);
    assert.equal(audios[0].src, '/admin/sounds/new-order.wav', '提示音路径在后台分包');
    assert.ok(fs.existsSync(path.join(ROOT, audios[0].src.slice(1))));
    assert.equal(audios[0].played, 1);
    let handFonts = 0;
    for (const file of files(ROOT).filter((f) => f.endsWith('.wxss'))) {
      // fix/eng4：Prettier 把 CSS 引号统一成单引号，先规范化再匹配，避免一条都匹配不到而空过
      for (const m of normCss(fs.readFileSync(file, 'utf8')).matchAll(/font-family:\s*"ShiyiHand"[^;}]*/g)) {
        handFonts++;
        assert.ok(
          /"Noto Serif CJK SC"/.test(m[0]) && /"Source Han Serif SC"/.test(m[0]),
          path.relative(ROOT, file) + ': 手写字体回退缺 Android 衬线字体',
        );
      }
    }
    assert.ok(handFonts >= 8, '找到的手写字体声明 ' + handFonts + ' 处（防止空过）');
    // 核销二维码裂图
    const h = harness(),
      p = h.page('pages/order/order');
    p.id = 'o1';
    let qrCalls = 0;
    h.api(async (a) => {
      if (a === 'verificationQrcode') {
        qrCalls++;
        return { image: 'data:image/png;base64,TkVX' };
      }
      return {};
    });
    p.setData({ o: { verificationCode: 'V1' }, qr: 'data:image/png;base64,T0xE' });
    await p.onQrError();
    assert.equal(qrCalls, 1);
    assert.equal(p.data.qr, 'data:image/png;base64,TkVX');
    assert.equal(h.storage.get('verify-qr:o1:V1'), undefined, '评审4 P3-4：核销码图片不写本地缓存');
    await p.onQrError();
    assert.equal(qrCalls, 1, '同一次进入只重试一次，避免反复请求');
    assert.equal(p.data.qr, '');
    assert.ok(
      /class="verification-qr"[^>]*binderror="onQrError"|binderror="onQrError"[^>]*class="verification-qr"/.test(
        fs.readFileSync(path.join(ROOT, 'pages/order/order.wxml'), 'utf8'),
      ),
    );
    // 拨号
    const hc = harness(),
      c = hc.page('components/contact-sheet/contact-sheet');
    const copied = [];
    hc.wx.setClipboardData = (r) => {
      copied.push(r.data);
      r.success && r.success();
    };
    c.data.settings = { phone: '0571-123' };
    hc.wx.makePhoneCall = (r) => r.fail({ errMsg: 'makePhoneCall:fail cancel' });
    c.call();
    eq(copied, [], '取消拨号不打扰');
    hc.wx.makePhoneCall = (r) => r.fail({ errMsg: 'makePhoneCall:fail' });
    c.call();
    eq(copied, ['0571-123']);
  });
  await test('UI5 P3-24 后台风格：提示不用 ⚠/☎ 等 emoji（改“注意”小印章、“拨打”文字），首页轮播排序用 .op 文字操作而非原生灰按钮', () => {
    for (const file of files(ROOT).filter((f) => f.endsWith('.wxml')))
      assert.ok(!/[⚠☎]/.test(fs.readFileSync(file, 'utf8')), path.relative(ROOT, file) + ': 不用 ⚠/☎ emoji');
    const idx = fs.readFileSync(path.join(ROOT, 'admin/index/index.wxml'), 'utf8');
    assert.ok((idx.match(/<text class="warn-mark">注意<\/text>/g) || []).length >= 6);
    assert.ok(
      /\.warn-mark \{[^}]*border: 2rpx solid currentColor/.test(
        fs.readFileSync(path.join(ROOT, 'admin/admin.wxss'), 'utf8'),
      ),
    );
    const st = fs.readFileSync(path.join(ROOT, 'admin/settings/settings.wxml'), 'utf8');
    assert.ok(
      !/<button class="hero-action/.test(st) &&
        (st.match(/class="op[^"]*" [^>]*bindtap="(?:moveHeroProduct|removeHeroProduct)"/g) || []).length === 3,
    );
  });
  await test('UI5 P3-7 营业数据：近 30 天柱子太细时，读数旁有“前一天/后一天”大热区按钮逐日切换，到头置灰', () => {
    const h = harness(),
      p = h.page('admin/stats/stats');
    p.setData({ bars: [{ date: 'a' }, { date: 'b' }, { date: 'c' }], sel: 2 });
    p.step(ev({ d: -1 }));
    assert.equal(p.data.sel, 1);
    p.step(ev({ d: -1 }));
    p.step(ev({ d: -1 }));
    assert.equal(p.data.sel, 0, '到第一天停住');
    p.step(ev({ d: 1 }));
    assert.equal(p.data.sel, 1);
    const w = fs.readFileSync(path.join(ROOT, 'admin/stats/stats.wxml'), 'utf8');
    assert.ok(
      /class="op step\{\{sel <= 0 \? ' is-busy' : ''\}\}"[^>]*data-d="-1" bindtap="step"[^>]*>‹ 前一天/.test(w),
    );
    assert.ok(
      /class="op step\{\{sel >= bars\.length - 1 \? ' is-busy' : ''\}\}"(?:[^>"]|"[^"]*")*data-d="1" bindtap="step"[^>]*>后一天 ›/.test(
        w,
      ),
    );
    assert.ok(
      /\.step \{[^}]*min-height: var\(--hit\)/.test(fs.readFileSync(path.join(ROOT, 'admin/stats/stats.wxss'), 'utf8')),
      '按钮热区 88rpx 高',
    );
  });
  await test('UI5 自查 后台弹输入框的操作防连点：快速双击改库存/一键补货/改分类/新建分类只弹一个框，弹窗失败也能再点', async () => {
    const h = harness(),
      p = h.page('admin/products/products');
    let pending = [];
    h.wx.showModal = (r) => pending.push(r);
    h.wx.showActionSheet = (r) => r.success({ tapIndex: 0 });
    p.setData({ groups: [{ items: [{ _id: 'P1', name: '可颂', skus: [{ id: 's', stock: 3 }] }] }], categories: [] });
    p.dailyCount = 2;
    p.load = () => {};
    const a = p.quickStock(ev({ id: 'P1' }));
    p.quickStock(ev({ id: 'P1' }));
    assert.equal(pending.length, 1, '改库存只弹一个框');
    pending[0].success({ confirm: false });
    await a;
    pending = [];
    const b = p.restock();
    p.restock();
    assert.equal(pending.length, 1, '一键补货只弹一个确认');
    pending[0].success({ confirm: false });
    await b;
    pending = [];
    const c = p.editCat({});
    p.editCat({});
    assert.equal(pending.length, 1, '改分类只弹一个框');
    pending[0].fail();
    await c;
    pending = [];
    p.quickStock(ev({ id: 'P1' }));
    assert.equal(pending.length, 1, '弹窗失败后不会卡住');
    const he = harness(),
      e = he.page('admin/product-edit/product-edit');
    let n = [];
    he.wx.showModal = (r) => n.push(r);
    e.newCategory();
    e.newCategory();
    assert.equal(n.length, 1, '新建分类只弹一个框');
  });
  /* UI6_TESTS_START 评审4-UI 门禁 */
  const gates = require('./frontend-gates.cjs');
  await test('UI6 P3-7 所有输入框都有读屏名称（aria-label 或 placeholder）', () => {
    assert.deepEqual(gates.unlabeledInputs(), [], '这些输入框没有读屏名称');
  });
  await test('UI6 P3-8 后台资金页“查看订单”用 .op 链接色和 88rpx 热区，不再是小号灰字', () => {
    const w = fs.readFileSync(path.join(ROOT, 'admin/finance/finance.wxml'), 'utf8');
    assert.equal(
      (
        w.match(/<text wx:if="\{\{item\.orderId\}\}" class="op" [^>]*bindtap="openOrder"[^>]*>查看订单 ›<\/text>/g) ||
        []
      ).length,
      2,
    );
    assert.ok(!/ · 查看订单/.test(w));
    const css = normCss(fs.readFileSync(path.join(ROOT, 'admin/admin.wxss'), 'utf8'));
    assert.ok(
      /\.op \{[^}]*min-height: 72rpx/.test(css) && /\.op::after \{[^}]*top: -8rpx; bottom: -8rpx/.test(css),
      '.op 热区 72+16=88rpx 高',
    );
  });
  await test('UI6 P3-14 重试/接龙/倒计时/“没拿到：”文案统一', () => {
    assert.deepEqual(gates.copyIssues(), [], '这些文案不统一');
  });
  await test('UI6 P3-9 手写字体子集覆盖代码里的全部固定文案（缺字就运行 node tools/build-assets.mjs --fonts-only）', () => {
    assert.deepEqual(gates.missingHandGlyphs(), [], '手写字体子集过期，缺这些字');
  });
  await test('UI6 P3-11 包体预算：主包 ≤1.2MB、分包 ≤0.5MB、包内单图 ≤100KB；故事原图与后台专用图不在主包', () => {
    assert.deepEqual(gates.packageIssues(), [], '包体超预算');
    const s = gates.packageSizes();
    assert.ok(
      !s.images.some(
        ([rel]) => rel === 'images/story.jpg' || rel === 'images/stats.png' || rel === 'images/upload.png',
      ),
    );
    assert.ok(
      fs.existsSync(path.join(ROOT, 'images/story-1080.jpg')) &&
        fs.existsSync(path.join(ROOT, 'admin/images/stats.png')) &&
        fs.existsSync(path.join(ROOT, 'admin/images/upload.png')),
    );
  });
  await test('评审5-UI P3-10 包内 PNG 图标像素不超过最大显示尺寸的 3 倍屏（ICON_MAX_PX）', () => {
    assert.deepEqual(gates.oversizedIcons(), [], '图标过大，按显示尺寸 ×3 导出');
  });
  /* UI6_TESTS_END */
  /* UI5_TESTS_END */
  for (const file of files(ROOT).filter((f) => f.endsWith('.js'))) {
    const check = cp.spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  }
  finished = true;
  console.log(`Frontend smoke: ${passed} cases passed; JavaScript syntax and all JSON passed.`);
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
