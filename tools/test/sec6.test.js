// 评审5 · 权限安全回归（由 docs/审计/评审5-权限安全-复现/ 的 12 条复现用例转成，断言改为“已修复”的行为；review/r5-sec 分支）。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { mock, fn, lib } = require('./helpers');
const api = require('../../cloudfunctions/api');
const shop = require('../../cloudfunctions/api/shop.config');
const common = lib('common');
const auth = lib('auth');
const media = lib('media');
const labels = lib('label-printing');
const finance = lib('finance');
const dbCheck = require('../../miniprogram/utils/db-check');

const db = () => mock.database();
const put = (c, id, data) => db().collection(c).doc(id).set({ data });
const read = async (c, id) => {
  try {
    return (await db().collection(c).doc(id).get()).data;
  } catch (_) {
    return null;
  }
};
const as = (openid, source) => {
  mock.__state.openid = openid;
  mock.__state.source = source;
};
const errorsOf = (scope) => Object.values(mock.__store().errors || {}).filter((e) => e.scope === scope);
const KEY = 'Zq8vR2mXw4Lp9TnB6yHc3KdF7sJg1VaE';
const originalCtx = mock.getWXContext;
const originalError = console.error;
const saved = { key: process.env.INTERNAL_KEY, quote: process.env.QUOTE_SECRET, mch: shop.MCH_ID };

test.beforeEach(() => {
  mock.__reset();
  common.resetSecretCache();
  console.error = () => {};
});
test.afterEach(() => {
  console.error = originalError;
  mock.getWXContext = originalCtx;
  for (const [k, env] of [
    ['key', 'INTERNAL_KEY'],
    ['quote', 'QUOTE_SECRET'],
  ]) {
    if (saved[k] === undefined) delete process.env[env];
    else process.env[env] = saved[k];
  }
  shop.MCH_ID = saved.mch;
  common.resetSecretCache();
});

// ---------- P2-1 ----------
test('P2-1：带 _openid 的 settings/secret 开店码不被接受，写 errors 告警（scope=client-write）', async () => {
  await put('settings', 'secret', { _openid: 'attacker', bootstrapCode: 'Atk7-pwn9-Q2x' });
  as('attacker');
  const r = await api.main({ action: 'joinAdmin', code: 'Atk7-pwn9-Q2x', nickname: 'x' }, {});
  assert.equal(r.ok, false);
  const u = await read('users', 'attacker');
  assert.ok(!u || u.role !== 'admin', '写入者没有成为店员');
  const [e] = errorsOf('client-write');
  assert.ok(e, '写了告警');
  assert.equal(e.refId, 'settings/secret');
  assert.ok(!JSON.stringify(e).includes('Atk7-pwn9-Q2x'), '告警不含开店码');
});

test('P2-1：服务端写入的开店码照常可用（对照）', async () => {
  await put('settings', 'secret', { bootstrapCode: 'Atk7-pwn9-Q2x' });
  as('boss');
  const r = await api.main({ action: 'joinAdmin', code: 'Atk7-pwn9-Q2x', nickname: '店主' }, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal((await read('users', 'boss')).owner, true);
  assert.equal(errorsOf('client-write').length, 0);
});

test('P2-1：带 _openid 的 users/<自己>（role=admin、owner）不算店员，也不算店主', async () => {
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'attacker', { _openid: 'attacker', role: 'admin', owner: true, createdAt: 0 });
  as('attacker');
  const r = await api.main({ action: 'adminOrders', tab: 'dinein' }, {});
  assert.equal(r.code, 403);
  assert.equal(await auth.isAdmin('attacker'), false);
  assert.equal(await auth.isOwner('attacker'), false);
  assert.equal(await auth.isOwner('boss'), true, '店主判断不被伪造文档带偏');
  assert.deepEqual(
    (await auth.admins()).map((u) => u._id),
    ['boss'],
  );
  assert.ok(errorsOf('client-write').some((e) => e.refId === 'users/h:' + common.hashId('attacker'))); // 评审6-sec P3-2：openid 只留散列
});

test('P2-1：店里只有伪造的 role=admin 文档时仍算“还没有店员”，开店码可用；加入时覆盖掉伪造字段', async () => {
  await put('users', 'fake', { _openid: 'fake', role: 'admin', owner: true, createdAt: 0 });
  await put('settings', 'secret', { bootstrapCode: 'Atk7-pwn9-Q2x' });
  await put('users', 'boss', { _openid: 'boss', role: 'customer', balance: 99999 });
  as('boss');
  assert.equal((await api.main({ action: 'joinAdmin', code: 'Atk7-pwn9-Q2x', nickname: '店主' }, {})).ok, true);
  const u = await read('users', 'boss');
  assert.equal(u.owner, true);
  assert.equal(u._openid, undefined, '整文档覆盖，不留 _openid');
  assert.equal(u.balance, undefined, '伪造余额被丢弃');
});

