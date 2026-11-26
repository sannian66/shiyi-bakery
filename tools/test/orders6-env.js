// fix/orders6（评审4-订单）回归用例共用环境：内存SDK、虚拟时钟、快递100测试配置；不产生真实支付或物流费用。
const Module = require('module');
const path = require('path');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const API = path.resolve(__dirname, '../../cloudfunctions/api');
const shop = require(path.join(API, 'shop.config.js'));
const common = require(path.join(API, 'lib/common.js'));
const kuaidi = require(path.join(API, 'lib/integrations/kuaidi100.js'));
const { C } = common;
const lib = (n) => require(path.join(API, 'lib', n + '.js'));
const put = (coll, id, data) => C(coll).doc(id).set({ data });
const read = async (coll, id) => {
  try {
    return (await C(coll).doc(id).get()).data;
  } catch (e) {
    return null;
  }
};
const all = (coll) => Object.values(mock.__store()[coll] || {});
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
const integ = () => ({
  version: 'iv1',
  kuaidi100: {
    enabled: true,
    key: 'k',
    secret: 's',
    printerId: 'p',
    callbackUrl: 'https://x.test/cb',
    defaultWeightKg: 1,
    sender: { name: '店', phone: '13800000000', address: '地址' },
    carriers: [{ code: 'shunfeng', name: '顺丰速运', partnerId: 'pid', tempId: 't' }],
  },
  dada: {},
});
const real = {
  now: Date.now,
  MCH_ID: shop.MCH_ID,
  MOCK_PAY: shop.MOCK_PAY,
  NOTIFY: { ...shop.NOTIFY },
  md5: kuaidi.md5,
};
const env = { clock: 1800000000000 };
async function reset() {
  mock.__reset();
  common.resetSecretCache();
  mock.__state.getHook = null;
  env.clock = 1800000000000;
  Date.now = () => env.clock;
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  shop.NOTIFY = { ...real.NOTIFY };
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('settings', 'integrations', integ());
  await put('settings', 'iv1', integ());
}
function restore() {
  Date.now = real.now;
  shop.MCH_ID = real.MCH_ID;
  shop.MOCK_PAY = real.MOCK_PAY;
  shop.NOTIFY = { ...real.NOTIFY };
  mock.__state.getHook = null;
}
/** 快递100推送：state 为快递100状态码，返回 handleCallback 的结果。 */
async function kdPush(fulfillment, waybill, salt, state, context = '轨迹', extra = {}) {
  const t = new Date(env.clock + 8 * 3600e3 + 60e3).toISOString().slice(0, 19).replace('T', ' ');
  const param = JSON.stringify({
    status: 'polling',
    ...extra,
    lastResult: {
      nu: waybill,
      com: 'shunfeng',
      state: String(state),
      ischeck: state === 3 ? '1' : '0',
      data: [{ ftime: t, context }],
    },
  });
  return fulfillment.handleCallback({ body: { param, sign: real.md5(param + salt) } });
}
module.exports = { mock, shop, common, C, lib, put, read, all, address, integ, env, reset, restore, kdPush, real };
