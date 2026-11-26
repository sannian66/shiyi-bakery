// 资金与权限加固回归：改单运费、首位店主开店码、顾客侧字段、内部入口、退款阈值、读库异常、定时预算、分批对账。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const load = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === './fulfillment' && parent && /lib\/orders\.js$/.test(parent.filename))
    return { providerReady: async () => ({ ready: true }) };
  return load.call(this, req, parent, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const common = require('../../cloudfunctions/api/lib/common');
const orders = require('../../cloudfunctions/api/lib/orders');
// 顾客流程：先取结算报价拿 quoteToken 再下单（O9/M5）
const place = async (openid, p) =>
  orders.createOrder(openid, { ...p, quoteToken: (await orders.checkoutQuote(openid, p)).quoteToken });
const finance = require('../../cloudfunctions/api/lib/finance');
const changes = require('../../cloudfunctions/api/lib/changes');
const rawCreateChange = changes.createOrderChange; // O14：改单必须带预览报价凭证，测试按前端流程先预览再提交
const previewToken = async (op, p) => (await changes.previewOrderChange(op, p).catch(() => ({}))).quoteToken || '';
changes.createOrderChange = async (op, p = {}) =>
  rawCreateChange(op, p.quoteToken !== undefined ? p : { ...p, quoteToken: await previewToken(op, p) });
const catalog = require('../../cloudfunctions/api/lib/catalog');
const api = require('../../cloudfunctions/api');
const { C } = common;
const store = () => mock.__store();
async function put(coll, id, data) {
  await C(coll).doc(id).set({ data });
}
const addr = {
  name: '小明',
  phone: '13800000000',
  province: '浙江省',
  city: '杭州市',
  district: '西湖区',
  detail: '某路1号',
  lat: 30.001,
  lng: 120.001,
};
async function setup() {
  mock.__reset();
  shop.MCH_ID = '';
  shop.MOCK_PAY = true;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('users', 'alice', { role: 'customer' });
  await put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    delivery: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 300 }],
  });
  await put('settings', 'shop', {
    latitude: 30,
    longitude: 120,
    deliveryTiers: [{ maxM: 5000, fee: 500 }],
    deliveryMaxM: 5000,
    rechargeOpen: true,
    topupTiers: [10000],
  });
}
const pickup = (qty = 1) =>
  place('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
  });
test.beforeEach(setup);

test('M4：退过运费后只改备注，差价为0且不清零已退运费', async () => {
  const o = await place('alice', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'courier',
    address: addr,
    items: [{ productId: 'p', skuId: 's', qty: 2 }],
  });
  assert.equal(o.shippingFee, 500);
  await finance.payOrder('alice', { id: o._id });
  await finance.refundOrder('boss', { id: o._id, items: [], shippingAmount: 500, requestId: 'fee' });
  const preview = await changes.previewOrderChange('boss', { id: o._id, remark: '不要辣' });
  assert.equal(preview.difference, 0, '已退的运费不再向顾客收取');
  assert.equal(preview.shippingWaived, 500);
  const c = await changes.createOrderChange('boss', { id: o._id, remark: '不要辣', quoteToken: preview.quoteToken });
  assert.equal(c.status, 'applied');
  const cur = store().orders[o._id];
  assert.equal(cur.shippingRefundedAmount, 500);
  assert.equal(cur.remark, '不要辣');
  assert.equal(
    cur.paidAmount - cur.refundAmount,
    cur.total - cur.shippingRefundedAmount,
    '净实收与免收运费后的应收一致',
  );
  await assert.rejects(
    finance.refundOrder('boss', { id: o._id, items: [], shippingAmount: 1 }),
    /超过可退运费/,
    '已退运费不能再退一次',
  );
  // 加量：只补商品差价
  const more = await changes.previewOrderChange('boss', { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 3 }] });
  assert.equal(more.difference, 1200);
});