test('P2-1：客户端写入的 mockPayEnv / quoteSecret 不被采用', async () => {
  await put('settings', 'secret', { _openid: 'x', mockPayEnv: 'prod-env-1', quoteSecret: 'attacker-known-secret' });
  const pay = lib('pay');
  mock.getWXContext = () => ({ ...originalCtx(), ENV: 'prod-env-1' });
  assert.equal(await pay.mockConfirmed(), false);
  mock.getWXContext = originalCtx;
  const sig = await common.quoteSign('x');
  assert.notEqual(sig, crypto.createHmac('sha256', 'attacker-known-secret').update('x').digest('hex'));
  const secret = await read('settings', 'secret');
  assert.equal(secret._openid, undefined, '重新生成的密钥整文档覆盖');
});

test('P2-1：钱包读到带 _openid 的 users 文档按新用户处理，伪造余额不可用', async () => {
  await put('users', 'c1', { _openid: 'c1', balance: 50000, walletLots: [{ topupId: 'T', available: 50000 }] });
  const wallet = lib('finance/wallet');
  const u = await common.txn((tx) => wallet.userIn(tx, 'c1'));
  assert.equal(u.balance, 0);
  assert.equal(u.existing, false);
});

test('P2-1：告警同一文档 10 分钟内只记一次', async () => {
  await put('users', 'attacker', { _openid: 'attacker', role: 'admin' });
  for (let i = 0; i < 3; i++) await auth.isAdmin('attacker');
  assert.equal(errorsOf('client-write').length, 1);
});

test('P2-1：店主自检增加写探测：读被拒、写放开的集合列为可写；探测文档随后删除', async () => {
  const denied = Object.assign(new Error('permission denied'), { errCode: -502003 });
  const removed = [];
  const fakeDb = () => ({
    collection: (name) => ({
      limit: () => ({ get: async () => Promise.reject(denied) }),
      doc: (id) => ({
        set: async () => (name === 'users' || name === 'settings' ? {} : Promise.reject(denied)),
        remove: async () => removed.push(name + '/' + id),
      }),
    }),
  });
  const r = await dbCheck.checkDirectAccess(fakeDb);
  assert.deepEqual(r.open, []);
  assert.deepEqual(r.writable, ['settings', 'users']);
  assert.deepEqual(removed.sort(), ['settings/__db_check_probe__', 'users/__db_check_probe__']);
  assert.match(dbCheck.summary(r), /2 个集合能被小程序直接写入：settings、users/);
  assert.doesNotMatch(dbCheck.summary(r), /设置正确/);
  // 写探测网络失败、读被拒：算没能确认
  const flaky = () => ({
    collection: () => ({
      limit: () => ({ get: async () => Promise.reject(denied) }),
      doc: () => ({ set: async () => Promise.reject({ errMsg: 'request:fail timeout' }) }),
    }),
  });
  const r2 = await dbCheck.checkDirectAccess(flaky);
  assert.equal(r2.unknown.length, dbCheck.COLLECTIONS.length);
});

// ---------- P3-1 ----------
test('P3-1：店员保存时店主刚改的联系电话不被覆盖回旧值；店员可改项照常写入', async () => {
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'clerk', { role: 'admin', createdAt: 2 });
  await put('products', 'p1', { name: '吐司', onSale: true, skus: [{ id: 's1', price: 100 }] });
  await put('settings', 'shop', { contactPhone: '13800000000', heroProductIds: ['p1'] });
  mock.__state.getHook = (coll, id, { inTx } = {}) => {
    if (coll === 'products' && id === 'p1' && !inTx && !mock.__state.ownerSaved) {
      mock.__state.ownerSaved = true;
      mock.__store().settings.shop.contactPhone = '13900000000';
    }
    return null;
  };
  as('clerk');
  const r = await api.main(
    { action: 'saveSettings', settings: { contactPhone: '13800000000', heroProductIds: ['p1'], notice: '今天早关' } },
    {},
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  const s = await read('settings', 'shop');
  assert.equal(s.contactPhone, '13900000000', '店主的新号码保留');
  assert.equal(s.notice, '今天早关');
  // 店员真的改店主字段仍被拒
  const denied = await api.main({ action: 'saveSettings', settings: { contactPhone: '13700000000' } }, {});
  assert.equal(denied.code, 403);
  // 店主照常可改
  as('boss');
  assert.equal((await api.main({ action: 'saveSettings', settings: { contactPhone: '13600000000' } }, {})).ok, true);
  assert.equal((await read('settings', 'shop')).contactPhone, '13600000000');
});

