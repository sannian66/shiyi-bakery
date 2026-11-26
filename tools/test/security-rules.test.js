// 评审2 P2-6：数据库/云存储安全规则写进仓库并有覆盖测试；建集合不再静默吞错；部署指南有核对项；店主自检工具。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const mock = require('./mock-sdk');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  return request === 'wx-server-sdk' ? require.resolve('./mock-sdk') : originalResolve.call(this, request, ...args);
};
const common = require('../../cloudfunctions/api/lib/common');

const ROOT = path.join(__dirname, '../..');
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const dbRules = readJson('security-rules/database.rules.json');
const storageRules = readJson('security-rules/storage.rules.json');
const guide = fs.readFileSync(path.join(ROOT, 'docs/上线指南.md'), 'utf8');

test('数据库规则覆盖云函数会创建的每一个集合，且全部 read/write=false', () => {
  const ruled = Object.keys(dbRules.collections).sort();
  assert.deepEqual(
    ruled,
    [...common.COLLECTIONS].sort(),
    '规则文件与 common.COLLECTIONS 一一对应（新增集合要同时加规则）',
  );
  for (const [name, rule] of Object.entries(dbRules.collections)) {
    assert.deepEqual(
      Object.keys(rule).sort(),
      ['read', 'write'],
      name + ' 只有 read/write 两项，不细分出放开的 create/update/delete',
    );
    assert.equal(rule.read, false, name + ' 客户端不可读');
    assert.equal(rule.write, false, name + ' 客户端不可写');
  }
});

test('云函数代码里用到的集合都在清单里（防止新集合漏建、漏设权限）', () => {
  const dir = path.join(ROOT, 'cloudfunctions');
  const files = [];
  const walk = (d) =>
    fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      if (e.name === 'node_modules') return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) files.push(p);
    });
  walk(dir);
  const used = new Set();
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\b(?:C|collection)\(\s*'([a-z_]+)'\s*\)/g)) used.add(m[1]);
  }
  const missing = [...used].filter((n) => !common.COLLECTIONS.includes(n));
  assert.deepEqual(missing, [], '代码用到但没登记的集合');
});

/** 行为测试（fix/eng4，取代源码正则）：在 vm 里调用 utils/upload.js，看实际走的是 api 的 uploadImage，不碰 wx.cloud.uploadFile */
async function uploadGoesThroughApi() {
  const { harness } = require('./mp-harness');
  const h = harness();
  h.wx.compressImage = ({ src, success }) => success({ tempFilePath: src + '.c' });
  h.wx.cloud.CDN = (o) => ({ cdn: o.filePath });
  h.wx.cloud.uploadFile = () => assert.fail('小程序端不得直传云存储');
  h.api((action) => (action === 'uploadImage' ? { fileID: 'cloud://env/products/a_t.jpg' } : {}));
  const ids = await h.load(path.join(ROOT, 'miniprogram/utils/upload.js')).uploadImages(['wxfile://a.jpg'], 'products');
  assert.deepEqual(JSON.parse(JSON.stringify(ids)), ['cloud://env/products/a_t.jpg']);
  const calls = h.calls.filter((c) => c.action === 'uploadImage');
  assert.equal(calls.length, 1, '一张图一次 uploadImage');
  assert.equal(calls[0].params.dir, 'products');
  assert.deepEqual(calls[0].params.file, { cdn: 'wxfile://a.jpg.c' }); // harness 记录的参数已是本 realm 的副本
  assert.ok(calls[0].params.thumb, '商品图带小图');
}

test('云存储规则（评审3 P2-4）：公开读（商品图要给顾客看），小程序端一律不可写，传图走云函数代传', async () => {
  assert.deepEqual(Object.keys(storageRules.rule).sort(), ['read', 'write']);
  assert.equal(storageRules.rule.read, true);
  assert.equal(storageRules.rule.write, false, '顾客与被移除的店员都不能上传或覆盖');
  const upload = fs.readFileSync(path.join(ROOT, 'miniprogram/utils/upload.js'), 'utf8');
  assert.doesNotMatch(upload, /wx\.cloud\.uploadFile/, '小程序端不再直传');
  await uploadGoesThroughApi();
  for (const dir of fs
    .readdirSync(path.join(ROOT, 'miniprogram'), { withFileTypes: true })
    .filter((d) => d.isDirectory())) {
    const walk = (d) =>
      fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.js'))
          assert.doesNotMatch(
            fs.readFileSync(p, 'utf8'),
            /cloud\.uploadFile\(/,
            path.relative(ROOT, p) + ' 不得直传云存储',
          );
      });
    walk(path.join(ROOT, 'miniprogram', dir.name));
  }
});

