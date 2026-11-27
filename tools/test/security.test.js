// 评审2（代码与权限）安全修复的回归测试：内存SDK，不连接任何云端、支付或物流平台。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('./helpers');
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const payNotify = require('../../cloudfunctions/payNotify');
const logisticsNotify = require('../../cloudfunctions/logisticsNotify');
const printBridge = require('../../cloudfunctions/printBridge');
const worker = require('../../cloudfunctions/fulfillmentWorker');

const db = () => mock.database();
const KEY = 'test-internal-key-0123456789';
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (action, p = {}) => api.main({ action, ...p }, {});
const originalError = console.error;
let errors;
test.beforeEach(() => {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  delete process.env.INTERNAL_KEY;
  errors = [];
  console.error = (...a) => errors.push(a.join(' '));
});
test.afterEach(() => {
  console.error = originalError;
  delete process.env.INTERNAL_KEY;
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
});

const INTERNAL = ['__payNotify', '__logisticsNotify', '__fulfillmentWorker', '__labelPrinterBridge'];

test('P2-1：配置 INTERNAL_KEY 后，内部入口不带密钥、密钥错误或带 OPENID 都是 403', async () => {
  process.env.INTERNAL_KEY = KEY;
  for (const action of INTERNAL) {
    as('');
    assert.equal((await call(action)).code, 403, action + ' 无密钥');
    assert.equal((await call(action, { internalKey: KEY + 'x' })).code, 403, action + ' 错误密钥');
    assert.equal((await call(action, { internalKey: 123 })).code, 403, action + ' 非字符串密钥');
    as('customer');
    assert.equal((await call(action, { internalKey: KEY })).code, 403, action + ' 带 OPENID');
  }
  as('');
  const w = await call('__fulfillmentWorker', { internalKey: KEY });
  assert.equal(w.ok, true);
});

test('评审3 P3-13：内部鉴权告警写失败时落 errors，不只打日志', async () => {
  process.env.INTERNAL_KEY = KEY;
  mock.__state.getHook = (coll, id) =>
    coll === 'counters' && id === 'internal-auth-alert' ? new Error('db down') : null;
  as('');
  assert.equal((await call('__payNotify', { internalKey: KEY + 'x' })).code, 403);
  mock.__state.getHook = null;
  const rows = Object.values(mock.__store().errors || {});
  assert.ok(
    rows.some((r) => r.scope === 'internal-auth' && /db down/.test(r.msg)),
    JSON.stringify(rows),
  );
});

test('P2-1：正式环境（非模拟）没配 INTERNAL_KEY 时拒绝内部调用，写清楚日志并在后台首页提醒', async () => {
  shop.MOCK_PAY = false;
  shop.MCH_ID = '1900000109';
  as('');
  const r = await call('__fulfillmentWorker');
  assert.equal(r.code, 403);
  assert.ok(
    errors.some((e) => /INTERNAL_KEY 未配置/.test(e)),
    '日志说明未配置',
  );
  assert.equal(mock.__store().counters['internal-auth-alert'].reason, 'unconfigured');
  // 后台首页提醒
  as('boss');
  await call('login');
  await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE });
  assert.equal((await call('dashboard')).data.internalKeyMissing, true);
  process.env.INTERNAL_KEY = KEY;
  assert.equal((await call('dashboard')).data.internalKeyMissing, false);
});

test('P2-1：模拟测试环境没配密钥时放行，但不信任外部传入的 clientIp', async () => {
  as('');
  const results = [];
  for (let i = 0; i < 6; i++) {
    results.push(
      await call('__labelPrinterBridge', { request: { action: 'pair', code: 'BADCODE' + i }, clientIp: '10.0.0.' + i }),
    );
  }
  // 伪造 IP 不建 IP 计数；评审5 P3-3：取不到可信 IP 时按配对码代数计数、不锁人
  const ids = Object.keys(mock.__store().counters || {}).filter((id) => id.startsWith('label-pair-ip-'));
  assert.equal(ids.length, 0, '伪造 IP 不各建一个计数');
  assert.equal(mock.__store().counters['label-pair-noip'].fails, 6);
  assert.doesNotMatch(results[5].msg, /过多/);
});