// ---------- P3-2 ----------
async function livePayment() {
  process.env.INTERNAL_KEY = KEY;
  mock.__state.functionHandler = async (p) => ({ result: await api.main(p.data, {}) });
  await put('payments', 'P100', {
    paymentNo: 'P100',
    status: 'paid',
    environment: 'live',
    amount: 1,
    purpose: 'order',
  });
}
test('P3-2：非回调来源、无 OPENID、没带内部密钥的调用被拒：不转发、不写送达标记和付款时间，只覆盖固定文档', async () => {
  await livePayment();
  as('', 'tcb_http_or_other_function');
  for (let i = 0; i < 5; i++) {
    const r = await fn('payNotify').main({ outTradeNo: 'P100', time_end: '20200101000000', return_code: 'SUCCESS' });
    assert.equal(r.errcode, 403);
  }
  const p = await read('payments', 'P100');
  assert.equal(p.notifiedAt, undefined);
  assert.equal(p.wxPaidAt, undefined);
  assert.equal(Object.keys(mock.__store().payment_callbacks || {}).length, 0);
  assert.equal(mock.__store().counters['pay-notify-rejected'].result, 'rejected');
});

test('P3-2：带内部密钥的旧形态照常转发查单，但不采用 time_end、不写 notifiedAt（以查单为准）', async () => {
  await livePayment();
  as('', 'tcb_http_or_other_function');
  const r = await fn('payNotify').main({ outTradeNo: 'P100', time_end: '20200101000000', internalKey: KEY });
  assert.equal(r.errcode, 0);
  const call = mock.__state.functionCalls.find((c) => c.name === 'api');
  assert.equal(call.data.callbackVia, 'legacy');
  const p = await read('payments', 'P100');
  assert.equal(p.notifiedAt, undefined, '旧形态不能掩盖 callbackMissing');
  assert.equal(p.wxPaidAt, undefined, '伪造 time_end 不写入');
  assert.equal(mock.__store().counters['pay-notify'].via, 'legacy');
  // api 侧事件里自称 source 也没用：识别方式按平台调用链
  mock.__state.source = 'scf';
  await api.main({
    action: '__payNotify',
    orderNo: 'P100',
    internalKey: KEY,
    callbackVia: 'source',
    timeEnd: '20200101000000',
  });
  assert.equal((await read('payments', 'P100')).wxPaidAt, undefined);
  assert.equal(mock.__store().counters['pay-notify'].via, 'legacy');
});

test('P3-2：payment_callbacks 每小时有上限，超出只覆盖固定文档', async () => {
  process.env.INTERNAL_KEY = KEY;
  mock.__state.functionHandler = async () => ({ result: { ok: true } });
  as('', 'wx_paycallback');
  await put('counters', 'pay-callbacks-window', { windowAt: Date.now(), n: 299 });
  await fn('payNotify').main({ outTradeNo: 'A1' });
  await fn('payNotify').main({ outTradeNo: 'A2' });
  await fn('payNotify').main({ outTradeNo: 'A3' });
  assert.equal(Object.keys(mock.__store().payment_callbacks || {}).length, 1);
  assert.equal(mock.__store().counters['pay-callbacks-overflow'].orderNo, 'A3');
  // 过了一小时重新计数
  await put('counters', 'pay-callbacks-window', { windowAt: Date.now() - 3601e3, n: 300 });
  await fn('payNotify').main({ outTradeNo: 'A4' });
  assert.equal(Object.keys(mock.__store().payment_callbacks || {}).length, 2);
});

// ---------- P3-3 ----------
test('P3-3：取不到来访 IP 时陌生人连输错码不锁住店主的有效配对码，输错达阈值写告警', async () => {
  process.env.INTERNAL_KEY = KEY;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  mock.getWXContext = () => ({ OPENID: '', ENV: 'test-env', SOURCE: 'wx_http' });
  mock.__state.functionHandler = async (p) => ({ result: await api.main(p.data, {}) });
  const post = (data, extra = {}) =>
    fn('printBridge').main({ httpMethod: 'POST', body: JSON.stringify(data), ...extra });
  const { code } = await labels.createLabelPrinterPair('boss', { name: '收银台' });
  for (let i = 0; i < 20; i++) assert.equal((await post({ action: 'pair', code: 'DEADBEE' + i })).statusCode, 403);
  const ipBuckets = Object.keys(mock.__store().counters).filter((id) => id.startsWith('label-pair-ip-'));
  assert.deepEqual(ipBuckets, [], '不再全部挤进同一个 IP 桶');
  assert.equal(mock.__store().counters['label-pair-noip'].fails, 20);
  assert.equal(errorsOf('label-pair').length, 1, '达到阈值告警一次');
  const r = await post({ action: 'pair', code });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(JSON.parse(r.body).data.token);
});