test('M6：无默认邀请码；首位店主必须用 settings/secret 的一次性开店码，用后作废', async () => {
  const saved = { invite: shop.ADMIN_INVITE_CODE, env: process.env.ADMIN_BOOTSTRAP_CODE };
  shop.ADMIN_INVITE_CODE = '';
  delete process.env.ADMIN_BOOTSTRAP_CODE;
  try {
    mock.__reset();
    const join = (who, code) => {
      mock.__state.openid = who;
      return api.main({ action: 'joinAdmin', code, nickname: who });
    };
    assert.equal((await join('a', '')).ok, false);
    assert.equal((await join('a', 'YZC32FYR')).ok, false, '旧源码默认码失效');
    await put('settings', 'secret', { bootstrapCode: 'OPEN-SHOP-9271' });
    assert.equal((await join('a', 'wrong-code')).ok, false);
    assert.equal((await join('boss', 'OPEN-SHOP-9271')).ok, true);
    assert.equal(store().users.boss.owner, true);
    assert.equal(store().settings.secret.bootstrapCode, '');
    assert.equal(store().settings.secret.bootstrapUsedBy, 'boss');
    assert.equal((await join('b', 'OPEN-SHOP-9271')).ok, false, '开店码只能用一次');
    assert.equal((await join('c', '')).ok, false, '没设置邀请码时谁也不能加入');
    mock.__state.openid = 'boss';
    assert.equal(
      (await api.main({ action: 'dashboard' })).data.weakInviteCode,
      false,
      '一次性邀请码：没有可用码是正常状态，不提醒',
    );
    const code = (await api.main({ action: 'setInviteCode', random: true })).data.code;
    assert.equal((await join('c', code)).ok, true);
    assert.equal(store().users.c.owner, false);
    // 云函数环境变量开店码：仅在还没有任何店员、且未用过开店码时有效
    mock.__reset();
    process.env.ADMIN_BOOTSTRAP_CODE = 'ENV-OPEN-5521';
    assert.equal((await join('x', 'ENV-OPEN-5521')).ok, true);
    assert.equal(store().users.x.owner, true);
    assert.equal((await join('y', 'ENV-OPEN-5521')).ok, false);
  } finally {
    shop.ADMIN_INVITE_CODE = saved.invite;
    if (saved.env === undefined) delete process.env.ADMIN_BOOTSTRAP_CODE;
    else process.env.ADMIN_BOOTSTRAP_CODE = saved.env;
  }
});

test('M7：顾客侧钱包流水、订单退款记录和订单详情不返回店员 openid', async () => {
  await finance.adjustBalance('boss', { openid: 'alice', delta: 5000, reason: '补偿', requestId: 'adj' });
  const w = await finance.wallet('alice');
  assert.equal(w.ledger.length, 1);
  assert.equal(w.ledger[0].walletDelta, 5000);
  assert.equal(w.ledger[0].note, '补偿');
  assert.ok(!JSON.stringify(w).includes('boss'));
  const o = await pickup(2);
  await finance.payOrder('alice', { id: o._id });
  store().orders[o._id].verificationBy = 'staff';
  store().orders[o._id].preparingBy = 'staff';
  await finance.refundOrder('staff', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 1 }], reason: '少一个' });
  const detail = await orders.orderDetail('alice', { id: o._id });
  assert.equal(detail.refunds.length, 1);
  assert.equal(detail.refunds[0].reason, '少一个');
  assert.equal(detail.refunds[0].amount, 1200);
  const text = JSON.stringify(detail);
  for (const leak of ['"operator"', '"verificationBy"', '"preparingBy"', 'allocations', 'refundNo', 'staff'])
    assert.ok(!text.includes(leak), leak);
});

test('M8：定时维护只接受 wx_trigger（大写 Timer 另允许开发者工具），无来源或伪造来源拒绝', async () => {
  mock.__state.openid = '';
  for (const source of ['', 'wx_client', 'wx_http', 'wx_unauth']) {
    mock.__state.source = source;
    for (const Type of ['Timer', 'timer']) assert.equal((await api.main({ Type })).ok, false, source + Type);
  }
  assert.equal(store().counters && store().counters.timer, undefined);
  mock.__state.source = 'wx_devtools';
  assert.equal((await api.main({ Type: 'timer' })).ok, false);
  assert.equal((await api.main({ Type: 'Timer' })).cancelled, 0);
  mock.__state.source = 'wx_trigger,scf';
  assert.equal((await api.main({ Type: 'timer' })).cancelled, 0);
});

