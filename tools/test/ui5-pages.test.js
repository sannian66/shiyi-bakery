// 评审5-UI P3-4 / P3-5 / P3-7 / P3-9 / P3-10 / P3-12 / P3-13 / P3-14 回归：页面在给定数据下实际显示什么（wxml-render 展开），
// 后台首页部署级告警只给店主（云函数与页面两侧），图标像素门禁。不对源码做正则。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { harness, ev } = require('./mp-harness');
const { render, find, findAll, text, hasClass } = require('./wxml-render');
const gates = require('../frontend-gates.cjs');
const { mock } = require('./helpers');
const api = require('../../cloudfunctions/api');
const { C } = require('../../cloudfunctions/api/lib/common');
const auth = require('../../cloudfunctions/api/lib/auth');

const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{270E}]/u;

// ---------- P3-4 / P3-5 ----------
function checkoutRoot(extra) {
  const h = harness();
  const p = h.page('pages/checkout/checkout');
  p.setData({
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    settings: {},
    lines: [{ productId: 'a', skuId: 's', name: '吐司', price: 1000, qty: 1 }],
    ...extra,
  });
  return { p, root: render('pages/checkout/checkout.wxml', p.data) };
}

test('P3-4 普通点单结算只显示当前方式（静态标签，无 tablist）；团购才显示可切换的签', () => {
  let { root } = checkoutRoot({ mode: 'takeout' });
  const row = find(root, (n) => hasClass(n, 'mode-row'));
  assert.equal(row.attrs['aria-role'], undefined);
  assert.deepEqual(findAll(row, (n) => hasClass(n, 'mode-chip')).map(text), ['外卖']);
  assert.equal(findAll(row, (n) => n.attrs.bindtap === 'switchMode').length, 0, '没有假可点的切换签');
  ({ root } = checkoutRoot({
    source: 'group',
    group: { title: '团', allowedFulfillments: ['dinein', 'express'] },
    canDinein: true,
    canTakeout: true,
  }));
  const tabs = find(root, (n) => hasClass(n, 'mode-row'));
  assert.equal(tabs.attrs['aria-role'], 'tablist');
  assert.deepEqual(findAll(tabs, (n) => n.attrs.bindtap === 'switchMode').map(text), ['堂食', '外卖']);
});

test('P3-5 结算自取卡与“我的”店铺卡：没填营业时间不写“营业”，没设定位不写“导航”、也不当按钮', () => {
  const where = (settings) => find(checkoutRoot({ settings }).root, (n) => hasClass(n, 'where'));
  let w = where({ address: '某路1号' });
  assert.ok(!/营业|导航/.test(text(w)), text(w));
  assert.equal(w.attrs['aria-role'], 'text');
  assert.equal(w.attrs['hover-class'], 'none');
  w = where({ address: '某路1号', hours: '8:00-20:00' });
  assert.match(text(w), /营业 8:00-20:00$/);
  w = where({ address: '某路1号', hours: '8:00-20:00', latitude: 30, longitude: 120 });
  assert.match(text(w), /营业 8:00-20:00 · 点击导航/);
  assert.equal(w.attrs['aria-role'], 'button');
  w = where({ address: '某路1号', latitude: 30, longitude: 120 });
  assert.match(text(w), /某路1号 点击导航$/);

  const shop = (settings) => find(render('pages/mine/mine.wxml', { settings }), (n) => hasClass(n, 'shop'));
  let s = shop({ address: '某路1号' });
  assert.equal(text(s), '某路1号');
  assert.equal(find(s, (n) => hasClass(n, 'row')).attrs['aria-role'], 'text');
  s = shop({ address: '某路1号', hours: '8-20', latitude: 30 });
  assert.equal(text(s), '某路1号 营业 8-20 导航 ›');
  assert.equal(find(s, (n) => hasClass(n, 'row')).attrs['aria-role'], 'button');
});

