// 定时入口诊断：内存数据库验证，不调用任何云端或支付/配送平台。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  return request === 'wx-server-sdk' ? require.resolve('./mock-sdk') : originalResolve.call(this, request, ...args);
};
const api = require('../../cloudfunctions/api');
const worker = require('../../cloudfunctions/fulfillmentWorker');
const orders = require('../../cloudfunctions/api/lib/orders');
const catalog = require('../../cloudfunctions/api/lib/catalog');
const finance = require('../../cloudfunctions/api/lib/finance');
const changes = require('../../cloudfunctions/api/lib/changes');
const db = mock.database();
const original = {
  context: mock.getWXContext,
  collection: db.collection,
  now: Date.now,
  error: console.error,
  expire: orders.expireJob,
  restock: catalog.autoRestock,
  finance: finance.maintenance,
  changes: changes.maintenance,
};
let ctx, businessCalls, diagnosticErrors;
const entrypoints = [
  { name: 'api', main: api.main, id: 'timer-diagnostic-api' },
  { name: 'worker', main: worker.main, id: 'timer-diagnostic-worker' },
];
test.beforeEach(() => {
  mock.__reset();
  process.env.INTERNAL_KEY = 'test-internal-key-0123456789abcdefXYZ';
  ctx = { SOURCE: 'wx_trigger', OPENID: '' };
  businessCalls = 0;
  diagnosticErrors = [];
  mock.getWXContext = () => ({ ...ctx });
  Date.now = () => 1800000000123;
  console.error = (...args) => diagnosticErrors.push(args);
  orders.expireJob = async () => {
    businessCalls++;
    return { cancelled: 0, autoCompleted: 0 };
  };
  catalog.autoRestock = async () => null;
  finance.maintenance = async () => ({ refundsChecked: 0 });
  changes.maintenance = async () => ({ changesCancelled: 0 });
  mock.__state.functionHandler = async () => ({ result: { ok: true, data: { processed: 0 } } });
});
test.afterEach(() => {
  delete process.env.INTERNAL_KEY;
  mock.getWXContext = original.context;
  db.collection = original.collection;
  Date.now = original.now;
  console.error = original.error;
  orders.expireJob = original.expire;
  catalog.autoRestock = original.restock;
  finance.maintenance = original.finance;
  changes.maintenance = original.changes;
});