test('M8：fulfillmentWorker 与 api 同一来源规则，大写 Timer 也要校验 SOURCE', async () => {
  const worker = require('../../cloudfunctions/fulfillmentWorker');
  mock.__state.openid = '';
  mock.__state.functionHandler = async () => ({ result: { ok: true, data: { processed: 0 } } });
  const calls = () =>
    mock.__state.functionCalls.filter((c) => c.data && c.data.action === '__fulfillmentWorker').length;
  for (const source of ['', 'wx_client', 'wx_http', 'wx_unauth', 'wx_function']) {
    mock.__state.source = source;
    for (const Type of ['Timer', 'timer']) assert.equal((await worker.main({ Type })).ok, false, source + Type);
  }
  assert.equal(calls(), 0, '伪造来源不能驱动运单续跑');
  mock.__state.source = 'wx_devtools';
  assert.equal((await worker.main({ Type: 'timer' })).ok, false);
  assert.equal((await worker.main({ Type: 'Timer' })).ok, true);
  mock.__state.source = 'wx_trigger,scf';
  assert.equal((await worker.main({ Type: 'timer' })).ok, true);
  mock.__state.openid = 'alice';
  mock.__state.source = 'wx_trigger';
  assert.equal((await worker.main({ Type: 'Timer' })).ok, false, '带 OPENID 的调用即使来源可信也拒绝');
  assert.equal(calls(), 2);
});

test('M9：店员单笔退款超过阈值需店主，阈值为0时保持旧行为', async () => {
  shop.UNPAID_ORDER_LIMIT = 0;
  shop.MAX_QTY_PER_SKU = 0; // 批量造数据，不测下单上限（P1-1 另有用例）
  const o = await pickup(20);
  await finance.payOrder('alice', { id: o._id });
  await assert.rejects(
    finance.refundOrder('staff', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 17 }] }),
    /需要店主/,
  );
  assert.equal(store().orders[o._id].financialLock, undefined, '被拒的退款不留下锁');
  const small = await finance.refundOrder('staff', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 2 }] });
  assert.equal(small.status, 'success');
  const big = await finance.refundOrder('boss', { id: o._id, items: [{ lineId: o.items[0].lineId, qty: 17 }] });
  assert.equal(big.status, 'success');
  const limit = shop.STAFF_REFUND_LIMIT;
  try {
    shop.STAFF_REFUND_LIMIT = 0;
    const o2 = await pickup(20);
    await finance.payOrder('alice', { id: o2._id });
    assert.equal((await finance.refundOrder('staff', { id: o2._id })).status, 'success');
  } finally {
    shop.STAFF_REFUND_LIMIT = limit;
  }
  // 改单退差价同样受限
  const o3 = await pickup(20);
  await finance.payOrder('alice', { id: o3._id });
  await assert.rejects(
    changes.createOrderChange('staff', { id: o3._id, items: [{ productId: 'p', skuId: 's', qty: 1 }] }),
    /需要店主/,
  );
  assert.equal(store().orders[o3._id].pendingChangeId, undefined);
});

