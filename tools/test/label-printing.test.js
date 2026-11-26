// 内存SDK验证标签任务与授权；不会连接实际打印机或云端。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('module');
const mock = require('./mock-sdk');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  return request === 'wx-server-sdk' ? require.resolve('./mock-sdk') : originalResolve.call(this, request, ...args);
};
const labels = require('../../cloudfunctions/api/lib/label-printing');
const api = require('../../cloudfunctions/api');
const printBridge = require('../../cloudfunctions/printBridge');
const db = mock.database();
const originalNow = Date.now;
const originalContext = mock.getWXContext;
let clock;
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const put = (collection, id, data) => db.collection(collection).doc(id).set({ data });
const read = async (collection, id) => (await db.collection(collection).doc(id).get()).data;
const order = (extra = {}) => ({
  orderNo: '261117123456789012',
  status: 'paid',
  fulfillment: 'pickup',
  items: [
    { name: '海盐黄油卷', skuName: '小份', qty: 3, refundedQty: 1 },
    { name: '生吐司', skuName: '原味', qty: 1 },
  ],
  address: { name: 'do-not-export', phone: 'private-phone', detail: 'private-address' },
  remark: 'private-remark',
  ...extra,
});
const create = (device, requestId = 'request-0001', orderId = 'O1', openid = 'staff') =>
  labels.createLabelPrintJob(openid, { orderId, deviceId: device.deviceId, requestId });
const claim = (device) => labels.bridge({ action: 'claim', ...device });
const ack = (device, job, status = 'spooled') =>
  labels.bridge({ action: 'ack', ...device, jobId: job.id, leaseToken: job.leaseToken, status, error: '现场核对' });
async function pair(name = '店内标签机', ip = '127.0.0.1') {
  const p = await labels.createLabelPrinterPair('owner', { name });
  return { ...(await labels.bridge({ action: 'pair', code: p.code }, ip)), code: p.code };
}
test.beforeEach(async () => {
  mock.__reset();
  clock = 1800000000000;
  Date.now = () => clock;
  await put('users', 'owner', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'staff', { role: 'admin', createdAt: 2 });
  await put('users', 'customer', { role: 'customer' });
  await put('orders', 'O1', order());
  await put('settings', 'shop', { shopName: '十一的面包' });
});
test.afterEach(() => {
  Date.now = originalNow;
  mock.getWXContext = originalContext;
});

test('配对码限店主、5分钟过期且只能使用一次，客户端凭据仅存散列', async () => {
  await assert.rejects(labels.createLabelPrinterPair('staff', { name: '标签机' }), /店主/);
  const p = await labels.createLabelPrinterPair('owner', { name: '店内标签机' });
  assert.match(p.code, /^[A-F0-9]{8}$/);
  assert.equal(p.expiresAt, clock + 5 * 60e3);
  const device = await labels.bridge({ action: 'pair', code: p.code.toLowerCase() }, 'ip1');
  assert.ok(device.deviceId && device.token);
  const stored = await read('label_printers', device.deviceId);
  assert.equal(stored.tokenHash, hash(device.token));
  assert.equal(stored.token, undefined);
  await assert.rejects(labels.bridge({ action: 'pair', code: p.code }, 'ip1'), /已使用|无效/);
  clock += 11000;
  const expired = await labels.createLabelPrinterPair('owner', { name: '另一个' });
  clock += 5 * 60e3;
  await assert.rejects(labels.bridge({ action: 'pair', code: expired.code }, 'ip2'), /过期|无效/);
});

test('错误配对五次锁15分钟，成功配对也不能绕过锁定；店主重新生成配对码后旧失败作废（P3-7）', async () => {
  const p = await labels.createLabelPrinterPair('owner', { name: '标签机' });
  for (let i = 0; i < 5; i++) await assert.rejects(labels.bridge({ action: 'pair', code: 'invalid' }, 'same-ip'));
  await assert.rejects(labels.bridge({ action: 'pair', code: p.code }, 'same-ip'), /15分钟/);
  const device = await labels.bridge({ action: 'pair', code: p.code }, 'other-ip');
  assert.ok(device.token);
  // 网关 IP 被别人锁住时：店主重新生成配对码即可
  for (let i = 0; i < 5; i++) await assert.rejects(labels.bridge({ action: 'pair', code: 'invalid' }, 'same-ip'));
  clock += 11e3;
  const p2 = await labels.createLabelPrinterPair('owner', { name: '标签机2' });
  assert.ok((await labels.bridge({ action: 'pair', code: p2.code }, 'same-ip')).token);
});