test('P2-1：带密钥时 clientIp 才按 printBridge 信封里的平台 IP 计数', async () => {
  process.env.INTERNAL_KEY = KEY;
  as('');
  await call('__labelPrinterBridge', {
    internalKey: KEY,
    request: { action: 'pair', code: 'BADCODE1' },
    clientIp: '10.0.0.1',
  });
  await call('__labelPrinterBridge', {
    internalKey: KEY,
    request: { action: 'pair', code: 'BADCODE2' },
    clientIp: '10.0.0.2',
  });
  const ids = Object.keys(mock.__store().counters || {}).filter((id) => id.startsWith('label-pair-ip-'));
  assert.equal(ids.length, 2);
});

test('P2-1：四个转发云函数都从环境变量带上共享密钥；未配置时打出清晰日志', async () => {
  process.env.INTERNAL_KEY = KEY;
  mock.__state.functionHandler = async () => ({ result: { ok: true, data: {} } });
  const ctx = mock.getWXContext;
  try {
    mock.getWXContext = () => ({ OPENID: '', SOURCE: 'wx_trigger', CLIENTIP: '9.9.9.9' });
    await payNotify.main({ outTradeNo: 'O1', internalKey: KEY }); // 评审5 P3-2：非回调链的旧形态须带密钥
    await logisticsNotify.main({ body: '{}' });
    await printBridge.main({ httpMethod: 'POST', body: JSON.stringify({ action: 'claim' }) });
    await worker.main({ Type: 'Timer' });
    const calls = mock.__state.functionCalls.filter((c) => c.name === 'api');
    assert.deepEqual(
      calls.map((c) => c.data.action),
      ['__payNotify', '__logisticsNotify', '__labelPrinterBridge', '__fulfillmentWorker'],
    );
    for (const c of calls) assert.equal(c.data.internalKey, KEY, c.data.action);
    assert.equal(calls[2].data.clientIp, '9.9.9.9');
    delete process.env.INTERNAL_KEY;
    errors = [];
    mock.getWXContext = () => ({ OPENID: '', SOURCE: 'wx_paycallback' });
    await payNotify.main({ outTradeNo: 'O2' });
    assert.ok(errors.some((e) => /INTERNAL_KEY 未配置/.test(e) && e.includes('payNotify')));
  } finally {
    mock.getWXContext = ctx;
  }
});

// ---------- P2-2 / P3-3 / P3-4：邀请码与店主 ----------
async function openShop() {
  as('boss');
  await call('login');
  assert.equal((await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE, nickname: '店主' })).ok, true);
}
async function realMode(fn) {
  // 正式环境：shop.config 的 ADMIN_INVITE_CODE 不再生效，只认店主生成的一次性码
  shop.MOCK_PAY = false;
  shop.MCH_ID = '1900000109';
  try {
    return await fn();
  } finally {
    shop.MOCK_PAY = true;
    shop.MCH_ID = '';
  }
}

test('P2-2：邀请码一次性、24 小时过期；正式环境不认 shop.config 里的固定码', async () => {
  await openShop();
  await realMode(async () => {
    as('x1');
    assert.equal((await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE })).ok, false, '正式环境固定码无效');
    as('boss');
    const { code } = (await call('setInviteCode', { random: true })).data;
    as('a1');
    assert.equal((await call('joinAdmin', { code })).ok, true);
    as('a2');
    assert.equal((await call('joinAdmin', { code })).ok, false, '同一个码第二个人用不了');
    as('boss');
    const second = (await call('setInviteCode', { random: true })).data.code;
    mock.__store().settings.secret.inviteExpiresAt = Date.now() - 1;
    as('a3');
    const r = await call('joinAdmin', { code: second });
    assert.equal(r.ok, false);
    assert.match(r.msg, /已失效/);
    as('boss');
    assert.equal((await call('inviteInfo')).data.active, false);
    // 旧数据：没有过期时间的永久邀请码按已过期处理
    mock.__store().settings.secret = { _id: 'secret', inviteCode: 'Old5Code9x' };
    as('a4');
    assert.equal((await call('joinAdmin', { code: 'Old5Code9x' })).ok, false);
  });
});