test('C12：读库只把「不存在」当 null，网络异常抛出且不覆盖用户档案', async () => {
  assert.equal(await common.getDoc('orders', 'nope'), null);
  const netErr = Object.assign(new Error('request timeout'), { errCode: -501001 });
  mock.__state.getHook = (coll, id) => (coll === 'orders' && id === 'x' ? netErr : null);
  await assert.rejects(common.getDoc('orders', 'x'), /timeout/);
  assert.equal(common.isNotFound(new Error('document.get:fail cannot find document with _id x')), true);
  assert.equal(common.isNotFound({ errCode: -502005, message: 'collection not exists' }), true);
  assert.equal(common.isNotFound(netErr), false);
  // 余额付款时事务内读用户失败：整单失败，用户的店员身份和余额都不被改写
  await finance.adjustBalance('boss', { openid: 'staff', delta: 5000, reason: '店员测试余额', requestId: 'adj' });
  const before = JSON.parse(JSON.stringify(store().users.staff));
  const o = await place('staff', {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty: 1 }],
  });
  mock.__state.getHook = (coll, id) => (coll === 'users' && id === 'staff' ? netErr : null);
  await assert.rejects(finance.payOrder('staff', { id: o._id, method: 'balance' }));
  mock.__state.getHook = null;
  assert.deepEqual(store().users.staff, before);
  assert.equal(store().payments[o._id].status, 'unpaid');
  // 钱包写入只改钱包字段，不整文档覆盖
  store().users.staff.role = 'admin';
  store().users.staff.nickname = '小王';
  await finance.payOrder('staff', { id: o._id, method: 'balance' });
  assert.equal(store().users.staff.role, 'admin');
  assert.equal(store().users.staff.nickname, '小王');
  assert.equal(store().users.staff.balance, 3800);
});

test('C12：履约、标签、后台、商品的事务读统一用 common.txGet，网络异常让事务失败而不是当成不存在', async () => {
  // 结构约束（.get().catch(() => ({}))、catch 一律 return null）改由 ESLint 规则拦截，见 lint-rules.test.js（评审4-code P3-1）。
  const netErr = Object.assign(new Error('request timeout'), { errCode: -501001 });
  // 店员邀请码：读用户档案超时，不能被当成新用户、也不能记一次输错
  await put('settings', 'secret', { inviteCode: 'GOODCODE' });
  mock.__state.getHook = (coll, id) => (coll === 'users' && id === 'newbie' ? netErr : null);
  await assert.rejects(require('../../cloudfunctions/api/lib/admin').joinAdmin('newbie', { code: 'WRONG' }), /timeout/);
  mock.__state.getHook = null;
  assert.equal(store().users.newbie, undefined, '读失败不写入输错次数');
  // 每日补货：事务内读商品超时，整批报错，库存不被改写
  store().products.p.skus[0].dailyStock = 50;
  store().products.p.skus[0].stock = 7;
  mock.__state.getHook = (coll, id) => (coll === 'products' && id === 'p' ? netErr : null);
  await assert.rejects(catalog.restock(), /timeout/);
  mock.__state.getHook = null;
  assert.equal(store().products.p.skus[0].stock, 7);
  assert.equal((await catalog.restock()).skus, 1);
  assert.equal(store().products.p.skus[0].stock, 50);
});

test('C19/O11：定时任务50秒预算，超时的子任务跳过并在下一轮优先，单个子任务出错不影响其他', async () => {
  const real = {
    now: Date.now,
    changes: changes.maintenance,
    expire: orders.expireJob,
    restock: catalog.autoRestock,
    finance: finance.maintenance,
  };
  let t = 1800000000000;
  Date.now = () => t;
  const calls = [];
  changes.maintenance = async () => {
    calls.push('changes');
    t += 47e3;
    return { changesCancelled: 0 };
  };
  orders.expireJob = async () => {
    calls.push('expire');
    return { cancelled: 0, autoCompleted: 0 };
  };
  catalog.autoRestock = async () => {
    calls.push('restock');
    throw new Error('restock boom');
  };
  finance.maintenance = async () => {
    calls.push('finance');
    return { refundsChecked: 0 };
  };
  mock.__state.openid = '';
  mock.__state.source = 'wx_trigger';
  try {
    const r1 = await api.main({ Type: 'timer' });
    assert.deepEqual(calls, ['changes']);
    assert.deepEqual(
      Object.keys(r1.tasks)
        .filter((k) => r1.tasks[k].skipped)
        .sort(),
      ['alerts', 'expire', 'finance', 'labels', 'restock'],
    );
    assert.deepEqual(store().counters['maintenance-state'].skipped, [
      'expire',
      'restock',
      'finance',
      'alerts',
      'labels',
    ]);
    calls.length = 0;
    changes.maintenance = async () => {
      calls.push('changes');
      return {};
    };
    const r2 = await api.main({ Type: 'timer' });
    assert.deepEqual(calls, ['expire', 'restock', 'finance', 'changes'], '上一轮没轮到的先做，补货仍在超时取消之后');
    assert.equal(r2.tasks.restock.ok, false);
    assert.match(r2.tasks.restock.error, /restock boom/);
    assert.equal(r2.tasks.finance.ok, true);
    assert.equal(r2.tasks.changes.ok, true);
    assert.deepEqual(store().counters['maintenance-state'].skipped, []);
  } finally {
    Date.now = real.now;
    changes.maintenance = real.changes;
    orders.expireJob = real.expire;
    catalog.autoRestock = real.restock;
    finance.maintenance = real.finance;
  }
});

