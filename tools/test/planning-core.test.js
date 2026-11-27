const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const original = Module._resolveFilename;
Module._resolveFilename = function (name, ...rest) {
  return name === 'wx-server-sdk' ? require.resolve('./mock-sdk') : original.call(this, name, ...rest);
};
const common = require('../../cloudfunctions/api/lib/common');
const rules = require('../../cloudfunctions/api/lib/rules');
const catalog = require('../../cloudfunctions/api/lib/catalog');
const admin = require('../../cloudfunctions/api/lib/admin');
const cn = (v) => Date.parse(v + '+08:00');

test('营业接单按北京时间处理跨午夜、临时暂停与团购预售', () => {
  const s = {
    ...common.DEFAULT_SETTINGS,
    scheduleEnabled: true,
    openingHours: [{ day: 1, slots: [{ start: '22:00', end: '02:00' }] }],
  };
  const normal = { source: 'menu', mode: 'dinein', fulfillment: 'dinein' };
  assert.equal(rules.orderingStatus(s, normal, cn('2026-11-16T23:00:00')).open, true);
  assert.equal(rules.orderingStatus(s, normal, cn('2026-11-17T01:59:00')).open, true);
  assert.equal(rules.orderingStatus(s, normal, cn('2026-11-17T02:00:00')).open, false);
  s.temporarilyClosed = true;
  s.pauseReason = '今天设备维护';
  assert.match(rules.orderingStatus(s, normal, cn('2026-11-16T23:00:00')).reason, /设备维护/);
  assert.equal(rules.orderingStatus(s, { source: 'group' }, cn('2026-11-16T23:00:00')).open, true);
  s.pauseUntil = cn('2026-11-16T22:30:00');
  assert.equal(rules.orderingStatus(s, normal, cn('2026-11-16T23:00:00')).open, true);
});

test('营业、会员与图文配置拒绝无效数据和任意图片协议', () => {
  assert.throws(
    () => common.cleanSettings({ openingHours: [{ day: 1, slots: [{ start: '25:00', end: '02:00' }] }] }),
    /营业/,
  );
  assert.throws(() => common.cleanSettings({ openingHours: [{ day: 1 }, { day: 1 }] }), /重复/);
  assert.throws(() => common.cleanSettings({ memberLevels: [{ name: '熟客', threshold: -1 }] }), /门槛/);
  assert.throws(() => common.cleanSettings({ topupTiers: [10000, 1.5] }), /档位/);
  assert.throws(() => common.cleanContentBlocks([{ type: 'image', image: 'javascript:alert(1)' }]), /图片/);
  assert.deepEqual(common.cleanContentBlocks([{ id: 'p', type: 'paragraph', text: '品牌故事', bold: true }]), [
    { id: 'p', type: 'paragraph', text: '品牌故事', bold: true },
  ]);
});

test('外卖菜单联合可自取和跑腿商品，归档SKU和产品不再可售', async () => {
  mock.__reset();
  await common
    .C('products')
    .doc('pickup')
    .set({
      data: {
        name: '自取面包',
        onSale: true,
        dinein: false,
        pickup: true,
        delivery: false,
        skus: [
          { id: 'p', name: '单个', price: 100, stock: 3 },
          { id: 'old', price: 100, stock: 9, archived: true },
        ],
      },
    });
  await common
    .C('products')
    .doc('delivery')
    .set({
      data: {
        name: '跑腿饮品',
        onSale: true,
        pickup: false,
        delivery: true,
        skus: [{ id: 'd', price: 200, stock: 2 }],
      },
    });
  await common
    .C('products')
    .doc('archived')
    .set({ data: { name: '已归档', onSale: true, archived: true, pickup: true, skus: [] } });
  const m = await catalog.menu({ mode: 'takeout' });
  assert.deepEqual(m.products.map((p) => p._id).sort(), ['delivery', 'pickup']);
  assert.deepEqual(
    m.products.find((p) => p._id === 'pickup').skus.map((s) => s.id),
    ['p'],
  );
  await catalog.deleteProduct({ id: 'pickup' });
  assert.equal((await common.getDoc('products', 'pickup')).skus[0].stock, 3, '返库依据保留');
  assert.equal((await catalog.menu({ mode: 'takeout' })).products.length, 1);
});