test('P3-3：printBridge 从 HTTP 来源取 IP（requestContext.sourceIp / x-forwarded-for 最后一跳 / x-real-ip）', async () => {
  process.env.INTERNAL_KEY = KEY;
  mock.__state.functionHandler = async () => ({ result: { ok: true, data: {} } });
  const body = JSON.stringify({ action: 'claim' });
  const ipOf = async (ctx, extra) => {
    mock.getWXContext = () => ({ OPENID: '', ...ctx });
    await fn('printBridge').main({ httpMethod: 'POST', body, ...extra });
    return mock.__state.functionCalls.pop().data.clientIp;
  };
  assert.equal(await ipOf({ CLIENTIP: '1.1.1.1' }, { headers: { 'X-Real-IP': '9.9.9.9' } }), '1.1.1.1');
  assert.equal(await ipOf({}, { requestContext: { sourceIp: '2.2.2.2' } }), '2.2.2.2');
  assert.equal(await ipOf({}, { headers: { 'X-Forwarded-For': '6.6.6.6, 3.3.3.3' } }), '3.3.3.3');
  assert.equal(await ipOf({}, { headers: { 'x-real-ip': '4.4.4.4' } }), '4.4.4.4');
  assert.equal(await ipOf({}, {}), '');
});

test('P3-3：有可信 IP 时仍按 IP 桶 5 次锁 15 分钟（对照）', async () => {
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  const { code } = await labels.createLabelPrinterPair('boss', { name: '收银台' });
  for (let i = 0; i < 5; i++) await assert.rejects(labels.bridge({ action: 'pair', code: 'bad' }, '5.5.5.5'));
  await assert.rejects(labels.bridge({ action: 'pair', code }, '5.5.5.5'), /次数过多/);
});

// ---------- P3-4 ----------
test('P3-4：核销码接口对他人订单与不存在的订单返回同一提示', async () => {
  await put('orders', '261126120000123456', { openid: 'victim', status: 'paid', fulfillment: 'pickup', items: [] });
  as('prober');
  const exist = await api.main({ action: 'verificationQrcode', id: '261126120000123456' }, {});
  const none = await api.main({ action: 'verificationQrcode', id: '261126120000999999' }, {});
  assert.deepEqual({ code: exist.code, msg: exist.msg }, { code: none.code, msg: none.msg });
  assert.equal(exist.msg, '订单不存在');
});

// ---------- P3-5 ----------
test('P3-5：同一顾客未付款充值单最多 3 张；付完或过期后可以再建', async () => {
  await put('settings', 'shop', { rechargeOpen: true, topupTiers: [10000] });
  as('spammer');
  for (let i = 0; i < 3; i++)
    assert.equal((await api.main({ action: 'createTopup', amount: 10000, requestId: 'r' + i }, {})).ok, true);
  const r = await api.main({ action: 'createTopup', amount: 10000, requestId: 'r3' }, {});
  assert.equal(r.ok, false);
  assert.match(r.msg, /3 张未付款的充值单/);
  // 同一请求号重放仍幂等返回原单
  assert.equal((await api.main({ action: 'createTopup', amount: 10000, requestId: 'r0' }, {})).ok, true);
  const unpaid = Object.values(mock.__store().topups).filter((t) => t.status === 'unpaid');
  assert.equal(unpaid.length, 3);
  // 其中一张已付款：名额释放
  const firstId = Object.keys(mock.__store().topups)[0];
  mock.__store().topups[firstId].status = 'paid';
  assert.equal((await api.main({ action: 'createTopup', amount: 10000, requestId: 'r4' }, {})).ok, true);
});

