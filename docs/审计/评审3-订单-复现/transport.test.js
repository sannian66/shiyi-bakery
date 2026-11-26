const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const R = '/workspace/projects/10981e56-de29-4f3c-975c-a82bb904b6d5/work/wt/review-orders';
const mock = require(R + '/tools/test/mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve(R + '/tools/test/mock-sdk') : resolve.call(this, req, ...rest);
};
const shop = require(R + '/cloudfunctions/api/shop.config');
const { C } = require(R + '/cloudfunctions/api/lib/common');
const fulfillment = require(R + '/cloudfunctions/api/lib/fulfillment');
const orders = require(R + '/cloudfunctions/api/lib/orders');
const kuaidi = require(R + '/cloudfunctions/api/lib/integrations/kuaidi100');
const dada = require(R + '/cloudfunctions/api/lib/integrations/dada');
let clock, platform;
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const read = async (coll, id) => (await C(coll).doc(id).get()).data;
const config = () => ({
  version: 'iv1',
  kuaidi100: {
    enabled: true,
    key: 'k',
    secret: 's',
    printerId: 'p',
    callbackUrl: 'https://x.test/cb',
    defaultWeightKg: 1,
    trackingEnabled: false,
    sender: { name: '店', phone: '13800000000', address: '地址' },
    carriers: [{ code: 'shunfeng', name: '顺丰速运', partnerId: 'pid', tempId: 't' }],
  },
  dada: {
    enabled: true,
    appKey: 'a',
    appSecret: 'b',
    sourceId: 'c',
    shopNo: 'd',
    environment: 'production',
    callbackUrl: 'https://x.test/cb',
    defaultWeightKg: 1,
  },
});
const address = {
  name: '顾客',
  phone: '13900000000',
  province: '省',
  city: '市',
  district: '区',
  detail: '1号',
  lat: 30,
  lng: 120,
};
const order = (id, patch = {}) =>
  put('orders', id, {
    orderNo: id,
    openid: 'c-' + id,
    source: 'group',
    groupId: 'g',
    fulfillment: 'express',
    mode: 'takeout',
    status: 'paid',
    total: 2000,
    paidAmount: 2000,
    shippingFee: 500,
    items: [{ productId: 'p', skuId: 's', name: '卷', qty: 1, price: 1500 }],
    address,
    paidAt: clock,
    readyAt: clock,
    preparationStatus: 'ready',
    transactionId: 'TX',
    ...patch,
  });
test.beforeEach(async () => {
  mock.__reset();
  clock = 1800000000000;
  Date.now = () => clock;
  shop.MCH_ID = '1900000000';
  shop.MOCK_PAY = false;
  platform = { status: 2 };
  const c = config();
  await put('settings', 'integrations', c);
  await put('settings', 'iv1', c);
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('groups', 'g', { title: 't', items: [], defaultCarrier: 'shunfeng' });
  Object.assign(kuaidi, {
    create: async () => ({ waybill: 'SF1', taskId: 'T1', labelUrl: '' }),
    print: async () => ({ accepted: true }),
  });
  Object.assign(dada, {
    quote: async () => ({ quoteId: 'Q', fee: 800, expiresAt: clock + 180e3 }),
    create: async () => ({}),
    query: async () => ({ exists: true, status: platform.status, actualFee: 800, provider: {} }),
  });
});
test('快递100 退签(state=4, ischeck=1) 推送：订单被标记完成', async () => {
  await order('o1');
  await fulfillment.createShipmentBatch('boss', { orderIds: ['o1'], requestId: 'r', kind: 'express' });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  const s = (await C('shipments').where({}).get()).data[0];
  const param = JSON.stringify({
    status: 'polling',
    lastResult: {
      nu: 'SF1',
      com: 'shunfeng',
      state: '4',
      ischeck: '1',
      data: [{ ftime: '2027-01-15 10:00:00', context: '已退回寄件人签收' }],
    },
  });
  await fulfillment.handleCallback({ param, sign: kuaidi.md5(param + s.callbackSalt) });
  const o = await read('orders', 'o1');
  console.log('order status after 退签:', o.status, o.logisticsStatus, (await read('shipments', s._id)).state);
  assert.equal(o.status, 'completed');
});
test('达达 9/10 返回中/返回完成：订单仍 shipped，10 天后被自动确认收货', async () => {
  await order('o2', { source: 'menu', groupId: '', fulfillment: 'courier' });
  await fulfillment.createShipmentBatch('boss', { orderIds: ['o2'], requestId: 'r2', kind: 'courier' });
  await fulfillment.maintenance({ budgetMs: 45e3 });
  platform.status = 3;
  clock += 3 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  platform.status = 10;
  clock += 3 * 60e3;
  await fulfillment.maintenance({ budgetMs: 45e3 });
  let o = await read('orders', 'o2');
  console.log('after 返回完成:', o.status, o.logisticsStatus);
  clock += 11 * 24 * 3600e3;
  await orders.expireJob({ deadline: clock + 40e3 });
  o = await read('orders', 'o2');
  console.log('after 11 days:', o.status, o.autoCompleted);
  assert.equal(o.status, 'completed');
});