test('P2-2 / 评审4 P3-1：全店失败计数，多个微信号叠加输错 20 次后进入严格模式：每个微信只能试一次，输对的人照常加入', async () => {
  await openShop();
  as('boss');
  const { code } = (await call('setInviteCode', { random: true })).data;
  for (let i = 0; i < 20; i++) {
    as('bot' + i);
    await call('joinAdmin', { code: 'Wrong' + i + 'x' });
  }
  assert.ok(mock.__store().counters['join-fails-global'].lockedUntil > Date.now(), '进入严格模式');
  // 严格模式：新来的微信号输错一次就个人锁一小时，输对也不行了
  as('bot99');
  const miss = await call('joinAdmin', { code: 'Wrong99x' });
  assert.equal(miss.ok, false);
  assert.match(miss.msg, /只能试一次/);
  assert.equal((await call('joinAdmin', { code })).ok, false, '已被个人锁');
  // 拿到正确邀请码的新店员不受影响
  as('good');
  assert.equal((await call('joinAdmin', { code })).ok, true);
});

test('P3-3：设置邀请码不会抹掉开店码使用记录等其他字段', async () => {
  const saved = process.env.ADMIN_BOOTSTRAP_CODE;
  try {
    delete process.env.ADMIN_BOOTSTRAP_CODE;
    await db()
      .collection('settings')
      .doc('secret')
      .set({ data: { bootstrapCode: 'Open8Shop3k', quoteSecret: 'q' } });
    as('boss');
    assert.equal((await call('joinAdmin', { code: 'Open8Shop3k' })).ok, true);
    await call('setInviteCode', { random: true });
    const secret = mock.__store().settings.secret;
    assert.equal(secret.bootstrapUsedBy, 'boss');
    assert.ok(secret.bootstrapUsedAt);
    assert.equal(secret.bootstrapCode, '');
    assert.equal(secret.quoteSecret, 'q');
    assert.ok(secret.inviteCode);
  } finally {
    process.env.ADMIN_BOOTSTRAP_CODE = saved;
  }
});

test('P3-4：转交店主在一个事务里完成，失败时两处标记都不变；读接口不写店主标记', async () => {
  await openShop();
  as('amy');
  await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE });
  const users = mock.__store().users;
  delete users.boss.owner;
  users.boss.createdAt = 1000;
  users.amy.createdAt = 2000;
  as('boss');
  await call('login');
  await call('staff');
  assert.equal(users.boss.owner, undefined, 'login/staff 读路径不补写标记');
  // 模拟事务里第二次写失败：整体回滚
  const realDb = db();
  const run = realDb.runTransaction;
  realDb.runTransaction = (fn) =>
    run.call(realDb, (tx) =>
      fn({
        collection: (name) => {
          const c = tx.collection(name);
          const doc = c.doc;
          c.doc = (id) => {
            const ref = doc(id);
            if (name === 'users' && id === 'boss')
              ref.update = async () => {
                throw new Error('boom');
              };
            return ref;
          };
          return c;
        },
      }),
    );
  try {
    assert.equal((await call('transferOwner', { id: 'amy' })).ok, false);
  } finally {
    realDb.runTransaction = run;
  }
  const after = mock.__store().users;
  assert.equal(!!after.amy.owner, false);
  assert.equal(after.boss.owner, true, '补标记在事务前，事务回滚不影响');
  assert.equal((await call('transferOwner', { id: 'amy' })).ok, true);
  assert.equal(mock.__store().users.amy.owner, true);
  assert.equal(mock.__store().users.boss.owner, false);
});

