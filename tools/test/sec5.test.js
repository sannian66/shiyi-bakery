// 评审4 · 权限安全 P3 加固回归（由 docs/审计/评审4-sec-复现/sec4-repro.test.js 转成，断言改为“已修复”）。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const kuaidi = require('../../cloudfunctions/api/lib/integrations/kuaidi100');
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const auth = require('../../cloudfunctions/api/lib/auth');
const admin = require('../../cloudfunctions/api/lib/admin');
const { C } = require('../../cloudfunctions/api/lib/common');

const put = (coll, id, data) => C(coll).doc(id).set({ data });
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (action, p = {}) => api.main({ action, ...p }, {});
const origErr = console.error;
const saved = { mch: shop.MCH_ID, mock: shop.MOCK_PAY, key: process.env.INTERNAL_KEY, invite: shop.ADMIN_INVITE_CODE };
test.beforeEach(() => {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  console.error = () => {};
});
test.afterEach(() => {
  console.error = origErr;
  shop.MCH_ID = saved.mch;
  shop.MOCK_PAY = saved.mock;
  shop.ADMIN_INVITE_CODE = saved.invite;
  if (saved.key === undefined) delete process.env.INTERNAL_KEY;
  else process.env.INTERNAL_KEY = saved.key;
});
const realMode = () => {
  shop.MOCK_PAY = false;
  shop.MCH_ID = '1900000109';
};
const STRONG = 'f3a9c1d27e8b4605af19c2d3e4b5a6978c0d1e2f3a4b5c6d';

test('评审4 P3-3：快递100验签拒绝空盐、缺失盐、过短盐', () => {
  const param = JSON.stringify({ lastResult: { nu: 'SF1', state: '3' } });
  assert.equal(
    kuaidi.verifyCallback(param, kuaidi.md5(param + 'undefined'), undefined),
    false,
    '缺盐不能用 md5(param+"undefined") 伪造',
  );
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + ''), ''), false, '空盐');
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + 'null'), null), false, 'null 盐');
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + 'short'), 'short'), false, '过短盐');
  const salt = 'a'.repeat(40);
  assert.equal(kuaidi.verifyCallback(param, kuaidi.md5(param + salt), salt), true, '正常 40 位盐照常通过');
});

test('评审4 P3-2：正式环境 INTERNAL_KEY 太短或太单调按未配置拒绝并告警，首页提示密钥太弱', async () => {
  realMode();
  for (const weak of ['1', 'test-internal-key', 'ab'.repeat(20), 'x'.repeat(64)]) {
    process.env.INTERNAL_KEY = weak;
    const r = await auth.checkInternalCall({ action: '__fulfillmentWorker', internalKey: weak }, '');
    assert.deepEqual(r, { ok: false, reason: 'weak-key' }, weak);
  }
  const alert = mock.__store().counters['internal-auth-alert'];
  assert.equal(alert.reason, 'weak');
  assert.equal(alert.source, 'fulfillmentWorker');
  assert.ok(!JSON.stringify(alert).includes('ab'.repeat(20)), '告警不写密钥');
  assert.equal(await auth.internalKeyWeak(), true);
  const d = await admin.dashboard();
  assert.equal(d.internalKeyWeak, true);
  assert.equal(d.internalKeyMissing, false);
  assert.match(d.internalAuthAlerts[0].text, /太弱/);
  // 通过入口调用同样被拒（不执行业务）
  const viaApi = await api.main({ action: '__fulfillmentWorker', internalKey: 'x'.repeat(64) }, {});
  assert.equal(viaApi.ok, false);
  // 足够强的密钥照常可信
  process.env.INTERNAL_KEY = STRONG;
  assert.deepEqual(await auth.checkInternalCall({ action: '__fulfillmentWorker', internalKey: STRONG }, ''), {
    ok: true,
    trusted: true,
  });
  assert.equal(await auth.internalKeyWeak(), false);
});