test('首页主打产品下架回退，正在开团不夹入未开始的团', async () => {
  mock.__reset();
  const t = Date.now();
  await common
    .C('products')
    .doc('first')
    .set({ data: { name: '主打', onSale: true, sort: 1, skus: [] } });
  await common
    .C('products')
    .doc('gone')
    .set({ data: { name: '下架主打', onSale: false, sort: 2, skus: [] } });
  await common
    .C('settings')
    .doc('shop')
    .set({ data: { heroProductId: 'gone' } });
  await common
    .C('groups')
    .doc('active')
    .set({ data: { title: '正在开团', startAt: t - 10000, endAt: t + 100000, closed: false } });
  await common
    .C('groups')
    .doc('later')
    .set({ data: { title: '还没开团', startAt: t + 10000, endAt: t + 100000, closed: false } });
  const h = await catalog.home();
  assert.equal(h.heroProduct._id, 'first');
  assert.deepEqual(
    h.groups.map((g) => g._id),
    ['active'],
  );
});

test('特色商品轮播保存指定顺序，忽略下架品并兼容旧主打配置', async () => {
  mock.__reset();
  for (const id of ['first', 'second', 'gone'])
    await common
      .C('products')
      .doc(id)
      .set({
        data: {
          name: id,
          onSale: id !== 'gone',
          sort: id === 'first' ? 10 : 1,
          skus: [{ id: 'sku', price: 1000, stock: 2 }],
        },
      });
  await admin.saveSettings({ settings: { heroProductIds: ['second', 'first'] } }, 'boss');
  assert.deepEqual(
    (await catalog.home()).heroProducts.map((p) => p._id),
    ['second', 'first'],
  );
  await common
    .C('products')
    .doc('second')
    .update({ data: { onSale: false } });
  assert.deepEqual(
    (await catalog.home()).heroProducts.map((p) => p._id),
    ['first'],
  );
  await assert.rejects(admin.saveSettings({ settings: { heroProductIds: ['gone'] } }, 'boss'), /正在售卖/);
  assert.throws(() => common.cleanSettings({ heroProductIds: 'first' }), /特色商品/);
  await common
    .C('settings')
    .doc('shop')
    .set({ data: { heroProductId: 'first' } });
  assert.equal((await catalog.home()).heroProducts[0]._id, 'first');
});

test('团购图文、分类和交付窗口保存，修改团不会抹掉已售数量', async () => {
  mock.__reset();
  const t = Date.now();
  await common
    .C('categories')
    .doc('c')
    .set({ data: { name: '面包' } });
  await common
    .C('products')
    .doc('p')
    .set({ data: { name: '卷', categoryId: 'c', onSale: true, skus: [{ id: 's', name: '单个', price: 1000 }] } });
  const g = {
    title: '家庭团',
    startAt: t - 10000,
    endAt: t + 10000,
    items: [{ productId: 'p', skuId: 's', price: 800, stock: 10 }],
    allowedFulfillments: ['pickup'],
    pickupStartAt: t + 10000,
    pickupEndAt: t + 20000,
    descriptionBlocks: [{ id: 'd', type: 'heading', text: '给家人的面包' }],
  };
  const created = await catalog.saveGroup({ group: g });
  const raw = await common.getDoc('groups', created._id);
  raw.items[0].sold = 3;
  await common
    .C('groups')
    .doc(created._id)
    .update({ data: { items: raw.items } });
  await catalog.saveGroup({
    group: {
      ...g,
      _id: created._id,
      title: '家庭团更新',
      items: [{ productId: 'p', skuId: 's', price: 800, stock: 1 }],
    },
  });
  const detail = await catalog.groupDetail({ id: created._id });
  assert.equal(detail.items[0].categoryName, '面包');
  assert.equal(detail.items[0].sold, 3);
  assert.equal(detail.items[0].stock, 3);
  assert.equal(detail.descriptionBlocks[0].text, '给家人的面包');
  assert.deepEqual(detail.allowedFulfillments, ['pickup']);
  await assert.rejects(catalog.saveGroup({ group: { ...g, items: [...g.items, ...g.items] } }), /重复/);
});

