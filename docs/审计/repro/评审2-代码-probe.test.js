const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const ROOT = path.join(__dirname, '../../..'); // 仓库根目录（原探针放在仓库外）
const mock = require(ROOT + '/tools/test/mock-sdk');
const orig = Module._resolveFilename;
Module._resolveFilename = function (r, ...a) {
  if (r === 'wx-server-sdk') return require.resolve(ROOT + '/tools/test/mock-sdk');
  return orig.call(this, r, ...a);
};
const API = ROOT + '/cloudfunctions/api';
const shop = require(API + '/shop.config.js');
const api = require(API);
const as = (o) => (mock.__state.openid = o);
const call = (action, p = {}) => api.main({ action, ...p }, {});
test('probe', async () => {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  as('boss');
  await call('login');
  console.log('join boss', (await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE })).ok);
  console.log('secret after bootstrap', JSON.stringify(mock.__store().settings.secret));
  console.log('setInvite', (await call('setInviteCode', { random: true })).ok);
  console.log('secret after setInvite', JSON.stringify(mock.__store().settings.secret));
  const code = (await call('inviteInfo')).data.code;
  as('staff');
  console.log('staff join', (await call('joinAdmin', { code })).ok);
  const r = await call('saveSettings', {
    settings: { contactPhone: '13900000000', contactQrcode: 'cloud://evil', shippingFee: 0, phone: '1' },
  });
  console.log('staff saveSettings contact', r.ok, r.data && r.data.contactPhone, r.data && r.data.contactQrcode);
  as('staff2');
  console.log('2nd staff reuse code', (await call('joinAdmin', { code })).ok);
  // internal action with no openid
  as('');
  const ip = await call('__labelPrinterBridge', {
    request: { action: 'pair', code: 'ABCDEF12' },
    clientIp: '1.2.3.' + Math.random(),
  });
  console.log('no-openid internal bridge reachable', JSON.stringify(ip));
  const w = await call('__fulfillmentWorker');
  console.log('no-openid worker', w.ok);
});