// ---------- P3-7 ----------
test('P3-7 后台首页挂测试模式横幅、资金提醒用“提醒”字样不再用 emoji；商品列表改库存不用 ✎', () => {
  const root = render('admin/index/index.wxml', {
    isOwner: true,
    alertSubscribable: true,
    fundsAlert: {},
    d: { mockPay: true },
  });
  assert.equal(root.children.find((n) => n.tag).tag, 'mock-banner', '页面顶部第一个元素是测试模式横幅');
  assert.ok(!EMOJI.test(text(root)), text(root));
  const sub = find(root, (n) => n.attrs.bindtap === 'subscribeFundsAlert');
  assert.match(text(sub), /^提醒资金异常微信提醒/);
  const list = render('admin/products/products.wxml', {
    list: [{ _id: 'p1', name: '吐司', images: [], skus: [{}], priceText: 1500, stockText: '库存 5' }],
    products: [{ _id: 'p1', name: '吐司', images: [], skus: [{}], priceText: 1500, stockText: '库存 5' }],
    groups: [],
    sections: [],
  });
  assert.ok(!/✎/.test(text(list)));
});

// ---------- P3-9 ----------
test('P3-9 团购列表引导不只讲邮寄：写明到店领取或寄出', () => {
  const intro = find(render('pages/groups/groups.wxml', { list: [] }), (n) => hasClass(n, 'intro'));
  assert.match(text(intro), /到店领取或寄出/);
  assert.ok(!/统一寄|烤好就发/.test(text(intro)));
});

// ---------- P3-10 ----------
test('P3-10 图标像素门禁：超过显示尺寸 3 倍屏的 PNG 被拦下，当前包内图标全部通过；字体云存储待办写进上线指南', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui5-icon-'));
  fs.mkdirSync(path.join(dir, 'images'));
  fs.writeFileSync(path.join(dir, 'app.json'), '{"pages":[]}');
  const png = (w) => {
    const b = Buffer.alloc(33);
    b.writeUInt32BE(0x89504e47, 0);
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(w, 20);
    return b;
  };
  fs.writeFileSync(path.join(dir, 'images/dinein.png'), png(320));
  fs.writeFileSync(path.join(dir, 'images/order.png'), png(180));
  fs.writeFileSync(path.join(dir, 'images/bread.png'), png(320));
  assert.deepEqual(gates.oversizedIcons(dir), ['images/dinein.png 320px > 200px']);
  assert.deepEqual(gates.oversizedIcons(), []);
  const guide = fs.readFileSync(path.resolve(__dirname, '../../docs/上线指南.md'), 'utf8');
  const sec = guide.slice(guide.indexOf('### 上线前待办：手写字体放云存储'));
  assert.ok(
    sec.includes('outputs/hand-font.woff2') && sec.includes('HAND_FONT_URL') && sec.includes('downloadFile 合法域名'),
  );
});

// ---------- P3-12 ----------
test('P3-12 快递单号整行可点复制，“复制”是块级链接（≥72rpx 热区，不是 0 高度的 inline）', async () => {
  const h = harness();
  const clip = [];
  h.wx.setClipboardData = (r) => clip.push(r.data);
  const o = {
    _id: 'o1',
    orderNo: 'N1',
    status: 'shipped',
    source: 'menu',
    fulfillment: 'express',
    items: [],
    total: 0,
    expressCompany: '顺丰',
    expressNo: 'SF123',
    createdAt: 1,
  };
  h.api(async (action) => (action === 'order' ? o : {}));
  const p = h.page('pages/order/order');
  p.onLoad({ id: 'o1' });
  await p.load();
  const row = find(render('pages/order/order.wxml', p.data), (n) => n.attrs['data-v'] === 'SF123');
  assert.equal(row.attrs.bindtap, 'copy');
  assert.equal(row.attrs['aria-role'], 'button');
  assert.match(row.attrs['aria-label'], /快递单号 顺丰 SF123，点按复制/);
  const link = find(row, (n) => hasClass(n, 'link'));
  assert.equal(text(link), '复制');
  assert.ok(!hasClass(link, 'inline'));
  p[row.attrs.bindtap](ev(row.attrs['data-v'] ? { v: row.attrs['data-v'] } : {}));
  assert.deepEqual(clip, ['SF123']);
  p.onHide();
});