test('归档保留账务；改单退款后以累计付款减累计退款计算净实收', async () => {
  mock.__reset();
  const t = Date.now();
  await common
    .C('orders')
    .doc('o')
    .set({
      data: {
        orderNo: 'o',
        type: 'dinein',
        fulfillment: 'dinein',
        status: 'completed',
        paidAt: t,
        createdAt: t,
        total: 1800,
        paidAmount: 2400,
        refundAmount: 600,
        items: [{ name: '面包', qty: 1, price: 1800, netAmount: 1800, categoryName: '面包' }],
      },
    });
  await admin.deleteOrder({ id: 'o' });
  const report = await admin.stats({ days: 1 });
  assert.equal(report.income, 1800);
  assert.equal(report.netSales, 1800);
  assert.equal((await common.getDoc('orders', 'o')).archived, true);
  await admin.restoreOrder({ id: 'o' });
  assert.equal((await common.getDoc('orders', 'o')).archived, false);
});

test('普通店员不能修改会员与充值规则', async () => {
  mock.__reset();
  await common
    .C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true } });
  await common
    .C('users')
    .doc('staff')
    .set({ data: { role: 'admin' } });
  await assert.rejects(admin.saveSettings({ settings: { topupTiers: [10000] } }, 'staff'), /店主/);
  await admin.saveSettings({ settings: { topupTiers: [10000], rechargeOpen: true } }, 'boss');
  assert.deepEqual((await common.getSettings()).topupTiers, [10000]);
});

test('团汇总先按真实用户身份合并，再剥除内部字段，不能把不同顾客同地址合包', async () => {
  mock.__reset();
  await common
    .C('groups')
    .doc('g')
    .set({ data: { title: '家庭团' } });
  const base = {
    type: 'group',
    source: 'group',
    groupId: 'g',
    fulfillment: 'express',
    status: 'paid',
    total: 1100,
    paidAmount: 1100,
    shippingFee: 100,
    paidAt: Date.now(),
    address: { name: '家人', phone: '13800000000', detail: '同一地址' },
    items: [{ productId: 'p', skuId: 's', name: '卷', qty: 1, price: 1000, netAmount: 1000 }],
  };
  await common
    .C('orders')
    .doc('one')
    .set({ data: { ...base, openid: 'first' } });
  await common
    .C('orders')
    .doc('two')
    .set({ data: { ...base, openid: 'second' } });
  const s = await admin.groupSummary({ id: 'g' });
  assert.equal(s.mergeGroups.length, 2);
  assert.equal('openid' in s.mergeGroups[0].orders[0], false);
});

test('新旧模拟订单不计正式营收，正式模式也不能从手工出餐绕过阻挡', async () => {
  mock.__reset();
  const t = Date.now();
  const base = {
    type: 'dinein',
    fulfillment: 'dinein',
    status: 'paid',
    paidAt: t,
    createdAt: t,
    total: 1000,
    paidAmount: 1000,
    items: [{ name: '面包', qty: 1, price: 1000, netAmount: 1000 }],
  };
  await common
    .C('orders')
    .doc('real')
    .set({ data: { ...base, transactionId: 'wx-real' } });
  await common
    .C('orders')
    .doc('new-test')
    .set({ data: { ...base, mock: true } });
  await common
    .C('orders')
    .doc('old-test')
    .set({ data: { ...base, transactionId: 'MOCK' } });
  const report = await admin.stats({ days: 1 });
  assert.equal(report.income, 1000);
  assert.equal(report.count, 1);
  assert.equal(report.testCount, 2);
  const dashboard = await admin.dashboard();
  assert.equal(dashboard.todayIncome, 1000);
  assert.equal(dashboard.todayCount, 1);
  assert.equal(dashboard.testCount, 2);
  const shop = require('../../cloudfunctions/api/shop.config');
  const previous = { MCH_ID: shop.MCH_ID, MOCK_PAY: shop.MOCK_PAY };
  shop.MCH_ID = 'test-merchant';
  shop.MOCK_PAY = false;
  try {
    await assert.rejects(admin.serveOrder({ id: 'new-test' }, 'boss'), /测试订单/);
    await assert.rejects(admin.serveOrder({ id: 'old-test' }, 'boss'), /测试订单/);
    assert.equal((await common.getDoc('orders', 'old-test')).status, 'paid');
  } finally {
    Object.assign(shop, previous);
  }
});
