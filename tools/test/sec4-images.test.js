// 评审3 P3-6：图片地址只允许当前云环境的 cloud:// 文件和包内 /images/；外站 https 不能新写入（旧数据原样保存不拦）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('./helpers');
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const { C, cnDayStart } = require('../../cloudfunctions/api/lib/common');

const store = () => mock.__store();
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (action, p = {}) => api.main({ action, ...p }, {});
const OWN = 'cloud://test-env.7465-test-env-1300000000/products/a.jpg';
const OTHER_ENV = 'cloud://other-env.6f74-other-env-1300000000/products/a.jpg';
const EXTERNAL = 'https://evil.example/track.png';
const sku = [{ id: 's', name: '单个', price: 1200, stock: 10 }];
const originalError = console.error;
test.beforeEach(async () => {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  console.error = () => {};
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  await C('counters')
    .doc('timer')
    .set({ data: { at: Date.now() } });
  as('boss');
});
const realNow = Date.now;
test.afterEach(() => {
  console.error = originalError;
  Date.now = realNow;
});

test('商品图：外站 https、别的云环境、/images/ 里带 .. 都拒绝；当前环境 cloud:// 与包内图可存', async () => {
  for (const bad of [EXTERNAL, OTHER_ENV, '/images/../app.js', 'javascript:alert(1)']) {
    const r = await call('saveProduct', { product: { name: '卷', images: [bad], skus: sku } });
    assert.equal(r.ok, false, bad);
    assert.match(r.msg, /有效图片/, bad);
  }
  const r = await call('saveProduct', { product: { name: '卷', images: [OWN, '/images/bread.png'], skus: sku } });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('旧商品已存的外链图原样提交不拦，新增外链仍拒绝', async () => {
  await C('products')
    .doc('old')
    .set({ data: { name: '老卷', images: [EXTERNAL], skus: sku, onSale: true, createdAt: 1 } });
  assert.equal((await call('saveProduct', { product: { _id: 'old', name: '老卷', images: [EXTERNAL] } })).ok, true);
  const r = await call('saveProduct', {
    product: { _id: 'old', name: '老卷', images: [EXTERNAL, 'https://another.example/x.png'] },
  });
  assert.match(r.msg, /有效图片/);
  assert.deepEqual(store().products.old.images, [EXTERNAL]);
});

test('团购封面与图文块、店铺设置图片同样只认当前环境', async () => {
  const p = (await call('saveProduct', { product: { name: '卷', skus: sku } })).data;
  const group = (over) => ({
    title: '团',
    startAt: Date.now() - 1000,
    endAt: Date.now() + 3600e3,
    items: [{ productId: p._id, skuId: 's', price: 1000 }],
    ...over,
  });
  assert.match((await call('saveGroup', { group: group({ cover: EXTERNAL }) })).msg, /有效图片/);
  assert.match(
    (await call('saveGroup', { group: group({ descriptionBlocks: [{ type: 'image', image: OTHER_ENV }] }) })).msg,
    /有效图片/,
  );
  assert.equal(
    (await call('saveGroup', { group: group({ cover: OWN, descriptionBlocks: [{ type: 'image', image: OWN }] }) })).ok,
    true,
  );
  assert.match((await call('saveSettings', { settings: { brandStoryImage: EXTERNAL } })).msg, /有效图片/);
  assert.match(
    (await call('saveSettings', { settings: { brandStoryBlocks: [{ type: 'image', image: EXTERNAL }] } })).msg,
    /有效图片/,
  );
  assert.equal((await call('saveSettings', { settings: { brandStoryImage: OWN } })).ok, true);
});

test('评审3 P3-11：两人同时保存店铺设置的不同项，彼此的修改都保留（不再整文档读改写互相覆盖）', async () => {
  await C('users')
    .doc('staff')
    .set({ data: { role: 'admin', createdAt: 2 } });
  await call('saveSettings', { settings: { notice: '旧公告' } });
  const save = (who, settings) =>
    api.main({ action: 'saveSettings', settings }, {}).then(
      (r) => r,
      (e) => e,
    );
  as('boss');
  const a = save('boss', { notice: '新公告' });
  as('staff');
  const b = save('staff', { autoRestockTime: '06:00' });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.ok, true, JSON.stringify(ra));
  assert.equal(rb.ok, true, JSON.stringify(rb));
  const shopDoc = store().settings.shop;
  assert.equal(shopDoc.notice, '新公告');
  assert.equal(shopDoc.autoRestockTime, '06:00');
});

test('评审3 P3-12：首页今日营业额、开团汇总读到上限时返回截断标记，不再静默少算', async () => {
  const { READ_CAP } = require('../../cloudfunctions/api/lib/common');
  // 评审5 代码质量：订单按 paidAt = t - i 毫秒铺开 READ_CAP 单，北京零点后 5 秒内运行会跨到昨天而少算。
  // 注入固定时钟：固定到运行当天北京时间 12:00，与实际运行时刻无关。
  const t = cnDayStart(realNow()) + 12 * 3600e3;
  Date.now = () => t;
  await C('counters')
    .doc('timer')
    .set({ data: { at: t } });
  const orders = (store().orders = store().orders || {});
  for (let i = 0; i <= READ_CAP; i++) {
    orders['T' + i] = {
      _id: 'T' + i,
      openid: 'c',
      status: 'paid',
      paidAt: t - i,
      total: 100,
      paidAmount: 100,
      items: [],
      groupId: 'G1',
      transactionId: 'wx' + i,
      createdAt: t,
    };
  }
  await C('groups')
    .doc('G1')
    .set({ data: { title: '团', items: [] } });
  const d = (await call('dashboard')).data;
  assert.equal(d.todayTruncated, true);
  assert.equal(d.todayCount, READ_CAP);
  const s = (await call('groupSummary', { id: 'G1' })).data;
  assert.equal(s.truncated, true);
  // 没到上限时不提示
  delete orders.T0;
  assert.equal((await call('dashboard')).data.todayTruncated, false);
});

test('评审3 P3-17：触发器停了时，只有打开后台首页（dashboard）才做兜底维护，其他店员操作不被拖慢', async () => {
  delete store().counters.timer; // 触发器没在跑
  await call('products');
  assert.ok(!(store().counters || {}).maintenance, '普通后台操作不做兜底维护');
  await call('dashboard');
  assert.ok(store().counters.maintenance && store().counters.maintenance.at > 0, '后台首页做一次兜底维护');
});