// ---------- P2-3：店主专属设置与图片地址 ----------
test('P2-3：店员不能改联系电话、二维码、地址、运费满减；原样提交不拦；图片地址做前缀校验', async () => {
  await openShop();
  as('staff');
  await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE });
  const tries = {
    contactPhone: '13900000000',
    contactQrcode: 'cloud://test-env.7465-test-env-1300000000/shop/evil.png',
    phone: '1',
    address: '别处',
    shippingFee: 0,
    freeShippingOver: 1,
    fullReduceTiers: [{ over: 100, off: 99 }],
    deliveryTiers: [{ maxM: 9000, fee: 0 }],
    deliveryFreeOver: 1,
    shopName: '假店',
    latitude: 1,
  };
  for (const [k, v] of Object.entries(tries)) {
    const r = await call('saveSettings', { settings: { [k]: v } });
    assert.equal(r.code, 403, k);
  }
  const current = (await call('settings')).data;
  assert.equal(
    (await call('saveSettings', { settings: { ...current, notice: '今天早点收工' } })).ok,
    true,
    '整页原样提交只改公告可以',
  );
  as('boss');
  assert.equal(
    (await call('saveSettings', { settings: { contactPhone: '13800000000' } })).data.contactPhone,
    '13800000000',
  );
  for (const bad of ['javascript:alert(1)', 'http://x/a.png', 'data:image/png;base64,xx', '../a.png']) {
    assert.match((await call('saveSettings', { settings: { brandStoryImage: bad } })).msg, /有效图片/, bad);
    assert.match((await call('saveSettings', { settings: { contactQrcode: bad } })).msg, /有效图片/, bad);
  }
  assert.equal(
    (
      await call('saveSettings', {
        settings: { brandStoryImage: 'cloud://test-env.7465-test-env-1300000000/shop/ok.jpg' },
      })
    ).ok,
    true,
  );
});

// ---------- P2-4：顾客侧订单白名单 ----------
test('P2-4：顾客 order / myOrders 不出现任何 *By、openid、内部错误与定价快照；店员后台仍能看到', async () => {
  await openShop();
  const internal = {
    completedBy: 'staff-openid',
    verificationBy: 'staff-openid',
    preparingBy: 's',
    readyBy: 's',
    pickupExtendedBy: 's',
    cancelError: 'x',
    expireCheckError: 'y',
    expireCheckAt: 1,
    pricingPolicy: { shippingFee: 1 },
    requestSignature: 'sig',
    transactionId: 'TX1',
    opRefundTotal: 100,
    financialLock: 'R1',
    shipmentBatchId: 'B1',
    shippingRefundBatchId: 'SB1',
    fulfillmentLocked: true,
    paymentIds: ['O1'],
    currentPaymentId: 'O1',
    deliveryCostIncurred: true,
    expressCarrier: 'sf',
    stockReturned: true,
    version: 3,
    paidAfterCancel: false,
  };
  await db()
    .collection('orders')
    .doc('O1')
    .set({
      data: {
        orderNo: 'O1',
        openid: 'cust',
        source: 'menu',
        mode: 'takeout',
        fulfillment: 'pickup',
        status: 'completed',
        total: 1200,
        paidAmount: 1200,
        createdAt: Date.now(),
        items: [
          {
            lineId: 'p:s',
            productId: 'p',
            skuId: 's',
            name: '面包',
            qty: 1,
            price: 1200,
            reservedAt: 1,
            supportedFulfillments: ['pickup'],
            inventorySource: 'product',
          },
        ],
        ...internal,
      },
    });
  as('cust');
  const detail = (await call('order', { id: 'O1' })).data;
  const list = (await call('myOrders', {})).data;
  for (const o of [detail, list[0]]) {
    const keys = Object.keys(o);
    assert.deepEqual(
      keys.filter((k) => /By$/.test(k)),
      [],
      '没有 *By 字段',
    );
    for (const k of ['openid', ...Object.keys(internal).filter((k) => k !== 'financialLock')])
      assert.ok(!(k in o), k + ' 不给顾客');
    assert.equal(o.financialLock, true, '资金锁只给布尔值');
    assert.deepEqual(Object.keys(o.items[0]).sort(), ['lineId', 'name', 'price', 'productId', 'qty', 'skuId']);
    assert.ok(!JSON.stringify(o).includes('staff-openid'));
  }
  assert.equal(detail.status, 'completed');
  assert.equal(detail.paidAmount, 1200);
  as('boss');
  assert.equal((await call('adminOrder', { id: 'O1' })).data.completedBy, 'staff-openid', '店员后台照常');
});

