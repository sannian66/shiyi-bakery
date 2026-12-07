const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');

const mock = require('./mock-sdk');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  if (req === 'wx-server-sdk') return require.resolve('./mock-sdk');
  return origResolve.call(this, req, ...rest);
};
const API_DIR = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API_DIR, 'shop.config.js'));
const common = require(path.join(API_DIR, 'lib/common.js'));
const api = require(API_DIR);

const as = (openid) => (mock.__state.openid = openid);
async function ok(action, params = {}) {
  const r = await api.main({ action, ...params }, {});
  assert.equal(r.ok, true, `${action}: ${r.msg}`);
  return r.data;
}

function reset() {
  mock.__reset();
  common.clearTempUrlCache();
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
}

async function seedShop() {
  as('owner');
  await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE, name: '店主' });
  const catRes = await ok('saveCategory', { category: { name: '招牌面包', sort: 10 } });
  const catId = catRes._id || catRes.id;
  await ok('saveProduct', {
    product: {
      name: '海盐黄油卷',
      categoryId: catId,
      images: ['cloud://env/products/salt-1.jpg', '/images/bread.png'],
      dinein: true,
      pickup: true,
      delivery: true,
      mail: true,
      onSale: true,
      skus: [{ name: '标准', price: 1200, stock: 20 }],
    },
  });
  const { products } = await ok('products');
  const prod = products[0];
  const now = Date.now();
  await ok('saveGroup', {
    group: {
      title: '周末吐司团',
      cover: 'cloud://env/groups/cover-1.jpg',
      descriptionBlocks: [
        { id: 'b1', type: 'paragraph', text: '现烤发货' },
        { id: 'b2', type: 'image', image: 'cloud://env/groups/detail-1.jpg' },
      ],
      startAt: now - 60e3,
      endAt: now + 3600e3,
      pickupStartAt: now,
      pickupEndAt: now + 7200e3,
      allowedFulfillments: ['pickup', 'express'],
      items: [{ productId: prod._id, skuId: prod.skus[0].id, price: 1000, stock: 10 }],
    },
  });
  const groups = await ok('adminGroups');
  const group = groups[0];
  await ok('saveSettings', {
    settings: {
      contactQrcode: 'cloud://env/shop/wx-qr.png',
      brandStoryImage: 'cloud://env/shop/story-1.jpg',
      brandStoryBlocks: [{ id: 's1', type: 'image', image: 'cloud://env/shop/story-block.jpg' }],
      heroProductIds: [prod._id],
    },
  });
  return { catId, prod, group };
}

test('顾客侧全部图片与核销码接口统一转为临时 HTTPS 链接且保留本地静态图', async () => {
  reset();
  const { prod, group } = await seedShop();
  common.clearTempUrlCache();
  mock.__state.tempUrlCalls = [];

  as('customer_1');
  const login = await ok('login');
  assert.match(login.settings.contactQrcode, /^https:\/\/mock-tcb\.example\/env\/shop\/wx-qr\.png\?sign=mock$/);
  assert.match(login.settings.brandStoryImage, /^https:\/\/mock-tcb\.example\/env\/shop\/story-1\.jpg\?sign=mock$/);
  assert.match(
    login.settings.brandStoryBlocks[0].image,
    /^https:\/\/mock-tcb\.example\/env\/shop\/story-block\.jpg\?sign=mock$/,
  );

  const settings = await ok('settings');
  assert.equal(settings.contactQrcode, login.settings.contactQrcode);

  const home = await ok('home');
  assert.match(home.heroProducts[0].images[0], /^https:\/\/mock-tcb\.example\/env\/products\/salt-1\.jpg\?sign=mock$/);
  assert.equal(home.heroProducts[0].images[1], '/images/bread.png');
  assert.match(home.groups[0].cover, /^https:\/\/mock-tcb\.example\/env\/groups\/cover-1\.jpg\?sign=mock$/);
  assert.match(
    home.groups[0].descriptionBlocks[1].image,
    /^https:\/\/mock-tcb\.example\/env\/groups\/detail-1\.jpg\?sign=mock$/,
  );
  assert.match(home.groups[0].items[0].image, /^https:\/\/mock-tcb\.example\/env\/products\/salt-1\.jpg\?sign=mock$/);

  const menu = await ok('menu', { mode: 'dinein' });
  assert.equal(menu.products[0].images[0], home.heroProducts[0].images[0]);
  assert.equal(menu.products[0].images[1], '/images/bread.png');

  const groups = await ok('groups');
  assert.equal(groups[0].cover, home.groups[0].cover);
  const gDetail = await ok('group', { id: group._id });
  assert.equal(gDetail.cover, home.groups[0].cover);
  assert.equal(gDetail.descriptionBlocks[1].image, home.groups[0].descriptionBlocks[1].image);

  // 下单、付款、检查订单列表、订单详情和核销码
  const order = await ok('createOrder', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: prod._id, skuId: prod.skus[0].id, qty: 1 }],
  });
  await ok('payOrder', { id: order._id, method: 'wechat' });
  const list = await ok('myOrders');
  assert.equal(list[0].items[0].image, home.heroProducts[0].images[0]);
  const detail = await ok('order', { id: order._id });
  assert.equal(detail.items[0].image, home.heroProducts[0].images[0]);
  const qr = await ok('verificationQrcode', { id: order._id });
  assert.match(qr.fileID, /^https:\/\/mock-tcb\.example\/qrcodes\/verify-/);
});