test('C19：超时取消在预算耗尽时停止，未处理的单留给下一轮', async () => {
  shop.UNPAID_ORDER_LIMIT = 0;
  shop.MAX_QTY_PER_SKU = 0; // 批量造数据，不测下单上限（P1-1 另有用例）
  shop.MCH_ID = 'merchant';
  shop.MOCK_PAY = false;
  try {
    const list = [];
    for (let i = 0; i < 5; i++) {
      const o = await pickup();
      store().orders[o._id].expireAt = Date.now() - 1000 + i;
      list.push(o._id);
    }
    const realNow = Date.now;
    let t = realNow();
    Date.now = () => (t += 1000);
    let r;
    try {
      r = await finance.expireUnpaidOrders({ deadline: t + 2500 });
    } finally {
      Date.now = realNow;
    }
    assert.ok(r.cancelled >= 1 && r.cancelled < 5, '只处理了一部分：' + r.cancelled);
    await finance.expireUnpaidOrders();
    assert.ok(list.every((id) => store().orders[id].status === 'cancelled'));
  } finally {
    shop.MCH_ID = '';
    shop.MOCK_PAY = true;
  }
});

test('C18：每日余额对账按游标分批，可跨多次定时续跑，最终发现差异', async () => {
  for (let i = 0; i < 130; i++) {
    const id = 'u' + String(i).padStart(3, '0');
    await put('users', id, { balance: i === 77 ? 2 : 1, walletVersion: 1 });
    await put('ledger', 'l' + i, { openid: id, walletDelta: 1, createdAt: i, type: 'adjustment' });
  }
  // 每次读会员都「花掉」10秒：15秒预算只够处理第一批
  const db = mock.database(),
    realCollection = db.collection,
    realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  db.collection = (name) => {
    const q = realCollection(name);
    if (name !== 'users') return q;
    const wrap = (query) => ({
      ...query,
      where: (w) => wrap(query.where(w)),
      orderBy: (...a) => wrap(query.orderBy(...a)),
      limit: (n) => wrap(query.limit(n)),
      get: async () => {
        t += 10e3;
        return query.get();
      },
    });
    return wrap(q);
  };
  let first;
  try {
    first = await finance.walletReconcile('', {}, { deadline: t + 15e3 });
  } finally {
    Date.now = realNow;
    db.collection = realCollection;
  }
  assert.equal(first.done, false, '一次没做完');
  assert.equal(first.checked, 50);
  const progress = store().counters['wallet-reconcile'];
  assert.ok(progress.cursor, '游标已保存');
  for (let i = 0; i < 5 && !store().counters['wallet-reconcile'].done; i++) await finance.maintenance();
  const done = store().counters['wallet-reconcile'];
  assert.equal(done.done, true);
  assert.equal(done.checked, 133);
  assert.deepEqual(
    done.differences.map((d) => d.openid),
    ['u077'],
  );
  // 当天已完成后不再重复整轮；店主手动核对会重新开始
  const at = done.at;
  await finance.maintenance();
  assert.equal(store().counters['wallet-reconcile'].at, at);
  const manual = await finance.walletReconcile('boss');
  assert.equal(manual.done, true);
  assert.equal(manual.checked, 133);
  assert.equal(manual.differences.length, 1);
  await assert.rejects(finance.walletReconcile('staff'), /只有店主/);
});