test('P2-4：充值单只返回白名单字段（不含 openid）', async () => {
  as('boss');
  await call('login');
  await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE });
  await call('saveSettings', { settings: { rechargeOpen: true, topupTiers: [10000] } });
  as('cust');
  const t = (await call('createTopup', { amount: 10000, requestId: 'r1' })).data;
  assert.ok(!('openid' in t));
  assert.ok(t.id);
  const again = (await call('createTopup', { amount: 10000, requestId: 'r1' })).data;
  assert.ok(!('openid' in again));
  assert.equal(again.id, t.id);
  const c = (await call('confirmTopup', { id: t.id })).data;
  assert.ok(!('openid' in c));
  assert.ok(!('paymentId' in c));
});

test('P2-8/P3-1：店员/店主判断只在 lib/auth.js 实现一份；admin 不再自带订单形状副本；死代码已删', () => {
  const fs = require('fs');
  const path = require('path');
  const lib = path.join(__dirname, '../../cloudfunctions/api/lib');
  for (const f of fs.readdirSync(lib).filter((n) => n.endsWith('.js') && n !== 'auth.js')) {
    const src = fs.readFileSync(path.join(lib, f), 'utf8');
    assert.doesNotMatch(
      src,
      /(async\s+)?function\s+(requireAdmin|requireOwner|isOwnerOperator)\s*\(/,
      f + ' 不再自写权限判断',
    );
    if (f !== 'order-model.js')
      assert.doesNotMatch(src, /(const|function)\s+(fulfillmentOf|sourceOf)\s*[=(]/, f + ' 订单形状只在 order-model');
  }
  const admin = require('../../cloudfunctions/api/lib/admin');
  assert.equal(admin.readyOrder, undefined);
  assert.equal(admin.refundOrder, undefined);
  const finance = require('../../cloudfunctions/api/lib/finance');
  const auth = require('../../cloudfunctions/api/lib/auth');
  assert.equal(finance.requireAdmin, auth.requireAdmin);
  assert.equal(finance.requireOwner, auth.requireOwner);
});

test('P2-8：admin 对旧单 local 别名与 mode 回退的判断与 order-model 一致', async () => {
  as('boss');
  await call('login');
  await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE });
  // 只有 mode=takeout、没有 fulfillment/type 的旧单按 order-model 回退为到店自取：可以出餐交付；此前 admin 自带的副本判成未知方式而拒绝。
  await db()
    .collection('orders')
    .doc('L1')
    .set({
      data: {
        orderNo: 'L1',
        openid: 'c',
        mode: 'takeout',
        status: 'paid',
        total: 100,
        paidAmount: 100,
        items: [],
        createdAt: Date.now(),
      },
    });
  const r = await call('serveOrder', { id: 'L1' });
  assert.equal(r.ok, true, JSON.stringify(r));
  // type=local（跑腿别名）不是到店单，仍然拒绝。
  await db()
    .collection('orders')
    .doc('L2')
    .set({
      data: { orderNo: 'L2', openid: 'c', type: 'local', status: 'paid', total: 100, items: [], createdAt: Date.now() },
    });
  assert.equal((await call('serveOrder', { id: 'L2' })).ok, false);
});

