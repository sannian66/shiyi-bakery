// 评审4 P2-3 / P3-1 / P3-2：改单补款推送、通知文案按剩余商品与净实收、发送失败落库。
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./orders6-env');
const orders = E.lib('orders'),
  finance = E.lib('finance'),
  changes = E.lib('changes'),
  notify = E.lib('notify'),
  admin = E.lib('admin');
const TEMPLATE = {
  id: 'TPL-CHANGE',
  fields: { character_string1: 'orderNo', amount2: 'amount', time3: 'deadline', thing4: 'tip' },
};

async function paidOrder(qty = 2) {
  const params = {
    source: 'menu',
    mode: 'takeout',
    fulfillment: 'pickup',
    items: [{ productId: 'p', skuId: 's', qty }],
  };
  const q = await orders.checkoutQuote('alice', params);
  const o = await orders.createOrder('alice', { ...params, quoteToken: q.quoteToken, requestId: 'r' + qty });
  await finance.payOrder('alice', { id: o._id });
  return o;
}
async function addOne(o, requestId = 'chg') {
  const params = { id: o._id, items: [{ productId: 'p', skuId: 's', qty: 3 }] };
  const preview = await changes.previewOrderChange('boss', params);
  const c = await changes.createOrderChange('boss', { ...params, quoteToken: preview.quoteToken, requestId });
  c.retry = () => changes.createOrderChange('boss', { ...params, quoteToken: preview.quoteToken, requestId });
  return c;
}
test.beforeEach(async () => {
  await E.reset();
  await E.put('users', 'alice', { role: 'customer' });
  await E.put('settings', 'shop', { shopName: '十一' });
  await E.put('products', 'p', {
    name: '卷',
    onSale: true,
    dinein: true,
    pickup: true,
    skus: [{ id: 's', name: '单个', price: 1200, stock: 30 }],
  });
});
test.afterEach(E.restore);

test('P2-3 补款单生成时给顾客推送补款提醒，改单记 sent；首页列出等顾客补款', async () => {
  E.shop.NOTIFY = { ...E.shop.NOTIFY, changePayment: TEMPLATE };
  assert.equal(notify.tmplIds().changePayment, 'TPL-CHANGE');
  const o = await paidOrder();
  const c = await addOne(o);
  assert.equal(c.status, 'awaiting_payment');
  assert.equal(c.notifyStatus, 'sent');
  const msg = E.mock.__state.msgCalls.find((m) => m.templateId === 'TPL-CHANGE');
  assert.ok(msg, '已推送');
  assert.equal(msg.touser, 'alice');
  assert.equal(msg.data.amount2.value, '12.00元');
  assert.match(msg.data.thing4.value, /^订单已修改，请在\d\d:\d\d前补款$/);
  assert.match(msg.page, new RegExp(o._id));
  // 同一请求号重试不重复推送
  const again = await c.retry();
  assert.equal(again._id, c._id);
  assert.equal(E.mock.__state.msgCalls.filter((m) => m.templateId === 'TPL-CHANGE').length, 1);
  const d = await admin.dashboard();
  assert.equal(d.awaitingChangePayments.length, 1);
  assert.equal(d.awaitingChangePayments[0].notified, true);
  assert.equal(d.awaitingChangePayments[0].difference, 1200);
  // 顾客订单页能看到待补款与推送状态
  const view = await orders.orderDetail('alice', { id: o._id });
  assert.equal(view.pendingChange.status, 'awaiting_payment');
});

test('P2-3 未配置模板降级：不推送、记 skipped，首页注明未能推送；推送失败记 failed 并写 errors', async () => {
  E.shop.NOTIFY = { ...E.shop.NOTIFY, changePayment: { id: '', fields: {} } };
  const o = await paidOrder();
  const c = await addOne(o);
  assert.equal(c.notifyStatus, 'skipped');
  assert.equal(E.mock.__state.msgCalls.length, 0);
  const d = await admin.dashboard();
  assert.equal(d.awaitingChangePayments[0].notified, false);
  // 超时后不再列出
  E.env.clock += 16 * 60e3;
  assert.equal((await changes.awaitingChangePayments()).length, 0);

  E.env.clock -= 16 * 60e3;
  await changes.cancelOrderChange('boss', { id: c._id });
  E.shop.NOTIFY = { ...E.shop.NOTIFY, changePayment: TEMPLATE };
  E.mock.__state.msgFail = true;
  const c2 = await addOne(o, 'chg2');
  assert.equal(c2.notifyStatus, 'failed');
  assert.match(c2.notifyError, /43101/);
  assert.equal(c2.status, 'awaiting_payment', '通知失败不影响改单');
  assert.ok(
    E.all('errors').some((e) => e.scope === 'notify' && e.refId === c2._id && e.action === 'notify:changePayment'),
  );
});

test('P2-3 notify.deliver 结果：无 openid 跳过、微信返回 errCode 记失败', async () => {
  E.shop.NOTIFY = { ...E.shop.NOTIFY, changePayment: TEMPLATE };
  assert.deepEqual(await notify.deliver('changePayment', { orderNo: 'x', items: [] }), { skipped: 'no_openid' });
  const v = notify.valuesOf(
    'changePayment',
    { orderNo: 'n', items: [{ name: '卷', qty: 1 }], total: 100, changeDifference: 250 },
    { shopName: '十一' },
  );
  assert.equal(v.amount, '2.50元');
  assert.equal(v.deadline, '');
  assert.match(v.tip, /到订单页补款/);
});

