// 评审3 P3-1（余项）/ P3-2 / P3-3：店员加入入口的加固。
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const mock = require('./mock-sdk');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'wx-server-sdk' ? require.resolve('./mock-sdk') : resolve.call(this, req, ...rest);
};
const shop = require('../../cloudfunctions/api/shop.config');
const api = require('../../cloudfunctions/api');
const { C } = require('../../cloudfunctions/api/lib/common');

const store = () => mock.__store();
const as = (openid) => {
  mock.__state.openid = openid;
};
const call = (action, p = {}) => api.main({ action, ...p }, {});
const join = (who, code) => {
  as(who);
  return call('joinAdmin', { code, nickname: who });
};
const saved = { invite: shop.ADMIN_INVITE_CODE, env: process.env.ADMIN_BOOTSTRAP_CODE, envs: [...shop.MOCK_ENVS] };
const originalError = console.error;
test.beforeEach(() => {
  mock.__reset();
  shop.MOCK_PAY = true;
  shop.MCH_ID = '';
  console.error = () => {};
  shop.ADMIN_INVITE_CODE = '';
  delete process.env.ADMIN_BOOTSTRAP_CODE;
});
test.afterEach(() => {
  console.error = originalError;
  shop.ADMIN_INVITE_CODE = saved.invite;
  shop.MOCK_ENVS.splice(0, shop.MOCK_ENVS.length, ...saved.envs);
  if (saved.env === undefined) delete process.env.ADMIN_BOOTSTRAP_CODE;
  else process.env.ADMIN_BOOTSTRAP_CODE = saved.env;
});
const lockShop = () =>
  C('counters')
    .doc('join-fails-global')
    .set({ data: { windowAt: Date.now(), fails: 0, lockedUntil: Date.now() + 3600e3, lastLockAt: Date.now() } });

test('P3-3 / 评审4 P3-1：开店阶段的输错不计入全店计数，首位店主仍能用开店码开店；有店主后严格模式只挡输错的人', async () => {
  await C('settings')
    .doc('secret')
    .set({ data: { bootstrapCode: 'OPEN-SHOP-9271' } });
  // 多个顾客微信号各输错：开店阶段只按个人计数，不累计全店
  for (let i = 0; i < 4; i++) for (let k = 0; k < 5; k++) await join('x' + i, 'bad' + k);
  assert.equal(store().counters['join-fails-global'], undefined, '开店阶段不计全店');
  assert.match((await join('y', 'bad')).msg || '', /邀请码不对/, '开店阶段的失败仍按个人计数');
  const r = await join('boss', 'OPEN-SHOP-9271');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(store().users.boss.owner, true);
  // 有店主之后，已有的严格模式照常生效：输错立刻个人锁
  await lockShop();
  assert.match((await join('z', 'bad')).msg || '', /只能试一次/);
  assert.ok(
    store().counters['join-fails-global'].lockedUntil > Date.now(),
    '店员阶段没有可用邀请码时的输错不解除严格模式',
  );
});

test('P3-3：店主生成新邀请码时清掉全店失败计数，新店员可立即加入', async () => {
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  await lockShop();
  as('boss');
  const { code } = (await call('setInviteCode', { random: true })).data;
  const g = store().counters['join-fails-global'];
  assert.ok(!g || !(g.lockedUntil > Date.now()), '全店锁已清');
  assert.ok(!g || !g.fails, '计数已清');
  assert.equal((await join('newbie', code)).ok, true);
});

test('P3-2：开店码太弱（如 1234）一律不生效，输入它也不会成为店主', async () => {
  await C('settings')
    .doc('secret')
    .set({ data: { bootstrapCode: '1234' } });
  const r = await join('boss', '1234');
  assert.equal(r.ok, false);
  assert.match(r.msg, /开店码太简单/);
  assert.notEqual((store().users.boss || {}).role, 'admin');
  // 环境变量里的弱开店码同样不生效
  mock.__reset();
  process.env.ADMIN_BOOTSTRAP_CODE = 'abcd1234';
  const r2 = await join('boss', 'abcd1234');
  assert.equal(r2.ok, false);
  assert.match(r2.msg, /开店码太简单/);
  // 输错的人不会因此得知开店码是什么
  const r3 = await join('thief', 'guess-it-1');
  assert.doesNotMatch(r3.msg, /开店码太简单/);
});

test('P3-1 余项：shop.config 的 ADMIN_INVITE_CODE 只在通过模拟二次确认的环境生效', async () => {
  await C('users')
    .doc('boss')
    .set({ data: { role: 'admin', owner: true, createdAt: 1 } });
  shop.ADMIN_INVITE_CODE = 'TESTJOIN88';
  // 环境 ID 不像测试环境、也没写 mockPayEnv：即便误填进 MOCK_ENVS 也不放行
  mock.__state.env = 'shop-prod-1';
  shop.MOCK_ENVS.push('shop-prod-1');
  assert.equal((await join('c1', 'TESTJOIN88')).ok, false, '未确认的模拟环境不认配置邀请码');
  // 店主在 settings/secret 写 mockPayEnv 确认后生效
  await C('settings')
    .doc('secret')
    .set({ data: { mockPayEnv: 'shop-prod-1' } });
  assert.equal((await join('c2', 'TESTJOIN88')).ok, true);
});