test('P3-2：quoteToken 是服务端密钥 HMAC：改签发时间、换顾客、换密钥都失效', async () => {
  const orders = require('../../cloudfunctions/api/lib/orders');
  const common = require('../../cloudfunctions/api/lib/common');
  common.resetSecretCache();
  await db()
    .collection('products')
    .doc('p')
    .set({
      data: { name: '卷', onSale: true, pickup: true, skus: [{ id: 's', name: '单个', price: 1200, stock: 9 }] },
    });
  const sel = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  };
  const { quoteToken } = await orders.checkoutQuote('alice', sel);
  const [head, sig] = quoteToken.split('.');
  assert.match(sig, /^[0-9a-f]{64}$/);
  assert.ok(mock.__store().settings.secret.quoteSecret, '密钥存 settings/secret');
  const forged = Buffer.from(String(Number(Buffer.from(head, 'base64').toString()) + 1)).toString('base64') + '.' + sig;
  await assert.rejects(
    orders.createOrder('alice', { ...sel, quoteToken: forged }),
    (e) => e.code === 'QUOTE_CHANGED',
    '改签发时间',
  );
  await assert.rejects(orders.createOrder('bob', { ...sel, quoteToken }), (e) => e.code === 'QUOTE_CHANGED', '换顾客');
  // 评审5 P3-7：弱 QUOTE_SECRET 会被忽略，这里换成满足强度的值
  process.env.QUOTE_SECRET = 'Another-Strong-Quote-Secret-7f3K9qWz2';
  try {
    await assert.rejects(
      orders.createOrder('alice', { ...sel, quoteToken }),
      (e) => e.code === 'QUOTE_CHANGED',
      '换密钥',
    );
  } finally {
    delete process.env.QUOTE_SECRET;
  }
  assert.ok((await orders.createOrder('alice', { ...sel, quoteToken, requestId: 'ok1' }))._id, '原样提交可以下单');
});

test('P3-8：桌码用 crypto.randomInt 均匀取字符，不再 byte % 31', async () => {
  const src = require('fs').readFileSync(
    require('path').join(__dirname, '../../cloudfunctions/api/lib/catalog.js'),
    'utf8',
  );
  assert.doesNotMatch(src, /b % abc\.length/);
  as('boss');
  await call('login');
  await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE });
  const ids = new Set();
  for (let i = 0; i < 20; i++) ids.add((await call('saveTable', { table: { name: 'A' + i } })).data._id);
  assert.equal(ids.size, 20);
  for (const id of ids) assert.match(id, /^T[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{10}$/);
});

test('P3-9：自动确认收货单张失败不再静默吞掉，写 errors 记录，其余照常', async () => {
  const orders = require('../../cloudfunctions/api/lib/orders');
  const old = Date.now() - 11 * 24 * 3600e3;
  for (const id of ['S1', 'S2']) {
    await db()
      .collection('orders')
      .doc(id)
      .set({
        data: { orderNo: id, openid: 'c', status: 'shipped', shippedAt: old, total: 100, items: [], createdAt: old },
      });
  }
  mock.__state.getHook = (coll, id) =>
    coll === 'orders' && id === 'S1' ? Object.assign(new Error('network down'), { errCode: -1 }) : null;
  const r = await orders.expireJob({});
  mock.__state.getHook = null;
  assert.equal(r.autoCompleted, 1);
  assert.equal(mock.__store().orders.S2.status, 'completed');
  const rows = Object.values(mock.__store().errors || {}).filter((e) => e.scope === 'auto-complete');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].refId, 'S1');
  assert.match(rows[0].msg, /network down/);
});

// ---------- 评审3 P2-2：内部密钥缺失 / 不一致都留痕，后台首页逐条提醒 ----------
test('评审3 P2-2：api 有密钥、调用方没带或带错，写 internal-auth-alert（带来源云函数、不含密钥），首页逐条提醒', async () => {
  process.env.INTERNAL_KEY = KEY;
  as('');
  assert.equal((await call('__payNotify', { orderNo: 'O1', internalKey: 'wrong-key-value-999' })).code, 403);
  assert.equal((await call('__fulfillmentWorker', { internalKey: '' })).code, 403);
  assert.equal((await call('__payNotify', { orderNo: 'O1', internalKey: 'wrong-key-value-999' })).code, 403);
  const doc = mock.__store().counters['internal-auth-alert'];
  assert.equal(doc.sources.payNotify.reason, 'mismatch');
  assert.equal(doc.sources.payNotify.count, 2);
  assert.equal(doc.sources.fulfillmentWorker.reason, 'missing');
  assert.equal(doc.sources.fulfillmentWorker.count, 1);
  const raw = JSON.stringify(doc);
  assert.ok(!raw.includes(KEY) && !raw.includes('wrong-key-value-999'), '告警不含任何密钥内容');
  // 后台首页：店员、店主都看到逐条提醒（按来源各一条，新的在前）
  as('boss');
  await call('login');
  await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE });
  const d = (await call('dashboard')).data;
  assert.equal(d.internalKeyMissing, false, 'api 自己配了密钥');
  assert.deepEqual(d.internalAuthAlerts.map((a) => [a.source, a.reason]).sort(), [
    ['fulfillmentWorker', 'missing'],
    ['payNotify', 'mismatch'],
  ]);
  const pn = d.internalAuthAlerts.find((a) => a.source === 'payNotify');
  assert.match(pn.text, /payNotify 的 INTERNAL_KEY 与 api 不一致/);
  assert.match(pn.text, /累计 2 次/);
  assert.match(d.internalAuthAlerts.find((a) => a.source === 'fulfillmentWorker').text, /没带内部密钥/);
  // 正确密钥的调用不写告警；24 小时前的告警不再提醒
  as('');
  assert.equal((await call('__fulfillmentWorker', { internalKey: KEY })).ok, true);
  assert.equal(mock.__store().counters['internal-auth-alert'].sources.fulfillmentWorker.count, 1);
  const old = mock.__store().counters['internal-auth-alert'];
  for (const s of Object.values(old.sources)) s.at -= 25 * 3600e3;
  as('boss');
  assert.deepEqual((await call('dashboard')).data.internalAuthAlerts, []);
});

