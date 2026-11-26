// 评审5-权限安全 P2-1：服务端无条件信任身份/密钥文档，即使它带 _openid（只有小程序端直写才会带）；店主自检只验“读”不验“写”。
// 前提：某集合客户端写权限没关（自动建集合到店主手工设规则之间的空窗，或自定义规则写成 read:false 而 write 放开）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock, req, put, read, as } = require('./_env');
const api = req('cloudfunctions/api');
const dbCheck = req('miniprogram/utils/db-check.js');

test.beforeEach(() => mock.__reset());

test('客户端写入的 settings/secret（带 _openid）里的开店码被服务端接受，写入者成为店主', async () => {
  // 模拟攻击者从小程序端直写：真实云数据库会自动给客户端写入的文档加 _openid，云函数写入的不会带
  await put('settings', 'secret', { _openid: 'attacker', bootstrapCode: 'Atk7-pwn9-Q2x' });
  as('attacker');
  const r = await api.main({ action: 'joinAdmin', code: 'Atk7-pwn9-Q2x', nickname: 'x' }, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  const u = await read('users', 'attacker');
  assert.equal(u.role, 'admin');
  assert.equal(u.owner, true, '问题仍在：客户端写入的开店码让写入者成了店主');
});

test('客户端写入的 users/<自己>（带 _openid、role=admin）被当作店员', async () => {
  await put('users', 'boss', { role: 'admin', owner: true, createdAt: 1 });
  await put('users', 'attacker', { _openid: 'attacker', role: 'admin', createdAt: 2 });
  as('attacker');
  const r = await api.main({ action: 'adminOrders', tab: 'dinein' }, {});
  assert.equal(r.ok, true, '问题仍在：带 _openid 的自写 users 文档通过了 isAdmin：' + JSON.stringify(r));
});

test('店主自检只尝试读取：读被拒、写放开的集合也报“权限设置正确”', async () => {
  const denied = Object.assign(new Error('permission denied'), { errCode: -502003 });
  const fakeDb = () => ({
    collection: () => ({
      limit: () => ({ get: async () => Promise.reject(denied) }),
      add: async () => ({ _id: 'written' }), // 写是放开的，但自检不会试
      doc: () => ({ set: async () => ({}) }),
    }),
  });
  const r = await dbCheck.checkDirectAccess(fakeDb);
  assert.deepEqual(r.open, []);
  assert.match(dbCheck.summary(r), /权限设置正确/, '问题仍在：写放开未被自检发现');
});
