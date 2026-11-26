// 评审4-code P2-1 回归：内部入口（物流回调、履约 worker、打印桥、支付回调转发）意外异常必须写 errors 并 console.error，
// 返回给调用方的只有固定文案；业务拒绝（BizError）照常返回原 code/文案、不写 errors；errors 里不得出现 internalKey。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, fn, lib, captureConsoleError } = require('./helpers');
const shop = require('../../cloudfunctions/api/shop.config');
const api = fn('api');
const fulfillment = lib('fulfillment');
const finance = lib('finance');
const labelPrinting = lib('label-printing');
const { BizError } = lib('common');

const KEY = 'test-internal-key-code4-0123456789';
const errorsRows = () => Object.values(mock.__store().errors || {});
let logged;
test.beforeEach(() => {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  mock.__state.openid = '';
  mock.__state.source = 'wx_cloud';
  process.env.INTERNAL_KEY = KEY;
  logged = captureConsoleError();
});
test.afterEach(() => {
  logged.restore();
  delete process.env.INTERNAL_KEY;
});

async function withThrow(mod, name, error, run) {
  const orig = mod[name];
  mod[name] = async () => {
    throw error;
  };
  try {
    return await run();
  } finally {
    mod[name] = orig;
  }
}

const CASES = [
  ['__logisticsNotify', fulfillment, 'handleCallback', '履约任务处理失败'],
  ['__fulfillmentWorker', fulfillment, 'maintenance', '履约任务处理失败'],
  ['__labelPrinterBridge', labelPrinting, 'bridge', '打印服务暂时不可用'],
  ['__payNotify', finance, 'verifyPayment', '查单失败，等待微信重试'],
];
for (const [action, mod, name, fallback] of CASES) {
  test(action + '：意外异常写 errors（scope=internal）并 console.error，返回固定文案且不含原始消息与密钥', async () => {
    const r = await withThrow(mod, name, new Error('boom-unexpected'), () =>
      api.main({ action, internalKey: KEY, orderNo: 'O-1', request: { action: 'claim' } }, {}),
    );
    assert.deepEqual(r, { ok: false, code: 500, msg: fallback });
    const rows = errorsRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].scope, 'internal');
    assert.equal(rows[0].action, action);
    assert.match(rows[0].msg, /boom-unexpected/);
    if (action === '__payNotify') assert.equal(rows[0].refId, 'O-1', '支付回调按单号记，便于排查');
    assert.ok(!JSON.stringify(rows).includes(KEY), 'errors 不含内部密钥');
    assert.ok(
      logged.some((l) => /boom-unexpected/.test(l)),
      '同时 console.error',
    );
    assert.ok(!logged.some((l) => l.includes(KEY)), '日志不含内部密钥');
  });

  test(action + '：带非数字 code 的普通异常同样按 500 处理，不把 code 和原文透出', async () => {
    const e = Object.assign(new Error('raw-timeout-detail'), { code: 'TIMEOUT' });
    const r = await withThrow(mod, name, e, () => api.main({ action, internalKey: KEY, orderNo: 'O-2' }, {}));
    assert.deepEqual(r, { ok: false, code: 500, msg: fallback });
    assert.equal(errorsRows().length, 1);
    assert.equal(errorsRows()[0].code, 'TIMEOUT');
  });

  test(action + '：业务拒绝（BizError）原样返回、不写 errors', async () => {
    const r = await withThrow(mod, name, new BizError('配对码无效', 403), () =>
      api.main({ action, internalKey: KEY, orderNo: 'O-3' }, {}),
    );
    assert.deepEqual(r, { ok: false, code: 403, msg: '配对码无效' });
    assert.equal(errorsRows().length, 0);
  });
}

test('errors 写入本身失败时，内部入口仍返回 500、不抛出', async () => {
  const db = mock.database();
  const origCollection = db.collection;
  db.collection = (n) => {
    const c = origCollection(n);
    if (n === 'errors')
      c.add = async () => {
        throw new Error('db down');
      };
    return c;
  };
  try {
    const r = await withThrow(fulfillment, 'maintenance', new Error('boom-2'), () =>
      api.main({ action: '__fulfillmentWorker', internalKey: KEY }, {}),
    );
    assert.equal(r.code, 500);
    assert.ok(logged.some((l) => /logError write failed/.test(l)));
  } finally {
    db.collection = origCollection;
  }
});