test('评审3 P2-2：正式环境 api 没配密钥也按来源记录（unconfigured），旧格式告警文档兼容', async () => {
  shop.MOCK_PAY = false;
  shop.MCH_ID = '1900000109';
  as('');
  await call('__labelPrinterBridge', { request: {} });
  const doc = mock.__store().counters['internal-auth-alert'];
  assert.equal(doc.sources.printBridge.reason, 'unconfigured');
  assert.equal(doc.reason, 'unconfigured');
  const auth = require('../../cloudfunctions/api/lib/auth');
  let list = await auth.internalAuthAlerts();
  assert.equal(list.length, 1);
  assert.match(list[0].text, /api 没配 INTERNAL_KEY，printBridge/);
  // 旧格式（只有顶层最近一次）
  await db()
    .collection('counters')
    .doc('internal-auth-alert')
    .set({ data: { at: Date.now(), action: '__logisticsNotify', reason: 'unconfigured' } });
  list = await auth.internalAuthAlerts();
  assert.deepEqual(
    list.map((a) => a.source),
    ['logisticsNotify'],
  );
  // 写告警失败不影响拒绝结果
  mock.__state.getHook = (coll, id) =>
    coll === 'counters' && id === 'internal-auth-alert' ? new Error('network') : null;
  assert.equal((await call('__payNotify', { orderNo: 'X' })).code, 403);
  assert.ok(
    errors.some((e) => /\[internal-auth\].*network/.test(e)),
    '写失败落 errors（logError 同时打日志）',
  );
});

test('评审3 P3-1：模拟环境没配密钥时，内部入口也要过模拟二次确认；未确认按正式环境拒绝、记告警、首页提醒', async () => {
  shop.MOCK_ENVS.push('shop-prod-7f3a');
  try {
    mock.__state.env = 'shop-prod-7f3a'; // 在 MOCK_ENVS 里，但环境 ID 不像测试环境，也没写 mockPayEnv
    as('');
    const r = await call('__fulfillmentWorker');
    assert.equal(r.code, 403);
    assert.equal(mock.__store().counters['internal-auth-alert'].sources.fulfillmentWorker.reason, 'unconfigured');
    as('boss');
    await call('login');
    await call('joinAdmin', { code: shop.ADMIN_INVITE_CODE });
    assert.equal((await call('dashboard')).data.internalKeyMissing, true);
    // 店主在 settings/secret 写 mockPayEnv=当前环境后放行
    await db()
      .collection('settings')
      .doc('secret')
      .update({ data: { mockPayEnv: 'shop-prod-7f3a' } });
    as('');
    assert.equal((await call('__fulfillmentWorker')).ok, true);
    as('boss');
    assert.equal((await call('dashboard')).data.internalKeyMissing, false);
  } finally {
    shop.MOCK_ENVS.splice(shop.MOCK_ENVS.indexOf('shop-prod-7f3a'), 1);
  }
});