test('P3-1 通知商品件数只算剩余、首行跳过已全退；金额取净实收', () => {
  const o = {
    orderNo: 'n1',
    items: [
      { name: '已退的蛋糕', qty: 2, refundedQty: 2 },
      { name: '海盐卷', qty: 3, refundedQty: 1 },
    ],
    total: 3000,
    paidAmount: 3200,
    refundAmount: 1200,
    address: E.address,
  };
  const v = notify.valuesOf('ready', { ...o, source: 'menu', fulfillment: 'pickup' }, { shopName: '十一' });
  assert.equal(v.items, '海盐卷等2件');
  assert.equal(v.amount, '20.00元');
  const legacy = notify.valuesOf(
    'shipped',
    { orderNo: 'n2', items: [{ name: '卷', qty: 1 }], total: 1500, fulfillment: 'express' },
    { shopName: '十一' },
  );
  assert.equal(legacy.items, '卷');
  assert.equal(legacy.amount, '15.00元');
  const allRefunded = notify.valuesOf(
    'ready',
    { orderNo: 'n3', items: [{ name: '卷', qty: 2, refundedQty: 2 }], total: 100, refundAmount: 100 },
    { shopName: '十一' },
  );
  assert.equal(allRefunded.items, '卷等2件');
  assert.equal(allRefunded.amount, '0.00元');
  assert.equal(notify.valuesOf('ready', { orderNo: 'n4', items: [], total: 0 }, { shopName: '十一' }).items, '-');
});

test('P3-2 订阅通知失败（非 43101）写 errors 并在订单记 notifyIssue，后台详情可见；再次成功清除；43101 不记', async () => {
  E.shop.NOTIFY = { ...E.shop.NOTIFY, ready: { id: 'TPL-READY', fields: { character_string1: 'orderNo' } } };
  const o = await paidOrder();
  const api = E.mock.cloud ? E.mock.cloud.openapi.subscribeMessage : require('wx-server-sdk').openapi.subscribeMessage;
  const realSend = api.send;
  try {
    api.send = async () => {
      throw Object.assign(new Error('invalid template id'), { errCode: 40037 });
    };
    assert.equal(await notify.send('ready', { ...o, openid: 'alice' }), false);
    assert.ok(
      E.all('errors').some(
        (e) => e.scope === 'notify' && e.refId === o._id && e.action === 'notify:ready' && e.code === '40037',
      ),
    );
    const detail = await admin.adminOrder({ id: o._id });
    assert.equal(detail.notifyIssue.kind, 'ready');
    assert.equal(detail.notifyIssue.code, '40037');
    // 微信返回 errCode（不抛）同样落库
    api.send = async () => ({ errCode: 47003, errMsg: 'argument invalid' });
    assert.equal(await notify.send('ready', { ...o, openid: 'alice' }), false);
    assert.equal((await E.read('orders', o._id)).notifyIssue.code, '47003');
    api.send = realSend;
    assert.equal(await notify.send('ready', { ...(await E.read('orders', o._id)), openid: 'alice' }), true);
    assert.equal((await E.read('orders', o._id)).notifyIssue, null);
    const before = E.all('errors').length;
    E.mock.__state.msgFail = true;
    assert.equal(await notify.send('ready', { ...o, openid: 'alice' }), false);
    assert.equal(E.all('errors').length, before, '43101 顾客未授权属正常，不记');
    // 无 _id 的单只记 errors，不写订单
    E.mock.__state.msgFail = false;
    api.send = async () => {
      throw Object.assign(new Error('x'), { errCode: 500 });
    };
    assert.equal(
      await notify.send('ready', { orderNo: 'NO-ID', openid: 'alice', items: [{ name: '卷', qty: 1 }], total: 1 }),
      false,
    );
    assert.ok(E.all('errors').some((e) => e.refId === 'NO-ID'));
  } finally {
    api.send = realSend;
  }
});

test('P3-3 补款入账后改单生效失败：不抛给顾客/回调，记 commitError 退避，维护重试后生效', async () => {
  const o = await paidOrder();
  const c = await addOne(o, 'chg-p33');
  assert.equal(c.status, 'awaiting_payment');
  E.mock.__state.getHook = (coll) => (coll === 'users' ? new Error('db busy') : null);
  await changes.payChange('alice', { id: c._id }); // 修复前这里抛 db busy
  E.mock.__state.getHook = null;
  const doc = await E.read('order_changes', c._id);
  assert.equal(doc.status, 'paid', '钱已入账');
  assert.match(doc.commitError, /db busy/);
  assert.equal(doc.commitFails, 1);
  assert.equal((await E.read('orders', o._id)).pendingChangeId, c._id, '仍锁单待生效');
  // 顾客再次确认（verifyPayment 已付分支）同样不抛
  E.mock.__state.getHook = (coll) => (coll === 'users' ? new Error('db busy') : null);
  await finance.verifyPayment(c.paymentId);
  E.mock.__state.getHook = null;
  assert.equal((await E.read('order_changes', c._id)).commitFails, 2);
  E.env.clock += 3 * 3600e3;
  await changes.maintenance({ deadline: Date.now() + 30e3 });
  assert.equal((await E.read('order_changes', c._id)).status, 'applied');
  const after = await E.read('orders', o._id);
  assert.equal(after.pendingChangeId, '');
  assert.equal(after.items[0].qty, 3);
});