test('评审4 P3-2：通过二次确认的模拟测试环境里弱密钥仍按值比对（不影响测试环境），不提示太弱', async () => {
  process.env.INTERNAL_KEY = 'k-1';
  assert.deepEqual(await auth.checkInternalCall({ action: '__payNotify', internalKey: 'k-1' }, ''), {
    ok: true,
    trusted: true,
  });
  assert.equal((await auth.checkInternalCall({ action: '__payNotify', internalKey: 'k-2' }, '')).ok, false);
  assert.equal(await auth.internalKeyWeak(), false);
});

test('评审4 P3-1：顾客刷满全店失败计数挡不住拿到正确邀请码的新店员；店主看到「有人在乱试」', async () => {
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('settings', 'secret', { inviteCode: 'Ab3xY7kQ9z', inviteExpiresAt: Date.now() + 3600e3 });
  for (let u = 0; u < 4; u++)
    for (let i = 0; i < 5; i++) {
      as('atk' + u);
      await call('joinAdmin', { code: 'wrongWrong' + i });
    }
  assert.ok(mock.__store().counters['join-fails-global'].lockedUntil > Date.now(), '进入严格模式');
  as('boss');
  assert.equal((await call('inviteInfo')).data.probing, true);
  // 攻击者换新号：每个号只剩一次机会
  as('atk9');
  assert.match((await call('joinAdmin', { code: 'wrongAgain1' })).msg, /只能试一次/);
  assert.ok(mock.__store().users.atk9.joinLockedUntil > Date.now());
  as('newStaff');
  const r = await call('joinAdmin', { code: 'Ab3xY7kQ9z', nickname: '新店员' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(mock.__store().users.newStaff.role, 'admin');
});

test('评审4 P3-1：店里没有可用邀请码时顾客乱输不计入全店计数，也不会进入严格模式', async () => {
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  shop.ADMIN_INVITE_CODE = ''; // 测试环境的配置邀请码也关掉：此时店里没有任何可用邀请码
  for (let u = 0; u < 6; u++)
    for (let i = 0; i < 5; i++) {
      as('c' + u);
      await call('joinAdmin', { code: 'guess' + i + 'x' });
    }
  assert.equal((mock.__store().counters || {})['join-fails-global'], undefined); // 读不建集合（eng3 mock）：counters 可能还不存在
  as('boss');
  assert.equal((await call('inviteInfo')).data.probing, false);
  const { code } = (await call('setInviteCode', { random: true })).data;
  as('fresh');
  assert.equal((await call('joinAdmin', { code })).ok, true);
});

test('评审4 P3-7：adminOrders 的 groupId 转成字符串；标识类参数传对象/数组入口直接 400', async () => {
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('orders', 'o1', {
    status: 'paid',
    groupId: 'G1',
    paidAt: 1,
    createdAt: 1,
    fulfillment: 'express',
    items: [],
  });
  await put('orders', 'o2', { status: 'unpaid', groupId: 'G1', createdAt: 2, items: [] });
  // 函数层：groupId 是数字也按字符串匹配
  assert.deepEqual(
    (await admin.adminOrders({ tab: 'all', groupId: 'G1' })).map((o) => o._id),
    ['o1'],
  );
  assert.deepEqual(await admin.adminOrders({ tab: 'all', groupId: 12345 }), []);
  // 原型键 tab 不会去掉状态筛选（未付款单不出现在后台列表）
  assert.deepEqual(
    (await admin.adminOrders({ tab: 'constructor' })).map((o) => o._id),
    ['o1'],
  );
  as('boss');
  for (const [action, p] of [
    ['adminOrders', { tab: 'all', groupId: { $ne: 'x' } }],
    ['adminOrder', { id: { _id: 'o1' } }],
    ['groupSummary', { id: ['G1'] }],
    ['fulfillmentOrders', { status: { a: 1 } }],
    ['adminOrders', { tab: ['all'] }],
  ]) {
    const r = await call(action, p);
    assert.equal(r.ok, false, action);
    assert.equal(r.code, 400);
    assert.match(r.msg, /参数格式不正确/);
  }
  // 顾客入口同样拦
  as('cust');
  const r = await call('order', { id: { $exists: true } });
  assert.equal(r.code, 400);
  // 正常字符串照常
  as('boss');
  assert.equal((await call('adminOrders', { tab: 'all', groupId: 'G1' })).ok, true);
});

test('评审4 P3-6：uploadImage 只下载临时 CDN 的腾讯域名，任意 https / IP / 非 443 端口 / 内网解析都不请求', async () => {
  const media = require('../../cloudfunctions/api/lib/media');
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  const seen = [];
  const orig = media.fetchRemote;
  media.fetchRemote = async (url) => {
    seen.push(url);
    return Buffer.from('not-image-but-fetched');
  };
  try {
    for (const bad of [
      'https://10.0.0.1:8443/internal/admin',
      'https://127.0.0.1/x.jpg',
      'https://[::1]/x.jpg',
      'https://evil.example/x.jpg',
      'https://qq.com.evil.example/x.jpg',
      'https://tmp.vweixinf.tc.qq.com:8443/x.jpg',
      'https://u:p@tmp.vweixinf.tc.qq.com/x.jpg',
      'http://tmp.vweixinf.tc.qq.com/x.jpg',
      'ftp://tmp.vweixinf.tc.qq.com/x.jpg',
      'file:///etc/passwd',
      'https://%zz',
    ]) {
      await assert.rejects(
        media.uploadImage('boss', { dir: 'products', file: bad }),
        /只接受小程序上传的临时文件/,
        bad,
      );
    }
    assert.deepEqual(seen, [], '不合规地址一个都没请求');
    // 临时 CDN 域名照常下载（内容不是图片仍按文件头拒绝）
    await assert.rejects(
      media.uploadImage('boss', { dir: 'products', file: 'https://tmp.vweixinf.tc.qq.com/301/a?m=1' }),
      /只支持/,
    );
    assert.deepEqual(seen, ['https://tmp.vweixinf.tc.qq.com/301/a?m=1']);
  } finally {
    media.fetchRemote = orig;
  }
  assert.equal(media.allowedRemote('https://x.myqcloud.com:443/a'), 'https://x.myqcloud.com/a');
});

test('评审4 P3-6：DNS 解析到内网/回环/链路本地地址时拒绝连接（防解析到内网）', async () => {
  const media = require('../../cloudfunctions/api/lib/media');
  const dns = require('dns');
  for (const ip of [
    '10.1.2.3',
    '127.0.0.1',
    '172.16.0.1',
    '172.31.255.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '198.18.0.1',
    '::1',
    '::',
    'fc00::1',
    'fd12::1',
    'fe80::1',
    'ff02::1',
    '::ffff:10.0.0.1',
    'not-an-ip',
  ])
    assert.equal(media.privateAddress(ip), true, ip);
  for (const ip of ['183.3.226.35', '172.32.0.1', '100.128.0.1', '2408:8000::1', '::ffff:183.3.226.35'])
    assert.equal(media.privateAddress(ip), false, ip);
  const real = dns.lookup;
  const look = (opts) =>
    new Promise((res) =>
      opts === undefined
        ? media.safeLookup('h.qq.com', (e, a) => res([e, a]))
        : media.safeLookup('h.qq.com', opts, (e, a) => res([e, a])),
    );
  try {
    dns.lookup = (h, o, cb) => cb(null, '10.0.0.8', 4);
    assert.match((await look())[0].message, /不可访问/);
    dns.lookup = (h, o, cb) =>
      cb(null, [
        { address: '183.3.226.35', family: 4 },
        { address: '192.168.0.2', family: 4 },
      ]);
    assert.match((await look({ all: true }))[0].message, /不可访问/);
    dns.lookup = (h, o, cb) => cb(null, [], 4);
    assert.match((await look({ all: true }))[0].message, /不可访问/);
    dns.lookup = (h, o, cb) => cb(null, '183.3.226.35', 4);
    assert.deepEqual(await look({}), [null, '183.3.226.35']);
    dns.lookup = (h, o, cb) => cb(new Error('ENOTFOUND'));
    assert.match((await look({}))[0].message, /ENOTFOUND/);
  } finally {
    dns.lookup = real;
  }
});

test('评审4 P3-5：顾客订单详情的退款记录与改单只走白名单，不给结案说明、微信错误原文与内部字段', async () => {
  const orders = require('../../cloudfunctions/api/lib/orders');
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
  const sel = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const o = await orders.createOrder('custB', {
    ...sel,
    quoteToken: (await orders.checkoutQuote('custB', sel)).quoteToken,
  });
  await require('../../cloudfunctions/api/lib/finance').payOrder('custB', { id: o._id });
  await put('refunds', 'R1', {
    orderId: o._id,
    status: 'success',
    amount: 1200,
    resolution: 'offline',
    resolutionNote: '微信转账 凭证 4200001234',
    error: 'NOTENOUGH 商户余额不足',
    lastError: { code: 'NOTENOUGH' },
    checkFails: 3,
    needsAttention: true,
    stockReturnError: 'x',
    items: [{ lineId: 'L1', productId: 'p', skuId: 's', qty: 1, amount: 1200, returnedQty: 1, cost: 9 }],
    createdAt: Date.now(),
  });
  await put('refunds', 'R2', {
    orderId: o._id,
    status: 'failed',
    amount: 100,
    resolution: '<script>',
    createdAt: Date.now(),
  });
  await put('order_changes', 'CH1', {
    orderId: o._id,
    openid: 'custB',
    status: 'awaiting_payment',
    difference: 300,
    expireAt: Date.now() + 6e5,
    nextBill: {
      total: 1500,
      items: [
        {
          lineId: 'L1',
          productId: 'p',
          skuId: 's',
          name: '卷',
          qty: 1,
          price: 1200,
          inventorySource: 'sku',
          reservations: [{ at: 1, qty: 1 }],
          openid: 'custB',
        },
      ],
    },
    commitError: 'tx failed',
    refundId: 'RX',
    reservedItems: [{ productId: 'p', qty: 1 }],
    createdAt: Date.now(),
  });
  await C('orders')
    .doc(o._id)
    .update({ data: { pendingChangeId: 'CH1' } });
  as('custB');
  const r = await call('order', { id: o._id });
  assert.equal(r.ok, true, JSON.stringify(r));
  const r1 = r.data.refunds.find((x) => x._id === 'R1');
  for (const k of [
    'resolutionNote',
    'error',
    'errCode',
    'checkFails',
    'needsAttention',
    'stockReturnError',
    'lastError',
    'nextCheckAt',
  ])
    assert.equal(k in r1, false, k);
  assert.equal(r1.resolution, 'offline');
  assert.equal(r1.amount, 1200);
  assert.equal(r1.status, 'success');
  assert.deepEqual(r1.items, [{ lineId: 'L1', productId: 'p', skuId: 's', qty: 1, amount: 1200 }]);
  assert.equal(r.data.refunds.find((x) => x._id === 'R2').resolution, '', '未知结案方式不原样透出');
  const c = r.data.pendingChange;
  for (const k of ['commitError', 'refundId', 'reservedItems', 'nextBill']) assert.equal(k in c, false, k);
  assert.equal(c.total, 1500);
  assert.equal(c.difference, 300);
  assert.equal(c.nextItems[0].name, '卷');
  assert.equal('reservations' in c.nextItems[0], false);
  assert.equal('openid' in c.nextItems[0], false);
  assert.ok(!JSON.stringify(r.data).includes('凭证'));
  // 顾客 confirmChange 同样走白名单
  const cc = await call('confirmChange', { id: 'CH1' });
  assert.equal(cc.ok, true);
  assert.equal('commitError' in cc.data, false);
  assert.equal(cc.data.status, 'awaiting_payment');
  assert.equal(orders.customerChange(null), null);
  // 店员接口保持完整字段（店主结案要看说明）
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  as('boss');
  const a = await call('adminOrder', { id: o._id });
  assert.equal(a.ok, true);
  assert.match(a.data.refunds.find((x) => x._id === 'R1').resolutionNote, /凭证/);
});

test('评审4 P3-4：核销码图片不进公开云存储，存客户端不可读集合、核对身份后以 data URL 返回；旧公开文件自动删除', async () => {
  const fulfillment = require('../../cloudfunctions/api/lib/fulfillment');
  const rules = require('../../security-rules/database.rules.json');
  assert.deepEqual(rules.collections.verification_qrcodes, { read: false, write: false });
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  const base = {
    openid: 'custB',
    status: 'paid',
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [],
    createdAt: 1,
  };
  await put('orders', 'q1', { ...base, verificationCode: 'abc123' });
  await put('orders', 'q2', {
    ...base,
    verificationCode: 'def456',
    verificationQrFileId: 'cloud://env/qrcodes/verify-q2-x.png',
    verificationQrCode: 'def456',
    verificationQrEnv: '',
  });
  as('custB');
  const r = await call('verificationQrcode', { id: 'q1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.data.image, /^data:image\/png;base64,/);
  assert.equal(r.data.fileID, undefined);
  assert.deepEqual(mock.__state.uploadCalls, [], '没有上传任何文件');
  assert.equal(mock.__store().verification_qrcodes.q1.code, 'abc123');
  as('other');
  assert.equal((await call('verificationQrcode', { id: 'q1' })).ok, false, '别人拿不到');
  as('boss');
  assert.equal((await call('verificationQrcode', { id: 'q1' })).data.image, r.data.image, '店员可取、复用缓存');
  // 旧版公开文件：删文件并清字段，返回新图
  as('custB');
  const r2 = await call('verificationQrcode', { id: 'q2' });
  assert.match(r2.data.image, /^data:image/);
  assert.deepEqual(mock.__state.deleteCalls, ['cloud://env/qrcodes/verify-q2-x.png']);
  const q2 = mock.__store().orders.q2;
  assert.equal(q2.verificationQrFileId, undefined);
  assert.equal(q2.verificationQrCode, undefined);
  await call('verificationQrcode', { id: 'q2' });
  assert.equal(mock.__state.deleteCalls.length, 1, '只删一次');
  // 删除失败不挡顾客取码，记 errors、下次再试
  await put('orders', 'q3', {
    ...base,
    verificationCode: 'ghi789',
    verificationQrFileId: 'cloud://env/qrcodes/verify-q3-y.png',
  });
  mock.__state.deleteHook = () => new Error('storage down');
  assert.equal((await call('verificationQrcode', { id: 'q3' })).ok, true);
  assert.equal(mock.__store().orders.q3.verificationQrFileId, 'cloud://env/qrcodes/verify-q3-y.png');
  assert.ok(Object.values(mock.__store().errors).some((e) => e.scope === 'verify-qr-cleanup' && e.refId === 'q3'));
  // 过大的图拒绝存库
  mock.__state.deleteHook = null;
  await put('orders', 'q4', { ...base, verificationCode: 'jkl012' });
  const cloud = require('../../cloudfunctions/api/lib/common').cloud;
  const real = cloud.openapi.wxacode.getUnlimited;
  cloud.openapi.wxacode.getUnlimited = async () => ({ buffer: Buffer.alloc(600 * 1024) });
  try {
    await assert.rejects(fulfillment.verificationQrcode('custB', { id: 'q4' }), /生成核销码失败/);
  } finally {
    cloud.openapi.wxacode.getUnlimited = real;
  }
});
