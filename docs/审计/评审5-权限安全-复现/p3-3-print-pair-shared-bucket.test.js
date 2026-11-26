// 评审5-权限安全 P3-3：printBridge 取不到 CLIENTIP 时全部来访落在同一个 'unknown' 限流桶，
// 任何人连输 5 次错码就让店主的新配对码在 15 分钟内不可用（店主重生成后又可立即被再次锁住）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, req, put, as } = require('./_env');
const api = req('cloudfunctions/api');
const printBridge = req('cloudfunctions/printBridge');
const labels = req('cloudfunctions/api/lib/label-printing');
const KEY = 'Zq8vR2mXw4Lp9TnB6yHc3KdF7sJg1VaE';
const originalCtx = mock.getWXContext;
let saved;
test.beforeEach(async () => {
  mock.__reset();
  saved = process.env.INTERNAL_KEY;
  process.env.INTERNAL_KEY = KEY;
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  // HTTP 访问服务的调用：平台上下文没有 OPENID；这里模拟取不到 CLIENTIP 的情形（需云端核实 HTTP 触发时是否提供）
  mock.getWXContext = () => ({ OPENID: '', ENV: 'test-env', SOURCE: 'wx_http' });
  mock.__state.functionHandler = async (p) => ({ result: await api.main(p.data, {}) });
});
test.afterEach(() => {
  mock.getWXContext = originalCtx;
  if (saved === undefined) delete process.env.INTERNAL_KEY;
  else process.env.INTERNAL_KEY = saved;
});
const post = (data) => printBridge.main({ httpMethod: 'POST', body: JSON.stringify(data) });

test('陌生人 5 次错码后，店主的有效配对码被拒', async () => {
  as('boss');
  mock.getWXContext = () => ({ OPENID: '', ENV: 'test-env', SOURCE: 'wx_http' });
  const { code } = await labels.createLabelPrinterPair('boss', { name: '收银台' });
  for (let i = 0; i < 5; i++) await post({ action: 'pair', code: 'DEADBEE' + i });
  assert.ok(
    mock.__store().counters[
      'label-pair-ip-' +
        (parseInt(require('crypto').createHash('sha256').update('unknown').digest('hex').slice(0, 8), 16) % 64)
    ],
  );
  const r = await post({ action: 'pair', code });
  assert.equal(r.statusCode, 403);
  assert.match(JSON.parse(r.body).msg, /次数过多/, '问题仍在：所有来访共用一个限流桶，店主无法配对');
});
