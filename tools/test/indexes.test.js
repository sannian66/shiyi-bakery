// 数据库索引清单：tools/indexes.json 与上线指南第8节一致，并覆盖代码里的主要查询。只读文件，不连数据库。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const { indexes } = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/indexes.json'), 'utf8'));
const key = (c, fields) => c + ':' + fields.map((f) => f.name + (f.order === 'desc' ? '(-1)' : '')).join('+');
const keys = new Set(indexes.map((i) => key(i.collection, i.fields)));

test('索引清单格式正确且不重复', () => {
  assert.ok(indexes.length >= 40);
  assert.equal(keys.size, indexes.length, '有重复索引');
  for (const i of indexes) {
    assert.ok(i.collection && i.fields.length && i.for, JSON.stringify(i));
    for (const f of i.fields)
      assert.ok(['asc', 'desc'].includes(f.order) && /^[A-Za-z_]+$/.test(f.name), JSON.stringify(f));
  }
});

test('包含 fix/orders 汇报的全部索引', () => {
  const required = [
    'orders:status+expireAt',
    'orders:status+shippedAt',
    'orders:openid+archived+createdAt(-1)',
    'orders:openid+status+createdAt(-1)',
    'orders:status+archived+paidAt',
    'orders:groupId+status+paidAt',
    'orders:status+archived+fulfillment',
    'orders:status+archived+type',
    'orders:paidAt+status',
    'shipments:state+nextCheckAt+updatedAt',
    'shipments:fulfillment+state+nextCheckAt',
    'shipments:createdAt(-1)',
    'shipments:groupId+createdAt(-1)',
    'shipments:state+createdAt(-1)',
    'shipment_batches:createdAt(-1)',
    'groups:createdAt(-1)',
    'ledger:createdAt+mock',
    'tables:deleted',
    'products:onSale',
    'users:role',
  ];
  for (const k of required) assert.ok(keys.has(k), '缺少 ' + k);
});

test('覆盖资金与履约关键查询（code.md 建议）', () => {
  for (const k of [
    'payments:orderId',
    'payments:status',
    'payments:automaticRefundRequired',
    'refunds:orderId',
    'ledger:openid+createdAt(-1)',
    'topups:openid+createdAt(-1)',
    'order_changes:status+expireAt',
    'orders:verificationCode',
    'shipments:taskId',
    'shipments:waybill',
    'shipping_refund_batches:status',
    'label_print_jobs:status+leaseUntil',
  ])
    assert.ok(keys.has(k), '缺少 ' + k);
});

test('上线指南第8节逐条列出清单中的索引', () => {
  const guide = fs.readFileSync(path.join(ROOT, 'docs/上线指南.md'), 'utf8');
  const section = guide.slice(guide.indexOf('## 8. 数据库索引'), guide.indexOf('## 日常运营'));
  assert.ok(!section.includes('待补充'));
  const rows = section.split('\n').filter((l) => /^\| [a-z_]+ \|/.test(l));
  assert.equal(rows.length, indexes.length, '指南表格行数与 indexes.json 不一致');
  indexes.forEach((i, n) => {
    const cells = rows[n].split('|').map((c) => c.trim());
    assert.equal(cells[1], i.collection);
    assert.equal(cells[2], i.fields.map((f) => f.name + ' ' + (f.order === 'desc' ? '降序' : '升序')).join('，'));
  });
});