test('配对限流计数文档数量有上限：大量不同 IP 只落在固定分桶里（P3-7）', async () => {
  for (let i = 0; i < 300; i++)
    await assert.rejects(labels.bridge({ action: 'pair', code: 'bad' }, '10.1.' + (i >> 8) + '.' + (i & 255)));
  const ids = Object.keys(mock.__store().counters || {}).filter((id) => id.startsWith('label-pair-ip-'));
  assert.ok(ids.length <= labels.LIMITER_SHARDS, '最多 ' + labels.LIMITER_SHARDS + ' 个');
});

test('读打印任务列表不写库；维护任务把超时租约落库为待核对（P3-15）', async () => {
  const device = await pair();
  const j = await create(device);
  await claim(device);
  clock += 5 * 60e3 + 1;
  const before = JSON.stringify(mock.__store().label_print_jobs);
  assert.equal((await labels.labelPrintJobs('staff', { orderId: 'O1' })).jobs[0].status, 'uncertain', '展示为待核对');
  assert.equal(JSON.stringify(mock.__store().label_print_jobs), before, '读接口没有改库');
  assert.equal((await labels.expireLeases()).expired, 1);
  assert.equal((await read('label_print_jobs', j.id)).status, 'uncertain');
});

test('打印快照逐件展开并扣成功退款数量，只含标签字段且不改变订单库存', async () => {
  const device = await pair(),
    beforeOrder = await read('orders', 'O1');
  await put('products', 'P1', { stock: 10 });
  const job = await create(device);
  assert.equal(job.labelCount, 3);
  const result = await claim(device),
    payload = result.job.payload;
  assert.deepEqual(payload.paper, { widthMm: 40, heightMm: 30 });
  assert.equal(payload.orderNo, beforeOrder.orderNo);
  assert.deepEqual(
    payload.labels.map((l) => [l.name, l.skuName, l.copyIndex, l.copyCount]),
    [
      ['海盐黄油卷', '小份', 1, 2],
      ['海盐黄油卷', '小份', 2, 2],
      ['生吐司', '原味', 1, 1],
    ],
  );
  assert.ok(!JSON.stringify(payload).includes('private-'));
  assert.ok(!JSON.stringify(payload).includes('do-not-export'));
  assert.deepEqual(await read('orders', 'O1'), beforeOrder);
  assert.equal((await read('products', 'P1')).stock, 10);
});

test('顾客不能读取或创建标签任务，设备凭据不对外返回', async () => {
  const device = await pair();
  await create(device);
  await assert.rejects(labels.labelPrintJobs('customer'), /权限/);
  await assert.rejects(create(device, 'customer-001', 'O1', 'customer'), /权限/);
  const result = await labels.labelPrintJobs('staff', { orderId: 'O1' });
  const text = JSON.stringify(result);
  assert.ok(!text.includes(device.token));
  assert.ok(!text.includes('tokenHash'));
  assert.ok(!text.includes('leaseToken'));
  assert.equal(result.devices[0].id, device.deviceId);
  await assert.rejects(claim({ deviceId: device.deviceId, token: 'wrong' }), /未配对|移除/);
});

test('同请求并发只创建一次，同订单不同请求或设备也不能重复排队', async () => {
  const device = await pair();
  const [a, b] = await Promise.all([create(device), create(device)]);
  assert.equal(a.id, b.id);
  assert.equal(Object.keys(mock.__store().label_print_jobs).length, 1);
  await assert.rejects(create(device, 'request-0002'), /已有/);
  clock += 11000;
  const other = await pair('另一台', 'ip2');
  await assert.rejects(create(other, 'request-0001'), /另一订单或电脑/);
  await assert.rejects(create(other, 'request-0003'), /已有/);
});

test('云事务仅使用文档接口，更新队列不会把只读_id写回数据库', async () => {
  const originalTransaction = db.runTransaction;
  db.runTransaction = (fn) =>
    originalTransaction((tx) =>
      fn({
        collection: (name) => ({
          doc: (id) => {
            const ref = tx.collection(name).doc(id);
            return {
              ...ref,
              set: (args) => {
                assert.equal(Object.hasOwn(args.data, '_id'), false);
                return ref.set(args);
              },
            };
          },
        }),
      }),
    );
  try {
    const device = await pair();
    await create(device);
    const job = (await claim(device)).job;
    await ack(device, job);
    const next = await create(device, 'next-request-1');
    await labels.cancelLabelPrintJob('staff', { id: next.id });
    assert.deepEqual(await claim(device), { job: null });
    await labels.revokeLabelPrinter('owner', { deviceId: device.deviceId });
  } finally {
    db.runTransaction = originalTransaction;
  }
});