test('P3-5：顾客触发的查单同一付款单 8 秒内只查一次微信', async () => {
  await put('payments', 'PX', { status: 'unpaid', amount: 100, purpose: 'order', environment: 'live' });
  const t0 = Date.now();
  const first = await finance.verifyPaymentForClient('PX');
  assert.notEqual(first && first.throttled, true);
  assert.ok((await read('payments', 'PX')).clientQueryAt >= t0);
  assert.deepEqual(await finance.verifyPaymentForClient('PX'), { ok: false, throttled: true });
  const realNow = Date.now;
  Date.now = () => realNow() + 9e3;
  try {
    assert.notEqual((await finance.verifyPaymentForClient('PX')).throttled, true, '过了间隔可以再查');
  } finally {
    Date.now = realNow;
  }
});

// ---------- P3-6 ----------
test("P3-6：menu 的 mode 只认白名单：'toString'、'__proto__' 等原型链键按堂食过滤；非字符串 mode 400", async () => {
  await put('products', 'mailOnly', { name: '只寄不卖', onSale: true, mail: true, skus: [{ id: 's', price: 1 }] });
  as('c1');
  for (const mode of ['toString', '__proto__', 'constructor', 'hasOwnProperty'])
    assert.equal((await api.main({ action: 'menu', mode }, {})).data.products.length, 0, mode);
  assert.equal((await api.main({ action: 'menu', mode: 'mail' }, {})).data.products.length, 1, '合法 mode 照常');
  assert.equal((await api.main({ action: 'menu', mode: { $ne: 1 } }, {})).code, 400);
});

// ---------- P3-7 ----------
test('P3-7：弱 QUOTE_SECRET 被忽略、改用自动生成的密钥并告警一次；强值照用', async () => {
  process.env.QUOTE_SECRET = '1';
  const sig = await common.quoteSign('x');
  assert.notEqual(sig, crypto.createHmac('sha256', '1').update('x').digest('hex'));
  const stored = (await read('settings', 'secret')).quoteSecret;
  assert.equal(sig, crypto.createHmac('sha256', stored).update('x').digest('hex'));
  await common.quoteSign('y');
  const errs = errorsOf('quote-secret');
  assert.equal(errs.length, 1);
  assert.ok(!JSON.stringify(errs).includes('"1"'), '不记密钥内容');
  assert.equal(common.quoteSecretEnvWeak(), true);
  process.env.QUOTE_SECRET = 'Strong-Quote-Secret-Value-7f3K9qWz2Lp';
  assert.equal(
    await common.quoteSign('x'),
    crypto.createHmac('sha256', process.env.QUOTE_SECRET).update('x').digest('hex'),
  );
  assert.equal(common.quoteSecretEnvWeak(), false);
});

// ---------- P3-8 ----------
test('P3-8：图片下载只放行 wx.cloud.CDN 临时域名与本环境云存储域名；9/11/30、NAT64 按内网拒绝', () => {
  assert.equal(media.allowedRemote('https://anyone-1250000000.cos.ap-guangzhou.myqcloud.com/a.png'), '');
  assert.equal(media.allowedRemote('https://anyone-1250000000.cos.ap-guangzhou.tencentcos.cn/a.png'), '');
  assert.equal(media.allowedRemote('https://evil.qq.com/a.png'), '');
  assert.equal(media.allowedRemote('https://other-env-1.tcb.qcloud.la/a.png'), '');
  assert.ok(media.allowedRemote('https://tmp.vweixinf.tc.qq.com/301/a?m=1'));
  mock.getWXContext = () => ({ ...originalCtx(), ENV: 'shiyi-prod-7g1x' });
  assert.ok(media.allowedRemote('https://7368-shiyi-prod-7g1x-1300000000.tcb.qcloud.la/products/a.png'));
  assert.equal(media.allowedRemote('https://7368-shiyi-dev-1300000000.tcb.qcloud.la/a.png'), '');
  for (const ip of ['9.134.10.1', '11.1.2.3', '30.40.50.60', '64:ff9b::a00:1'])
    assert.equal(media.privateAddress(ip), true, ip);
  assert.equal(media.privateAddress('8.8.8.8'), false);
});

// ---------- P3-9 ----------
test('P3-9：errors 里 operator / xxxBy / payer 只存 openid 的短散列', async () => {
  const row = await common.logError('upload', 'x', new Error('e'), {
    action: 'uploadImage',
    operator: 'oAbCdStaffOpenid',
    archivedBy: 'oOtherOpenid',
    payer: 'oPayerOpenid',
  });
  assert.doesNotMatch(row.extra, /oAbCdStaffOpenid|oOtherOpenid|oPayerOpenid/);
  const extra = JSON.parse(row.extra);
  assert.equal(extra.operator, 'h:' + common.hashId('oAbCdStaffOpenid'));
  assert.match(extra.operator, /^h:[0-9a-f]{12}$/);
  assert.equal(extra.action, 'uploadImage');
});
