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
const pay = require(path.join(API_DIR, 'lib/pay.js'));
const orders = require(path.join(API_DIR, 'lib/orders.js'));
const finance = require(path.join(API_DIR, 'lib/finance.js'));
const fulfillment = require(path.join(API_DIR, 'lib/fulfillment.js'));
const kuaidi = require(path.join(API_DIR, 'lib/integrations/kuaidi100.js'));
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

test('P0-1：微信关单返回 ORDERCLOSED 或查单已 CLOSED 时，超时单正常取消并释放库存', async () => {
  reset();
  const origQuery = mock.cloudPay.queryOrder;
  const origClose = mock.cloudPay.closeOrder;
  try {
    shop.MCH_ID = '1600000001';
    shop.MOCK_PAY = false;
    let closeCalls = 0;
    mock.cloudPay.closeOrder = async () => {
      closeCalls++;
      return { returnCode: 'SUCCESS', resultCode: 'FAIL', errCode: 'ORDERCLOSED' };
    };
    const closedRes = await pay.close('P_CLOSED_1');
    assert.equal(closedRes.closed, true);
    assert.equal(closedRes.alreadyClosed, true);

    // 当 queryOrder 已经返回 CLOSED 时，expireOrder 直接跳过 closeOrder 并正常返库
    as('owner');
    await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE, name: '店主' });
    const cat = await ok('saveCategory', { category: { name: '面包' } });
    await ok('saveProduct', {
      product: {
        name: '法棍',
        categoryId: cat._id || cat.id,
        dinein: true,
        pickup: true,
        onSale: true,
        skus: [{ name: '标准', price: 1500, stock: 5 }],
      },
    });
    const prod = (await ok('products')).products[0];
    as('cust');
    const o = await ok('createOrder', {
      source: 'menu',
      mode: 'takeout',
      fulfillment: 'pickup',
      items: [{ productId: prod._id, skuId: prod.skus[0].id, qty: 2 }],
    });
    mock.__store().payments[o._id].initiatedAt = Date.now() - 20 * 60e3;
    closeCalls = 0;
    mock.cloudPay.queryOrder = async () => ({ returnCode: 'SUCCESS', resultCode: 'SUCCESS', tradeState: 'CLOSED' });
    const outcome = await orders.expireOrder(mock.__store().orders[o._id]);
    assert.equal(outcome, 'cancelled');
    assert.equal(closeCalls, 0);
    assert.equal(mock.__store().products[prod._id].skus[0].stock, 5);
  } finally {
    mock.cloudPay.queryOrder = origQuery;
    mock.cloudPay.closeOrder = origClose;
  }
});

test('P0-5：未启用快递100/达达时支持手动发货模式下单与发货', async () => {
  reset();
  as('owner');
  await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE, name: '店主' });
  await ok('saveSettings', {
    settings: {
      deliveryOpen: true,
      latitude: 31.2304,
      longitude: 121.4737,
      deliveryTiers: [{ maxM: 5000, fee: 600 }],
      deliveryMaxM: 5000,
      shippingFee: 1800,
    },
  });
  const cat = await ok('saveCategory', { category: { name: '欧包' } });
  await ok('saveProduct', {
    product: {
      name: '核桃欧包',
      categoryId: cat._id || cat.id,
      dinein: true,
      pickup: true,
      delivery: true,
      mail: true,
      onSale: true,
      skus: [{ name: '标准', price: 2800, stock: 20 }],
    },
  });
  const prod = (await ok('products')).products[0];
  const now = Date.now();
  await ok('saveGroup', {
    group: {
      title: '手工顺丰团',
      startAt: now - 10e3,
      endAt: now + 3600e3,
      allowedFulfillments: ['express'],
      items: [{ productId: prod._id, skuId: prod.skus[0].id, price: 2500, stock: 10 }],
    },
  });
  const group = (await ok('adminGroups'))[0];

  as('buyer');
  // 团购邮寄：无需配置快递100即可下单
  const mailOrder = await ok('createOrder', {
    source: 'group',
    mode: 'takeout',
    fulfillment: 'express',
    groupId: group._id,
    address: {
      userName: '张三',
      telNumber: '13800001111',
      provinceName: '浙江省',
      cityName: '杭州市',
      countyName: '西湖区',
      detailInfo: '文三路100号',
    },
    items: [{ productId: prod._id, skuId: prod.skus[0].id, qty: 1 }],
  });
  await ok('payOrder', { id: mailOrder._id, method: 'wechat' });

  // 同城跑腿：无需配置达达接口即可下单
  const courierOrder = await ok('createOrder', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'courier',
    address: {
      name: '李四',
      phone: '13800002222',
      detail: '南京西路100号',
      lat: 31.231,
      lng: 121.474,
    },
    items: [{ productId: prod._id, skuId: prod.skus[0].id, qty: 1 }],
  });
  await ok('payOrder', { id: courierOrder._id, method: 'wechat' });

  as('owner');
  await ok('shipOrder', { id: mailOrder._id, expressCompany: '顺丰速运', expressNo: 'SF123456' });
  await ok('shipOrder', { id: courierOrder._id });
  assert.equal(mock.__store().orders[mailOrder._id].status, 'shipped');
  assert.equal(mock.__store().orders[courierOrder._id].status, 'shipped');
  assert.equal(mock.__store().orders[courierOrder._id].expressCompany, '同城自配');
});