test('未付款、已退、归档、资金锁或无剩余商品不可创建标签，最多200张', async () => {
  const device = await pair();
  const cases = [
    { status: 'unpaid' },
    { status: 'refunded' },
    { archived: true },
    { financialLock: 'l' },
    { pendingChangeId: 'c' },
    { pendingRefundId: 'r' },
    { items: [{ name: 'a', qty: 1, refundedQty: 1 }] },
    { items: [{ name: 'a', qty: 201 }] },
  ];
  for (let i = 0; i < cases.length; i++) {
    const id = 'blocked-' + i;
    await put('orders', id, order(cases[i]));
    await assert.rejects(create(device, 'blocked-request-' + i, id));
  }
  assert.equal(Object.keys(mock.__store().label_print_jobs || {}).length, 0);
});

test('评审3 P3-13：领取时订单已不能打印（如退成待付款），任务取消并写明原因，不吞掉', async () => {
  const device = await pair();
  await put('orders', 'why-1', order());
  const j = await create(device, 'why-request-1', 'why-1');
  await db
    .collection('orders')
    .doc('why-1')
    .update({ data: { status: 'unpaid' } });
  assert.deepEqual(await claim(device), { job: null });
  const job = await read('label_print_jobs', j.id);
  assert.equal(job.status, 'cancelled');
  assert.match(job.error, /付款/, job.error);
});

test('电脑领取前重新核对退款数量、规格和资金锁，变化则取消旧快照', async () => {
  const device = await pair();
  for (const [i, patch] of [
    { pendingRefundId: 'R1' },
    { items: [{ name: '海盐黄油卷', skuName: '改规格', qty: 1 }] },
    { items: [{ name: '海盐黄油卷', skuName: '小份', qty: 3, refundedQty: 2 }] },
  ].entries()) {
    const id = 'changed-' + i;
    await put('orders', id, order());
    const j = await create(device, 'changed-request-' + i, id);
    await db.collection('orders').doc(id).update({ data: patch });
    assert.deepEqual(await claim(device), { job: null });
    assert.equal((await read('label_print_jobs', j.id)).status, 'cancelled');
  }
});

test('同时领取只交给一个客户端，未确认任务不会再次分配', async () => {
  const device = await pair();
  await create(device);
  const results = await Promise.all([claim(device), claim(device)]);
  assert.equal(results.filter((r) => r.job).length, 1);
  assert.deepEqual(await claim(device), { job: null });
  const job = results.find((r) => r.job).job;
  await ack(device, job);
  assert.deepEqual(await claim(device), { job: null });
});

test('超时转待核对，不自动重打，现场决定复打才创建新任务', async () => {
  const device = await pair(),
    j = await create(device),
    leased = (await claim(device)).job;
  clock += 5 * 60e3 + 1;
  const rows = await labels.labelPrintJobs('staff', { orderId: 'O1' });
  assert.equal(rows.jobs[0].status, 'uncertain');
  assert.deepEqual(await claim(device), { job: null });
  await assert.rejects(labels.cancelLabelPrintJob('staff', { id: j.id }), /不能直接取消/);
  await assert.rejects(ack(device, leased, 'failed'), /不能标为未打印/);
  const reprint = await create(device, 'reprint-request-1');
  assert.notEqual(reprint.id, j.id);
});

test('结果确认需设备与租约匹配，重复确认幂等，已受理任务不能取消', async () => {
  const device = await pair(),
    created = await create(device),
    job = (await claim(device)).job;
  await assert.rejects(ack(device, { ...job, leaseToken: 'wrong' }), /凭证/);
  await ack(device, job);
  await ack(device, job);
  assert.equal((await read('label_print_jobs', created.id)).status, 'spooled');
  await assert.rejects(labels.cancelLabelPrintJob('staff', { id: created.id }), /不能直接取消/);
  const reprint = await create(device, 'reprint-request-2');
  assert.notEqual(reprint.id, created.id);
});

test('撤销电脑只限店主，停止读取且排队取消、已领取保留待核对', async () => {
  const device = await pair(),
    first = await create(device);
  await claim(device);
  await put('orders', 'O2', order({ orderNo: '261117123456789013' }));
  const second = await create(device, 'second-request-1', 'O2');
  await assert.rejects(labels.revokeLabelPrinter('staff', { deviceId: device.deviceId }), /店主/);
  await labels.revokeLabelPrinter('owner', { deviceId: device.deviceId });
  assert.equal((await read('label_print_jobs', first.id)).status, 'uncertain');
  assert.equal((await read('label_print_jobs', second.id)).status, 'cancelled');
  await assert.rejects(claim(device), /移除/);
  assert.equal((await labels.labelPrintJobs('staff')).devices.length, 0);
});

