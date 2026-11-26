// 评审5-UI P3-1 / P3-2 / P3-3 / P3-6 / P3-8 / P3-15 回归：点单详情上限、首页两扇门营业判定、休息/暂停短语同源、
// 拨号兜底、手写体文本不混入缺字符号、首页日期跨零点刷新。页面在 vm 里跑（mp-harness），显示结果用 wxml-render 展开后断言。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, ev } = require('./mp-harness');
const { render, find, findAll, text, hasClass } = require('./wxml-render');
const gates = require('../frontend-gates.cjs');

const CN = (y, m, d, h, mi = 0) => Date.UTC(y, m - 1, d, h - 8, mi); // 北京时间
const WEEK_HOURS = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, slots: [{ start: '08:00', end: '20:00' }] }));
const OPEN = { dineinOpen: true, pickupOpen: true, deliveryOpen: true };

// ---------- P3-1 ----------
function menuWithTray(stock, inTray) {
  const h = harness();
  const p = h.page('pages/menu/menu');
  const prod = { _id: 'p1', name: '吐司', images: [], skus: [{ id: 's', name: '默认', price: 1500, stock }] };
  p.products = [prod];
  p.setData({ mode: 'dinein' });
  for (let i = 0; i < inTray; i++) p.quickChange({ currentTarget: { dataset: { id: 'p1' } }, detail: { delta: 1 } });
  p.openDetail(ev({ id: 'p1' }));
  return { h, p };
}
const footer = (p) => find(render('pages/menu/menu.wxml', p.data), (n) => hasClass(n, 'd-foot'));

test('P3-1 库存 5、托盘已有 3：详情步进器上限 2，调到 5 也只放进 2 份，提示托盘已有', () => {
  const { h, p } = menuWithTray(5, 3);
  const stepper = find(footer(p), (n) => n.tag === 'stepper');
  assert.equal(stepper.attrs.max, 2);
  const left = find(render('pages/menu/menu.wxml', p.data), (n) => /^还剩 5 份/.test(text(n)) && hasClass(n, 'small'));
  assert.equal(text(left), '还剩 5 份，托盘里已有 3 份');
  p.detailQtyChange({ detail: { value: 5 } });
  assert.equal(p.data.detailQty, 2);
  p.addDetail();
  assert.equal(p.data.sum.count, 5);
  assert.deepEqual(h.toasts(), []);
  // 再打开：托盘里已是全部库存，footer 不给步进器
  p.openDetail(ev({ id: 'p1' }));
  const f = footer(p);
  assert.equal(
    find(f, (n) => n.tag === 'stepper'),
    null,
  );
  assert.equal(text(f), '托盘里已是全部库存');
  assert.equal(find(f, (n) => hasClass(n, 'disabled')).attrs['aria-disabled'], 'true');
});

test('P3-1 托盘上限提示说“还能再加几份”；已满说“托盘里已是全部库存”；不限库存仍可选 99', () => {
  const { h, p } = menuWithTray(5, 3);
  p.setData({ detailQty: 3 }); // 绕过步进器夹值，验证 cart 兜底提示
  p.addDetail();
  assert.deepEqual(h.toasts(), ['最多还能再加 2 份']);
  for (let i = 0; i < 3; i++) p.quickChange({ currentTarget: { dataset: { id: 'p1' } }, detail: { delta: 1 } });
  assert.deepEqual(h.toasts(), ['最多还能再加 2 份', '托盘里已是全部库存']);
  assert.equal(p.data.sum.count, 5);
  const { p: q } = menuWithTray(null, 2);
  assert.equal(find(footer(q), (n) => n.tag === 'stepper').attrs.max, 99);
});

// ---------- P3-2 / P3-3 / P3-15 ----------
async function home(settings, now) {
  const h = harness({ now });
  h.app.globalData.settings = settings;
  h.api(async () => ({ groups: [], featured: [], heroProducts: [] }));
  const p = h.page('pages/index/index');
  p.onLoad();
  await p.onShow();
  return { h, p };
}
const doors = (p) =>
  findAll(render('pages/index/index.wxml', p.data), (n) => hasClass(n, 'door')).map((d) => ({
    label: d.attrs['aria-label'],
    stamp: text(find(d, (n) => hasClass(n, 'stamp'))),
  }));

test('P3-2 临时暂停：首页两扇门都盖“暂停接单”，读屏念出原因；与点单页同判定', async () => {
  const { p } = await home({ ...OPEN, temporarilyClosed: true, pauseReason: '今天包场' }, CN(2026, 11, 26, 10));
  const [d, t] = doors(p);
  assert.equal(d.stamp, '暂停接单');
  assert.equal(t.stamp, '暂停接单');
  assert.match(d.label, /进店坐坐，堂食点单，今天包场/);
  assert.match(t.label, /外卖跑腿，自取或配送，今天包场/);
  p.onHide();
});

test('P3-2 营业时段外盖“休息中”并说明开门时间；到点（tick）自动去掉印章', async () => {
  const { h, p } = await home({ ...OPEN, scheduleEnabled: true, openingHours: WEEK_HOURS }, CN(2026, 11, 27, 0));
  let [d, t] = doors(p);
  assert.equal(d.stamp, '休息中');
  assert.equal(t.stamp, '休息中');
  assert.match(d.label, /休息中 · 今天 08:00 开始接单/);
  h.setNow(CN(2026, 11, 27, 8, 0));
  p.tick();
  [d, t] = doors(p);
  assert.equal(d.stamp, '');
  assert.equal(t.stamp, '');
  assert.equal(d.label, '进店坐坐，堂食点单');
  // 只关掉堂食：堂食门“暂停接单”，外卖门照常
  const { p: q } = await home({ ...OPEN, dineinOpen: false }, CN(2026, 11, 27, 10));
  [d, t] = doors(q);
  assert.equal(d.stamp, '暂停接单');
  assert.equal(t.stamp, '');
  p.onHide();
  q.onHide();
});

