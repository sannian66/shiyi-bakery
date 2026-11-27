// P3-3 复现：死导出与无人核对的重复清单。
// - auth.INTERNAL_ACTIONS 只有定义和导出，内部入口真正的清单是 index.js 的 INTERNAL；告警归属另用 auth.INTERNAL_SOURCE。
//   三份清单没有任何测试互相核对：新增内部入口时漏改 INTERNAL_SOURCE，告警来源会写成 'unknown'（下方第二条用行为演示）。
// - orders.verifyAndMarkPaid 只有定义和导出，没有任何调用（生产与测试都没有）。
// 用例通过 = 问题仍存在。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT, lib } = require('./env');

const walk = (d) =>
  fs
    .readdirSync(d, { withFileTypes: true })
    .flatMap((e) =>
      e.name === 'node_modules'
        ? []
        : e.isDirectory()
          ? walk(path.join(d, e.name))
          : /\.(c?js|mjs)$/.test(e.name)
            ? [path.join(d, e.name)]
            : [],
    );
const sources = [...walk(path.join(ROOT, 'cloudfunctions')), ...walk(path.join(ROOT, 'tools/test'))].map((f) =>
  fs.readFileSync(f, 'utf8'),
);
const refs = (name) =>
  sources.reduce((n, s) => n + (s.match(new RegExp('(?<![\\w$])' + name + '(?![\\w$])', 'g')) || []).length, 0);

test('P3-3 INTERNAL_ACTIONS 与 verifyAndMarkPaid 只有“定义+导出”两处引用', () => {
  assert.ok(Array.isArray(lib('auth').INTERNAL_ACTIONS));
  assert.equal(typeof lib('orders').verifyAndMarkPaid, 'function');
  assert.equal(refs('INTERNAL_ACTIONS'), 2);
  assert.equal(refs('verifyAndMarkPaid'), 2);
});

test('P3-3 INTERNAL_SOURCE 没有测试与路由表 INTERNAL 核对；清单之外的内部 action 告警来源记为 unknown', async () => {
  const testSrc = walk(path.join(ROOT, 'tools/test'))
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n');
  assert.ok(!/INTERNAL_SOURCE/.test(testSrc), '已有测试核对 INTERNAL_SOURCE（问题已修复）');
  const auth = lib('auth');
  const { mock } = require('./env');
  mock.__reset();
  const saved = process.env.INTERNAL_KEY;
  const quiet = console.error;
  console.error = () => {};
  try {
    process.env.INTERNAL_KEY = 'Zq8vR2mXw4Lp9TnB6yHc3KdF7sJg1VaE';
    // 假设新增了一个内部入口 __newWorker 却漏改 INTERNAL_SOURCE：被拒时告警来源只能写 unknown
    const r = await auth.checkInternalCall({ action: '__newWorker', internalKey: 'wrong' }, '', '');
    assert.equal(r.ok, false);
    const doc = (await mock.database().collection('counters').doc('internal-auth-alert').get()).data;
    assert.equal(doc.source, 'unknown');
  } finally {
    console.error = quiet;
    if (saved === undefined) delete process.env.INTERNAL_KEY;
    else process.env.INTERNAL_KEY = saved;
  }
});