test('P0-4 & P0-7 & P1：桌码返回 base64、signUrls 映射、快递100不含错位 code、通知与脱敏正确', async () => {
  reset();
  as('owner');
  await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE, name: '店主' });
  const t = await ok('saveTable', { table: { name: '1号桌' } });
  const qr = await ok('tableQrcode', { id: t._id || t.id });
  assert.ok(qr.fileID.startsWith('cloud://qrcodes/table-'));
  assert.equal(Buffer.from(qr.base64, 'base64').toString('utf8'), 'png');

  const map = await ok('signUrls', { fileIds: ['cloud://env/a.jpg'] });
  assert.match(map['cloud://env/a.jpg'], /^https:\/\/mock-tcb\.example\/env\/a\.jpg\?sign=mock$/);

  // 快递100 createPayload 不应把快递公司 code 塞进网点承载编号 code 字段
  const payload = kuaidi.createPayload(
    {
      printerId: 'SIID1',
      callbackUrl: 'https://example.com/cb',
      sender: { name: '十一', phone: '13800000000', address: '上海市' },
      carriers: [{ code: 'shunfeng', partnerId: 'P1', tempId: 'T1' }],
    },
    {
      carrier: 'shunfeng',
      businessId: 'B1',
      weightKg: 1,
      callbackSalt: 'salt',
      orderIds: ['O1'],
      items: [{ name: '吐司' }],
      receiver: { name: '买家', phone: '13900000000', province: '上海', city: '上海', district: '静安', detail: '1号' },
    },
  );
  assert.equal(payload.kuaidicom, 'shunfeng');
  assert.equal(payload.code, undefined);

  // 团购自取备好通知不应说“马上送到你桌上”，且 readyOrder 返回订单已脱敏
  shop.NOTIFY.ready = { id: 'T_READY', fields: { thing1: 'tip', thing2: 'type' } };
  const cat = await ok('saveCategory', { category: { name: '吐司' } });
  await ok('saveProduct', {
    product: {
      name: '牛奶吐司',
      categoryId: cat._id || cat.id,
      dinein: true,
      pickup: true,
      onSale: true,
      skus: [{ name: '标准', price: 2000, stock: 10 }],
    },
  });
  const prod = (await ok('products')).products[0];
  as('cust_pickup');
  const o = await ok('createOrder', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: prod._id, skuId: prod.skus[0].id, qty: 1 }],
  });
  await ok('payOrder', { id: o._id, method: 'wechat' });
  as('owner');
  const ready = await ok('readyOrder', { id: o._id });
  assert.equal(ready.order.openid, undefined);
  assert.equal(ready.order.transactionId, undefined);
  const sent = mock.__state.msgCalls.at(-1);
  assert.equal(sent.data.thing2.value, '自取');
  assert.match(sent.data.thing1.value, /取餐号/);
  shop.NOTIFY.ready = { id: '', fields: {} };
});

test('P1-4：verifyPayment 补完卡在 balance_reserved 的余额付款，且用户主动取消的订单不被晚到款复活', async () => {
  reset();
  as('owner');
  await ok('joinAdmin', { code: shop.ADMIN_INVITE_CODE, name: '店主' });
  const cat = await ok('saveCategory', { category: { name: '甜点' } });
  await ok('saveProduct', {
    product: {
      name: '可露丽',
      categoryId: cat._id || cat.id,
      dinein: true,
      pickup: true,
      onSale: true,
      skus: [{ name: '标准', price: 1600, stock: 10 }],
    },
  });
  const prod = (await ok('products')).products[0];
  as('cust_bal');
  const o = await ok('createOrder', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: prod._id, skuId: prod.skus[0].id, qty: 1 }],
  });
  // 模拟余额付款第一步已扣款（balance_reserved）但第二步中断
  mock.__store().payments[o._id].status = 'balance_reserved';
  mock.__store().payments[o._id].method = 'balance';
  const v = await finance.verifyPayment(o._id);
  assert.equal(v.ok, true);
  assert.equal(mock.__store().orders[o._id].status, 'paid');

  // 顾客主动取消的订单收到晚到款时，不复活订单而是标记自动退款
  const o2 = await ok('createOrder', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: prod._id, skuId: prod.skus[0].id, qty: 1 }],
  });
  await ok('cancelOrder', { id: o2._id });
  assert.equal(mock.__store().orders[o2._id].cancelReason, 'user');
  await finance.markPaymentPaid(o2._id, 'TX_LATE');
  assert.equal(mock.__store().orders[o2._id].status, 'cancelled');
  const lateRefund = Object.values(mock.__store().refunds || {}).find(
    (r) => r.orderId === o2._id && r.purpose === 'late',
  );
  assert.ok(lateRefund && lateRefund.status === 'success');
});
