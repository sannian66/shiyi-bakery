// 评审4 P2-1：后台「团购邮寄」开关（mailOpen）在报价与下单都生效，下单事务内再查一次；已下的单不受影响。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./orders6-env');
const orders = E.lib('orders'),
  rules = E.lib('rules');

const group = (allowed = ['express', 'pickup']) =>
  E.put('groups', 'g', {
    title: '周末团',
    startAt: E.env.clock - 1e3,
    endAt: E.env.clock + 86400e3,
    allowedFulfillments: allowed,
    pickupStartAt: E.env.clock,
    pickupEndAt: E.env.clock + 86400e3,
    items: [{ productId: 'p', skuId: 's', name: '卷', skuName: '单个', price: 1000, stock: 10, sold: 0 }],
    joined: 0,
  });
const params = (f = 'express') => ({
  source: 'group',
  mode: 'takeout',
  fulfillment: f,
  groupId: 'g',
  items: [{ productId: 'p', skuId: 's', qty: 1 }],
  ...(f === 'express' ? { address: E.address } : {}),
});
test.beforeEach(E.reset);
test.afterEach(E.restore);

test('P2-1 mailOpen=false：团购快递报价不可选、下单拒绝；团购自取不受影响', async () => {
  await E.put('settings', 'shop', { mailOpen: false });
  await group();
  const q = await orders.checkoutQuote('alice', params());
  assert.equal(q.available, false);
  assert.equal(q.quoteToken, '');
  assert.match(q.reason, /团购邮寄暂停/);
  assert.equal(q.options.find((o) => o.fulfillment === 'express').available, false);
  assert.equal(q.recommendedFulfillment, 'pickup');
  await assert.rejects(
    orders.createOrder('alice', { ...params(), quoteToken: 'x.y', requestId: 'r1' }),
    /团购邮寄暂停/,
  );
  const qp = await orders.checkoutQuote('alice', params('pickup'));
  assert.equal(qp.available, true);
  const o = await orders.createOrder('alice', { ...params('pickup'), quoteToken: qp.quoteToken, requestId: 'r2' });
  assert.equal(o.status, 'unpaid');
});

test('P2-1 报价后店主关邮寄：下单事务内重读开关并拒绝，不扣库存', async () => {
  await E.put('settings', 'shop', { mailOpen: true });
  await group();
  const q = await orders.checkoutQuote('alice', params());
  assert.equal(q.available, true);
  // 事务外第一次读 settings/shop（getSettings）仍是开；读完、下单事务开始之前店主关掉（云数据库事务按开始时的快照读，
  // 所以“关”要发生在事务开始前才能被事务内重读看到；mock 默认乐观快照隔离，评审4-code P2-2）。
  Object.assign(E.mock.__state, { txMode: 'optimistic', txYield: true, txRetries: 2 }); // 依赖快照语义（SHIYI_TX=serial 对照时也按乐观跑）
  let outer = 0;
  let inner = 0;
  E.mock.__state.getHook = (coll, id, { inTx } = {}) => {
    if (coll !== 'settings' || id !== 'shop') return null;
    if (inTx) inner++;
    else if (++outer === 1) Promise.resolve().then(() => (E.mock.__store().settings.shop.mailOpen = false));
    return null;
  };
  await assert.rejects(
    orders.createOrder('alice', { ...params(), quoteToken: q.quoteToken, requestId: 'r1' }),
    /团购邮寄暂停/,
  );
  assert.equal(outer >= 1, true);
  assert.equal(inner >= 1, true, '拒绝来自事务内重读');
  assert.equal((await E.read('groups', 'g')).items[0].sold, 0);
  assert.equal(E.all('orders').length, 0);
});

test('P2-1 已下的团购邮寄单不受开关影响：同一请求号重试仍返回原单', async () => {
  await E.put('settings', 'shop', { mailOpen: true });
  await group();
  const q = await orders.checkoutQuote('alice', params());
  const o = await orders.createOrder('alice', { ...params(), quoteToken: q.quoteToken, requestId: 'r1' });
  await E.put('settings', 'shop', { mailOpen: false });
  const again = await orders.createOrder('alice', { ...params(), quoteToken: q.quoteToken, requestId: 'r1' });
  assert.equal(again.orderNo, o.orderNo);
  assert.equal((await E.read('orders', o.orderNo)).status, 'unpaid');
});

test('P2-1 rules.orderingStatus：mailOpen 只约束团购快递', () => {
  const s = { mailOpen: false, temporarilyClosed: true, dineinOpen: false };
  assert.equal(rules.orderingStatus(s, { source: 'group', fulfillment: 'express' }).open, false);
  assert.equal(rules.orderingStatus(s, { source: 'group', fulfillment: 'pickup' }).open, true);
  assert.equal(rules.orderingStatus({ mailOpen: true }, { source: 'group', fulfillment: 'express' }).open, true);
  assert.equal(rules.orderingStatus({}, { source: 'group', fulfillment: 'express' }).open, true);
});