test('上线指南有逐项设置步骤与部署核对清单，规则内容与文件一致', () => {
  assert.match(guide, /### 数据库与云存储权限/);
  assert.ok(
    guide.includes('security-rules/database.rules.json') && guide.includes('security-rules/storage.rules.json'),
  );
  assert.ok(guide.includes('{ "read": false, "write": false }'));
  assert.ok(
    guide.includes(
      JSON.stringify(storageRules.rule)
        .replace(/,/g, ', ')
        .replace(/:/g, ': ')
        .replace(/^\{/, '{ ')
        .replace(/\}$/, ' }'),
    ),
  );
  const checklist = guide.slice(guide.indexOf('### 数据库与云存储权限'), guide.indexOf('### 用脚本部署云函数'));
  assert.ok((checklist.match(/- \[ \]/g) || []).length >= 4, '核对清单至少 4 项');
  assert.match(checklist, /检查数据库权限/);
  assert.match(checklist, /scope=schema/);
});

test('小程序端自检工具的集合清单与云函数一致；能读到的集合会被列出，拒绝/不存在算通过，其他错误算未确认', async () => {
  const check = require('../../miniprogram/utils/db-check');
  assert.deepEqual([...check.COLLECTIONS].sort(), [...common.COLLECTIONS].sort());
  const behaviour = { orders: 'open', users: 'open', ledger: 'network', errors: 'missing' };
  const fakeDb = () => ({
    collection: (n) => ({
      limit: () => ({
        get: async () => {
          const b = behaviour[n];
          if (b === 'open') return { data: [] };
          if (b === 'network') throw { errMsg: 'request:fail timeout' };
          if (b === 'missing') throw { errCode: -502005, errMsg: 'collection not exists' };
          throw { errCode: -502003, errMsg: 'database permission denied' };
        },
      }),
    }),
  });
  const r = await check.checkDirectAccess(fakeDb);
  assert.deepEqual(r, { open: ['orders', 'users'], unknown: ['ledger'] });
  assert.match(check.summary(r), /2 个集合.*orders、users/);
  assert.match(check.summary({ open: [], unknown: ['ledger'] }), /没能确认/);
  assert.match(check.summary({ open: [], unknown: [] }), /设置正确/);
});

test('建集合：已存在算正常并写版本标记；其他失败写 errors、不写标记，1 分钟后重试', async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    mock.__reset();
    common.resetSecretCache();
    mock.__state.createCollectionHook = (n) =>
      n === 'ledger'
        ? Object.assign(new Error('createCollection:fail -501000 quota exceeded'), { errCode: -501000 })
        : null;
    await common.ensureCollections();
    const store = mock.__store();
    assert.ok(!(store.counters && store.counters.schema), '有集合建失败时不写版本标记');
    const errs = Object.values(store.errors || {});
    assert.equal(errs.length, 1);
    assert.equal(errs[0].scope, 'schema');
    assert.match(errs[0].refId, /ledger/);
    // 冷却期内不重复狂刷 createCollection
    let calls = 0;
    mock.__state.createCollectionHook = () => {
      calls++;
      return null;
    };
    await common.ensureCollections();
    assert.equal(calls, 0, '1 分钟内不重试');
    // 冷却结束后重试：此时其余集合“已存在”（真实报错文案 Table exist），只有 ledger 新建，写入标记
    const realNow = Date.now;
    Date.now = () => realNow() + 61e3;
    try {
      await common.ensureCollections();
    } finally {
      Date.now = realNow;
    }
    assert.equal(calls, common.COLLECTIONS.length);
    assert.ok(mock.__store().counters.schema.version, '全部成功后写标记');
    assert.ok(mock.__store().ledger, 'ledger 已建好');
  } finally {
    console.error = originalError;
    mock.__state.createCollectionHook = null;
    common.resetSecretCache();
  }
});

test('isAlreadyExists 只认“已存在”，权限、配额、网络错误不算', () => {
  assert.equal(
    common.isAlreadyExists({
      errCode: -501001,
      errMsg: 'createCollection:fail -501001 resource system error. [ResourceUnavailable] Table exist.',
    }),
    true,
  );
  assert.equal(common.isAlreadyExists(new Error('collection already exists')), true);
  assert.equal(common.isAlreadyExists({ code: 'DATABASE_COLLECTION_ALREADY_EXIST' }), true);
  assert.equal(common.isAlreadyExists({ errMsg: 'permission denied' }), false);
  assert.equal(common.isAlreadyExists(new Error('timeout')), false);
  assert.equal(common.isAlreadyExists(null), false);
});