for (const entry of entrypoints) {
  test(`${entry.name}：标准定时事件保存有限诊断且维持原有业务`, async () => {
    const result = await entry.main({
      Type: 'Timer',
      TriggerName: 'irrelevant',
      Time: 'irrelevant',
      Message: 'do-not-store',
      appSecret: 'do-not-store',
    });
    const row = mock.__store().counters[entry.id];
    assert.equal(row.at, 1800000000123);
    assert.equal(row.source, 'wx_trigger');
    assert.equal(row.eventType, 'Timer');
    assert.equal(row.eventKind, 'object');
    assert.equal(row.hasOpenid, false);
    assert.deepEqual(row.eventKeys, ['Type', 'TriggerName', 'Time', 'Message']);
    assert.ok(!JSON.stringify(row).includes('do-not-store'));
    assert.deepEqual(
      Object.keys(row).sort(),
      ['_id', 'at', 'eventKeys', 'eventKind', 'eventType', 'hasOpenid', 'source'].sort(),
    );
    if (entry.name === 'api') {
      assert.equal(result.cancelled, 0);
      assert.equal(mock.__store().counters.timer.at, row.at);
      assert.equal(mock.__store().counters.timer.eventType, 'Timer');
      assert.equal(mock.__store().counters.timer.source, 'wx_trigger');
      assert.equal(businessCalls, 1);
    } else {
      assert.deepEqual(result, { ok: true, data: { processed: 0 } });
      assert.equal(mock.__state.functionCalls[0].data.action, '__fulfillmentWorker');
      assert.equal(mock.__store().counters['fulfillment-worker'].eventType, 'Timer');
    }
  });

  test(`${entry.name}：无用户身份的非标准事件仍能诊断，但不进入定时业务`, async () => {
    ctx = { SOURCE: 'unexpected-source', OPENID: '' };
    const result = await entry.main({
      type: 'Timer',
      payload: { credential: 'do-not-store' },
      accessToken: 'do-not-store',
    });
    const row = mock.__store().counters[entry.id];
    assert.equal(row.eventType, '');
    assert.equal(row.eventKind, 'object');
    assert.deepEqual(row.eventKeys, ['type', 'payload']);
    assert.equal(result.ok, false);
    assert.equal(businessCalls, 0);
    assert.equal(mock.__state.functionCalls.length, 0);
    assert.equal(mock.__store().counters.timer, undefined);
    assert.ok(!JSON.stringify(row).includes('do-not-store'));
  });

  test(`${entry.name}：可信定时来源即使带用户身份也记录，但现有鉴权继续拒绝`, async () => {
    ctx = { SOURCE: entry.name === 'api' ? 'wx_trigger,scf' : 'wx_trigger', OPENID: 'private-user-id' };
    for (const Type of ['Timer', 'timer']) {
      const result = await entry.main({ Type });
      const row = mock.__store().counters[entry.id];
      assert.equal(row.hasOpenid, true);
      assert.equal(result.ok, false);
      assert.equal(businessCalls, 0);
      if (entry.name === 'api') assert.equal(result.code, 403);
      assert.ok(!JSON.stringify(row).includes('private-user-id'));
    }
    assert.equal(mock.__state.functionCalls.length, 0);
    assert.equal(mock.__store().counters.timer, undefined);
  });

  test(`${entry.name}：平台真实小写timer在可信调用链下正常运行`, async () => {
    for (const SOURCE of ['wx_trigger', 'wx_trigger,scf']) {
      ctx = { SOURCE, OPENID: '' };
      const result = await entry.main({ Type: 'timer', TriggerName: 'real-trigger', Time: 'irrelevant', Message: '' });
      const row = mock.__store().counters[entry.id];
      assert.equal(row.eventType, 'timer');
      assert.equal(row.source, SOURCE);
      if (entry.name === 'api') {
        assert.equal(result.cancelled, 0);
        assert.equal(mock.__store().counters.timer.at, row.at);
        assert.equal(mock.__store().counters.timer.source, SOURCE);
        assert.equal(mock.__store().counters.timer.eventType, 'timer');
      } else {
        assert.deepEqual(result, { ok: true, data: { processed: 0 } });
        assert.equal(mock.__state.functionCalls.at(-1).data.action, '__fulfillmentWorker');
        assert.deepEqual(mock.__store().counters['fulfillment-worker'], {
          _id: 'fulfillment-worker',
          at: row.at,
          source: SOURCE,
          eventType: 'timer',
          processed: 0,
        });
      }
    }
    if (entry.name === 'api') assert.equal(businessCalls, 2);
    else assert.equal(mock.__state.functionCalls.length, 2);
  });

  test(`${entry.name}：非可信来源不能用小写timer触发维护`, async () => {
    for (const SOURCE of ['', 'wx_devtools', 'wx_client', 'wx_client,wx_trigger', 'wx_triggered']) {
      ctx = { SOURCE, OPENID: '' };
      const result = await entry.main({ Type: 'timer', SOURCE: 'wx_trigger' });
      assert.equal(result.ok, false);
      assert.equal(businessCalls, 0);
      assert.equal(mock.__state.functionCalls.length, 0);
      assert.equal(mock.__store().counters.timer, undefined);
      assert.equal(mock.__store().counters[entry.id].eventType, 'timer');
    }
  });

  test(`${entry.name}：顾客伪造Type和事件SOURCE不能创建或覆盖诊断记录`, async () => {
    await db
      .collection('counters')
      .doc(entry.id)
      .set({ data: { preserved: true } });
    ctx = { SOURCE: 'wx_client,scf', OPENID: 'customer' };
    const result = await entry.main({ Type: 'Timer', SOURCE: 'wx_trigger', OPENID: '' });
    assert.equal(result.ok, false);
    assert.deepEqual(mock.__store().counters[entry.id], { _id: entry.id, preserved: true });
    assert.equal(businessCalls, 0);
    assert.equal(mock.__state.functionCalls.length, 0);
  });

  test(`${entry.name}：诊断写入失败不影响正常定时业务，也不输出错误内容`, async () => {
    db.collection = (name) => {
      const coll = original.collection(name),
        originalDoc = coll.doc;
      coll.doc = (id) => {
        const ref = originalDoc(id);
        if (id === entry.id)
          ref.set = async () => {
            throw new Error('sensitive-secret-in-error');
          };
        return ref;
      };
      return coll;
    };
    const result = await entry.main({ Type: 'Timer' });
    if (entry.name === 'api') {
      assert.equal(result.cancelled, 0);
      assert.equal(mock.__store().counters.timer.at, 1800000000123);
    } else assert.equal(result.ok, true);
    assert.equal(diagnosticErrors.length, 1);
    assert.ok(!JSON.stringify(diagnosticErrors).includes('sensitive-secret-in-error'));
  });

  test(`${entry.name}：诊断限制字段长度并保留事件实际类型`, async () => {
    ctx = { SOURCE: 'wx_trigger,' + 'x'.repeat(400), OPENID: '' };
    await entry.main({ Type: 'x'.repeat(500), arbitrarySecretKey: 'do-not-store' });
    let row = mock.__store().counters[entry.id];
    assert.equal(row.source.length, 128);
    assert.equal(row.eventType.length, 64);
    assert.deepEqual(row.eventKeys, ['Type']);
    await entry.main('a-string-event');
    row = mock.__store().counters[entry.id];
    assert.equal(row.eventKind, 'string');
    assert.equal(row.eventType, '');
    await entry.main(null);
    row = mock.__store().counters[entry.id];
    assert.equal(row.eventKind, 'null');
  });
}