test('店主权限转移或移除后原打印电脑凭据立即失效', async () => {
  const device = await pair();
  await create(device);
  await db
    .collection('users')
    .doc('owner')
    .update({ data: { owner: false } });
  await assert.rejects(claim(device), /授权已失效/);
});

test('HTTP打印入口只收POST及允许动作，拒绝小程序身份与畸形请求', async () => {
  mock.getWXContext = () => ({ OPENID: '', CLIENTIP: 'platform-ip' });
  const cases = [
    [{ httpMethod: 'GET', body: '{}' }, 405],
    [{ httpMethod: 'POST', body: '[' }, 400],
    [{ httpMethod: 'POST', body: '[]' }, 400],
    [{ httpMethod: 'POST', body: JSON.stringify({ action: 'refundOrder' }) }, 400],
    [{ httpMethod: 'POST', body: 'x'.repeat(8193) }, 400],
  ];
  for (const [event, expected] of cases) assert.equal((await printBridge.main(event)).statusCode, expected);
  assert.equal(mock.__state.functionCalls.length, 0);
  mock.getWXContext = () => ({ OPENID: 'customer' });
  assert.equal(
    (await printBridge.main({ httpMethod: 'POST', body: JSON.stringify({ action: 'claim' }) })).statusCode,
    403,
  );
  assert.equal(mock.__state.functionCalls.length, 0);
});

test('HTTP打印入口透传受限动作并使用平台IP，不返回异常敏感信息', async () => {
  mock.getWXContext = () => ({ OPENID: '', CLIENTIP: 'platform-ip' });
  mock.__state.functionHandler = async () => ({ result: { ok: true, data: { job: null } } });
  const request = { action: 'claim', deviceId: 'D1', token: 'device-token', clientIp: 'forged-ip' };
  const result = await printBridge.main({
    httpMethod: 'POST',
    isBase64Encoded: true,
    body: Buffer.from(JSON.stringify(request)).toString('base64'),
  });
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.deepEqual(JSON.parse(result.body), { ok: true, data: { job: null } });
  const forwarded = mock.__state.functionCalls[0];
  assert.equal(forwarded.name, 'api');
  assert.equal(forwarded.data.action, '__labelPrinterBridge');
  assert.equal(forwarded.data.clientIp, 'platform-ip');
  mock.__state.functionHandler = async () => {
    throw new Error('private-secret');
  };
  const fail = await printBridge.main({ httpMethod: 'POST', body: JSON.stringify(request) });
  assert.equal(fail.statusCode, 503, '服务端调用失败返回 503，客户端按暂时不可用重试');
  assert.ok(!fail.body.includes('private-secret'));
  for (const [result, expected] of [
    [{ ok: false, code: 500, msg: '打印服务暂时不可用' }, 503],
    [null, 503],
    [{ ok: 'yes' }, 503],
    [{ ok: false, code: 403, msg: '设备已撤销' }, 403],
    [{ ok: false, code: 400, msg: '配对码无效' }, 400],
    [{ ok: false, code: 404, msg: '任务不存在' }, 400],
  ]) {
    mock.__state.functionHandler = async () => ({ result });
    assert.equal(
      (await printBridge.main({ httpMethod: 'POST', body: JSON.stringify(request) })).statusCode,
      expected,
      JSON.stringify(result),
    );
  }
});

test('C41：五个云函数的 config.json 都固定 60 秒超时，不依赖控制台手工设置', () => {
  const fs = require('fs'),
    path = require('path');
  for (const name of ['api', 'payNotify', 'fulfillmentWorker', 'logisticsNotify', 'printBridge']) {
    const config = JSON.parse(
      fs.readFileSync(path.join(__dirname, '../../cloudfunctions', name, 'config.json'), 'utf8'),
    );
    assert.equal(config.timeout, 60, name);
  }
});

test('小程序不能绕过内部打印入口，配对设备凭据不授予订单或退款权限', async () => {
  const device = await pair();
  mock.getWXContext = () => ({ OPENID: 'customer', SOURCE: 'wx_client' });
  const internal = await api.main({
    action: '__labelPrinterBridge',
    request: { action: 'claim', ...device },
    OPENID: '',
  });
  assert.equal(internal.ok, false);
  assert.equal(internal.code, 403);
  const createResult = await api.main({
    action: 'createLabelPrintJob',
    orderId: 'O1',
    deviceId: device.deviceId,
    requestId: 'forged-request-1',
  });
  assert.equal(createResult.code, 403);
  mock.getWXContext = () => ({ OPENID: '', SOURCE: 'wx_cloud' });
  const orderAccess = await api.main({ action: 'adminOrder', id: 'O1', ...device });
  assert.equal(orderAccess.code, 401);
  await assert.rejects(labels.bridge({ action: 'refundOrder', ...device }), /未知打印操作/);
});