test('P3-3 点单页关门条印章与托盘按钮用同一短语：时段外“休息中”，暂停/关掉外卖“暂停接单”', async () => {
  const cases = [
    [{ ...OPEN, scheduleEnabled: true, openingHours: WEEK_HOURS }, 'takeout', '休息中'],
    [{ ...OPEN, scheduleEnabled: true, openingHours: WEEK_HOURS }, 'dinein', '休息中'],
    [{ ...OPEN, temporarilyClosed: true }, 'dinein', '暂停接单'],
    [{ ...OPEN, pickupOpen: false, deliveryOpen: false }, 'takeout', '暂停接单'],
  ];
  for (const [settings, mode, short] of cases) {
    const h = harness({ now: CN(2026, 11, 27, 22) });
    h.app.globalData.settings = settings;
    h.app.globalData.menuMode = mode;
    h.api(async () => ({ categories: [], products: [] }));
    const p = h.page('pages/menu/menu');
    await p.onShow();
    const root = render('pages/menu/menu.wxml', p.data);
    const bar = find(root, (n) => hasClass(n, 'closed-bar'));
    assert.equal(text(find(bar, (n) => hasClass(n, 'stamp'))), short, mode + JSON.stringify(settings));
    assert.equal(text(find(root, (n) => hasClass(n, 'tray-btn'))), short);
  }
});

test('P3-15 首页日期：onShow 重算，跨零点回到首页显示新日期；没变化不提交', async () => {
  const { h, p } = await home(OPEN, CN(2026, 11, 26, 23, 59));
  const dateOf = () => text(find(render('pages/index/index.wxml', p.data), (n) => hasClass(n, 'date')));
  assert.equal(dateOf(), '11 月 26 日 · 星期四');
  p.onHide();
  h.setNow(CN(2026, 11, 27, 7, 30));
  p.patches.length = 0;
  await p.onShow();
  assert.equal(dateOf(), '11 月 27 日 · 星期五');
  p.onHide();
  p.patches.length = 0;
  await p.onShow();
  assert.ok(!p.patches.some((k) => k.includes('dateText')), '日期没变不提交');
  p.onHide();
});

// ---------- P3-8 ----------
/** 手写体（.hand / .stamp / .num，不含 .dyn）里实际显示的字，跳过 .sym 包起来的符号 */
function handText(node, inHand = false, acc = []) {
  if (node.text !== undefined) {
    if (inHand) acc.push(node.text);
    return acc;
  }
  if (hasClass(node, 'sym') || hasClass(node, 'dyn')) return acc;
  const hand = inHand || ['hand', 'stamp', 'num'].some((c) => hasClass(node, c));
  for (const c of node.children || []) handText(c, hand, acc);
  return acc;
}

test('P3-8 首页日期、去接龙、我的页箭头：手写体显示的每个字都在子集里，· → 改用系统字体', async () => {
  const cps = gates.handCodepoints();
  const uncovered = (root) => [...handText(root).join('')].filter((c) => c.trim() && !cps.has(c.codePointAt(0)));
  const { p } = await home(OPEN, CN(2026, 11, 26, 10));
  p.setData({
    groups: [
      {
        _id: 'g1',
        title: '周末吐司团',
        items: [{ image: '' }],
        state: 'active',
        cd: '01:00:00',
        joined: 3,
        fromPrice: 1000,
      },
    ],
    homeLoaded: true,
  });
  const idx = render('pages/index/index.wxml', p.data);
  assert.deepEqual(uncovered(idx), []);
  // 符号仍然显示，只是不走手写体
  assert.equal(text(find(idx, (n) => hasClass(n, 'date'))), '11 月 26 日 · 星期四');
  assert.match(text(find(idx, (n) => hasClass(n, 'go'))), /去接龙 →/);
  p.onHide();
  const mine = render('pages/mine/mine.wxml', { isAdmin: true, user: {}, member: {}, settings: {} });
  assert.deepEqual(uncovered(mine), []);
  assert.ok(findAll(mine, (n) => hasClass(n, 'sym') && text(n) === '→').length);
});

// ---------- P3-6 ----------
function dialHarness(errMsg) {
  const h = harness();
  const clip = [];
  h.wx.makePhoneCall = (r) => r.fail && r.fail({ errMsg });
  h.wx.setClipboardData = (r) => {
    clip.push(r.data);
    r.success && r.success();
  };
  return { h, clip };
}

test('P3-6 首页“拨打”、联系店家、后台拨顾客/取货人：拨号失败都复制号码并提示，用户取消不打扰', async () => {
  for (const errMsg of ['makePhoneCall:fail not supported', 'makePhoneCall:fail cancel']) {
    const { h, clip } = dialHarness(errMsg);
    const idx = h.page('pages/index/index');
    idx.data.settings = { phone: '13800000000' };
    idx.dial();
    const sheet = h.page('components/contact-sheet/contact-sheet');
    sheet.data.settings = { contactPhone: '13900000000' };
    sheet.call();
    const adm = h.page('admin/order/order');
    adm.data.o = { address: { phone: '13700000000' }, pickupPhone: '13600000000' };
    adm.callBuyer();
    adm.callPickup();
    if (/cancel/.test(errMsg)) {
      assert.deepEqual(clip, []);
      assert.deepEqual(h.toasts(), []);
    } else {
      assert.deepEqual(clip, ['13800000000', '13900000000', '13700000000', '13600000000']);
      assert.deepEqual(h.toasts(), Array(4).fill('没能拨号，号码已复制'));
    }
  }
});