test('临时链接内存缓存避免重复请求，超过 50 个文件自动分批', async () => {
  reset();
  const payload = {
    images: Array.from({ length: 65 }, (_, i) => `cloud://env/p/${i}.jpg`),
    local: '/images/hero.png',
    ext: 'https://example.com/a.jpg',
  };
  const first = await common.signCloudUrls(payload);
  assert.equal(mock.__state.tempUrlCalls.length, 2);
  assert.equal(mock.__state.tempUrlCalls[0].length, 50);
  assert.equal(mock.__state.tempUrlCalls[1].length, 15);
  assert.match(first.images[0], /^https:\/\/mock-tcb\.example\/env\/p\/0\.jpg\?sign=mock$/);
  assert.match(first.images[64], /^https:\/\/mock-tcb\.example\/env\/p\/64\.jpg\?sign=mock$/);
  assert.equal(first.local, '/images/hero.png');
  assert.equal(first.ext, 'https://example.com/a.jpg');

  // 二次签名全部命中缓存，不再调用 getTempFileURL
  const second = await common.signCloudUrls(payload);
  assert.equal(mock.__state.tempUrlCalls.length, 2);
  assert.deepEqual(second, first);
});

test('getTempFileURL 异常或单文件失败时优雅回退原 cloud:// 不阻塞接口', async () => {
  reset();
  mock.__state.tempUrlHandler = async (fileList) => ({
    fileList: fileList.map((fileID) =>
      fileID.includes('bad')
        ? { fileID, status: -1, tempFileURL: '' }
        : { fileID, status: 0, maxAge: 7200, tempFileURL: `https://ok.example/${fileID.slice(8)}` },
    ),
  });
  const res = await common.signCloudUrls({ ok: 'cloud://env/good.jpg', bad: 'cloud://env/bad.jpg' });
  assert.equal(res.ok, 'https://ok.example/env/good.jpg');
  assert.equal(res.bad, 'cloud://env/bad.jpg');

  common.clearTempUrlCache();
  mock.__state.tempUrlHandler = async () => {
    throw new Error('network boom');
  };
  const fallback = await common.signCloudUrls({ img: 'cloud://env/any.jpg' });
  assert.equal(fallback.img, 'cloud://env/any.jpg');
});

test('后台编辑接口保持原始 cloud://，且意外回传临时链接时自动还原不写脏数据库', async () => {
  reset();
  const { prod, group } = await seedShop();

  as('owner');
  const rawSettings = await ok('settings', { raw: true });
  assert.equal(rawSettings.contactQrcode, 'cloud://env/shop/wx-qr.png');
  assert.equal(rawSettings.brandStoryImage, 'cloud://env/shop/story-1.jpg');

  const adminProds = await ok('products');
  assert.equal(adminProds.products[0].images[0], 'cloud://env/products/salt-1.jpg');

  const adminGroups = await ok('adminGroups');
  assert.equal(adminGroups[0].cover, 'cloud://env/groups/cover-1.jpg');

  // 模拟老客户端拿着临时 HTTPS 链接调用 saveSettings / saveProduct / saveGroup
  const signedSettings = await ok('settings');
  assert.match(signedSettings.contactQrcode, /^https:\/\//);
  const savedReturn = await ok('saveSettings', {
    settings: {
      contactQrcode: signedSettings.contactQrcode,
      brandStoryImage: signedSettings.brandStoryImage,
      brandStoryBlocks: signedSettings.brandStoryBlocks,
    },
  });
  // 返回给前端 globalData.settings 的依然是可直接展示的临时链接
  assert.match(savedReturn.contactQrcode, /^https:\/\//);
  // 但数据库里保存的必须是永久 cloud:// ID
  assert.equal(mock.__store().settings.shop.contactQrcode, 'cloud://env/shop/wx-qr.png');
  assert.equal(mock.__store().settings.shop.brandStoryImage, 'cloud://env/shop/story-1.jpg');
  assert.equal(mock.__store().settings.shop.brandStoryBlocks[0].image, 'cloud://env/shop/story-block.jpg');

  const signedHome = await ok('home');
  await ok('saveProduct', {
    product: {
      _id: prod._id,
      name: '海盐黄油卷（改名）',
      images: signedHome.heroProducts[0].images,
      skus: prod.skus,
    },
  });
  assert.equal(mock.__store().products[prod._id].images[0], 'cloud://env/products/salt-1.jpg');

  await ok('saveGroup', {
    group: {
      _id: group._id,
      title: '周末吐司团',
      cover: signedHome.groups[0].cover,
      descriptionBlocks: signedHome.groups[0].descriptionBlocks,
      startAt: group.startAt,
      endAt: group.endAt,
      pickupStartAt: group.pickupStartAt,
      pickupEndAt: group.pickupEndAt,
      allowedFulfillments: ['pickup', 'express'],
      items: [{ productId: prod._id, skuId: prod.skus[0].id, price: 1000, stock: 10 }],
    },
  });
  assert.equal(mock.__store().groups[group._id].cover, 'cloud://env/groups/cover-1.jpg');
  assert.equal(mock.__store().groups[group._id].descriptionBlocks[1].image, 'cloud://env/groups/detail-1.jpg');
});
