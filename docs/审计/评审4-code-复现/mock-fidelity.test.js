// 评审4-code 复现：mock-sdk 默认串行事务模式（469 个用例里 ~458 个在此模式下跑）与真实云数据库不一致的两处。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const mock = require(path.resolve(__dirname, '../../../tools/test/mock-sdk'));
const db = mock.database();
const tick = () => new Promise((r) => setImmediate(r));

test('串行模式：事务失败回滚整库快照，会把事务进行期间别的请求在事务外写入的数据一起抹掉', async () => {
  mock.__reset();
  await db
    .collection('orders')
    .doc('A')
    .set({ data: { status: 'unpaid' } });
  const tx = db.runTransaction(async (t) => {
    await t.collection('orders').doc('A').get();
    await tick();
    await tick();
    throw new Error('业务失败');
  });
  await tick();
  // 并发的另一个请求（不在事务里）写了一个与事务无关的文档
  await db
    .collection('users')
    .doc('B')
    .set({ data: { name: 'b' } });
  await assert.rejects(tx, /业务失败/);
  // 真实数据库：users/B 应该还在。mock：被回滚抹掉。
  assert.equal(
    mock.__store().users && mock.__store().users.B,
    undefined,
    'mock 把无关写入也回滚了（与真实数据库不一致）',
  );
});

test('串行模式：事务读到某文档后，事务外有人改了它，提交时不报写冲突（真实数据库会 -502001 冲突），出现丢失更新', async () => {
  mock.__reset();
  await db
    .collection('products')
    .doc('p')
    .set({ data: { stock: 10 } });
  const tx = db.runTransaction(async (t) => {
    const { data } = await t.collection('products').doc('p').get();
    await tick();
    await tick();
    await t
      .collection('products')
      .doc('p')
      .update({ data: { stock: data.stock - 1 } });
  });
  await tick();
  await db
    .collection('products')
    .doc('p')
    .update({ data: { stock: db.command.inc(-5) } }); // 事务外并发扣 5
  await tx;
  assert.equal(mock.__store().products.p.stock, 9, '丢失了事务外的 -5：mock 串行模式不报冲突');
});