// ---------- P3-13 ----------
test('P3-13 云函数：部署级告警字段只返回给店主，店员拿到中性值', async () => {
  mock.__reset();
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  await C('users')
    .doc('staff')
    .set({ data: { role: 'admin', createdAt: 2 } });
  const dash = async (openid) => {
    mock.__state.openid = openid;
    return (await api.main({ action: 'dashboard' }, {})).data;
  };
  const errLog = console.error;
  console.error = () => {};
  try {
    const boss = await dash('boss');
    assert.equal(boss.internalKeyMissing, await auth.internalKeyMissing(), '店主拿到真实状态');
    assert.equal(boss.timerOk, false, '没有心跳，店主看到 false');
    const staff = await dash('staff');
    assert.equal(staff.internalKeyMissing, false);
    assert.equal(staff.internalKeyWeak, false);
    assert.deepEqual(staff.internalAuthAlerts, []);
    assert.equal(staff.timerOk, null);
    assert.deepEqual(staff.maintenanceAlerts, []);
    assert.equal(typeof staff.pendingDinein, 'number', '业务待办照常返回');
  } finally {
    console.error = errLog;
  }
});

test('P3-13 后台首页：店主看到大白话正文和“联系开发者”，技术细节默认收起、点开逐条；店员不显示', async () => {
  const d = {
    internalKeyMissing: true,
    timerOk: false,
    maintenanceAlerts: [{ task: 'finance', text: '退款核对连续失败 3 轮：boom' }],
  };
  for (const owner of [true, false]) {
    const h = harness();
    h.app.login = async () => ({ isOwner: owner });
    h.api(async (action) => (action === 'dashboard' ? d : action === 'fundsAlerts' ? { count: 0 } : {}));
    const p = h.page('admin/index/index');
    await p.load();
    const root = render('admin/index/index.wxml', p.data);
    const warn = findAll(root, (n) => hasClass(n, 'warn') && /联系开发者/.test(text(n)));
    if (!owner) {
      assert.equal(warn.length, 0);
      assert.ok(!/INTERNAL_KEY|errors 集合|触发器/.test(text(root)));
      continue;
    }
    assert.equal(warn.length, 1);
    const body = text(warn[0]);
    assert.ok(!/INTERNAL_KEY|scope=|errors 集合/.test(body), '收起时正文不含技术术语：' + body);
    assert.match(body, /截图本条/);
    const toggle = find(warn[0], (n) => n.attrs.bindtap === 'toggleDeployDetail');
    assert.equal(toggle.attrs['aria-expanded'], false);
    p.toggleDeployDetail();
    const open = text(
      findAll(render('admin/index/index.wxml', p.data), (n) => hasClass(n, 'warn') && /联系开发者/.test(text(n)))[0],
    );
    assert.match(open, /INTERNAL_KEY 没有配置/);
    assert.match(open, /退款核对连续失败 3 轮：boom/);
    assert.match(open, /counters\/timer/);
  }
});

// ---------- P3-14 ----------
test('P3-14 发货管理“确认已取消并解锁原单”“登记退回”处理中显示忙碌态，忙碌时不重复提交', async () => {
  const h = harness();
  const p = h.page('admin/fulfillment/fulfillment');
  p.setData({
    isOwner: true,
    manualCancelId: 's1',
    manualReason: '已取消',
    manualFee: '',
    returnId: 's2',
    returnReason: '已退回',
    groups: [],
  });
  const btn = (label) => find(render('admin/fulfillment/fulfillment.wxml', p.data), (n) => n.attrs.bindtap === label);
  for (const [tap, idle] of [
    ['saveManualCancel', '确认已取消并解锁原单'],
    ['saveReturn', '登记退回，订单回到待发货'],
  ]) {
    let b = btn(tap);
    assert.equal(text(b), idle);
    assert.equal(b.attrs['aria-disabled'], false);
    p.setData({ busy: true });
    b = btn(tap);
    assert.equal(text(b), '处理中…');
    assert.equal(b.attrs['aria-disabled'], true);
    assert.ok(hasClass(b, 'disabled'));
    await p[tap]();
    assert.equal(h.calls.length, 0, '忙碌时不提交');
    p.setData({ busy: false });
  }
});