test('成功心跳区分大写手工测试与小写真实定时来源', async () => {
  ctx = { SOURCE: 'wx_devtools', OPENID: '' };
  await api.main({ Type: 'Timer' });
  await worker.main({ Type: 'Timer' });
  for (const id of ['timer', 'fulfillment-worker']) {
    assert.equal(mock.__store().counters[id].source, 'wx_devtools');
    assert.equal(mock.__store().counters[id].eventType, 'Timer');
  }
  ctx = { SOURCE: 'wx_trigger', OPENID: '' };
  await api.main({ Type: 'timer' });
  await worker.main({ Type: 'timer' });
  for (const id of ['timer', 'fulfillment-worker']) {
    assert.equal(mock.__store().counters[id].source, 'wx_trigger');
    assert.equal(mock.__store().counters[id].eventType, 'timer');
  }
});

test('API内部转发（含 worker 经 wx_trigger,scf 调来）不写诊断，也不覆盖专属timer心跳（评审2 P3-6）', async () => {
  await api.main({ Type: 'timer' });
  const beat = { ...mock.__store().counters.timer };
  const diag = { ...mock.__store().counters['timer-diagnostic-api'] };
  Date.now = () => 1800000999999;
  ctx = { SOURCE: 'wx_trigger,scf', OPENID: '' };
  await api.main({ action: '__fulfillmentWorker', internalKey: 'test-internal-key-0123456789abcdefXYZ' });
  ctx = { SOURCE: 'wx_http,scf', OPENID: '' };
  for (const action of ['__payNotify', '__logisticsNotify', '__labelPrinterBridge'])
    await api.main({ action, internalKey: 'test-internal-key-0123456789abcdefXYZ' });
  assert.deepEqual(mock.__store().counters['timer-diagnostic-api'], diag, '诊断没有被内部调用改写');
  assert.deepEqual(mock.__store().counters.timer, beat);
});

test('普通无 OPENID 的非定时调用不写诊断（评审2 P3-6）', async () => {
  ctx = { SOURCE: 'wx_http', OPENID: '' };
  await api.main({ action: 'home' });
  await worker.main({ body: '{}' });
  assert.equal(mock.__store().counters && mock.__store().counters['timer-diagnostic-api'], undefined);
  assert.equal(mock.__store().counters && mock.__store().counters['timer-diagnostic-worker'], undefined);
});

test('worker失败返回或委托抛错不刷新成功心跳', async () => {
  const previous = { at: 1700000000000, source: 'wx_trigger', eventType: 'timer', processed: 2 };
  await db.collection('counters').doc('fulfillment-worker').set({ data: previous });
  for (const result of [{ ok: false, code: 403 }, { ok: 'true', data: { processed: 0 } }, {}]) {
    mock.__state.functionHandler = async () => ({ result });
    assert.deepEqual(await worker.main({ Type: 'timer' }), result);
    assert.deepEqual(mock.__store().counters['fulfillment-worker'], { _id: 'fulfillment-worker', ...previous });
  }
  mock.__state.functionHandler = async () => {
    throw new Error('delegate unavailable');
  };
  await assert.rejects(worker.main({ Type: 'timer' }), /delegate unavailable/);
  assert.deepEqual(mock.__store().counters['fulfillment-worker'], { _id: 'fulfillment-worker', ...previous });
});

test('worker成功心跳写入失败不影响结果，处理数量限制为非负有限数字', async () => {
  for (const processed of [3, -1, Infinity, '2']) {
    mock.__state.functionHandler = async () => ({ result: { ok: true, data: { processed } } });
    await worker.main({ Type: 'timer' });
    assert.equal(mock.__store().counters['fulfillment-worker'].processed, processed === 3 ? 3 : 0);
  }
  db.collection = (name) => {
    const coll = original.collection(name),
      originalDoc = coll.doc;
    coll.doc = (id) => {
      const ref = originalDoc(id);
      if (id === 'fulfillment-worker')
        ref.set = async () => {
          throw new Error('sensitive-error');
        };
      return ref;
    };
    return coll;
  };
  const result = await worker.main({ Type: 'timer' });
  assert.equal(result.ok, true);
  assert.equal(diagnosticErrors.length, 1);
  assert.ok(!JSON.stringify(diagnosticErrors).includes('sensitive-error'));
});
