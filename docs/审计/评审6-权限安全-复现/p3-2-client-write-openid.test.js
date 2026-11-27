// 评审6-权限安全 P3-2 复现：client-write 告警把顾客 openid 原文写进 errors（refId 与 extra.id），
// 与 common.logError「openid 只留 sha256 前 12 位」（评审5 P3-9）口径不一致。用例通过 = 问题仍存在。
// 运行：node --test "docs/审计/评审6-权限安全-复现/*.test.js"
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, lib } = require('../../../tools/test/helpers');
const api = require('../../../cloudfunctions/api');
const common = lib('common');

const put = (c, id, data) => mock.database().collection(c).doc(id).set({ data });
const OPENID = 'oVictim_RealOpenid_123456';
const original = console.error;

test.beforeEach(() => {
  mock.__reset();
  common.resetSecretCache();
  console.error = () => {};
});
test.after(() => {
  console.error = original;
});

test('P3-2 users/<openid> 为小程序端写入时，errors 告警记录里有 openid 原文', async () => {
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', OPENID, { _openid: OPENID, role: 'admin', createdAt: 2 });
  mock.__state.openid = OPENID;
  const r = await api.main({ action: 'adminOrders', tab: 'dinein' }, {});
  assert.equal(r.ok, false, '伪造店员被拒（防护本身有效）');
  const rows = Object.values(mock.__store().errors || {}).filter((e) => e.scope === 'client-write');
  assert.ok(rows.length >= 1, '写了 client-write 告警');
  const raw = JSON.stringify(rows);
  assert.ok(raw.includes(OPENID), 'openid 原文出现在 errors（refId / extra.id）');
  assert.ok(!raw.includes('h:' + common.hashId(OPENID)), '没有按 P3-9 口径散列');
});
