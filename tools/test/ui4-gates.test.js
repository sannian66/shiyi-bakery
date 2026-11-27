// 评审4-UI 静态门禁的回归：门禁本身能发现问题（用临时目录造反例），当前代码通过。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gates = require('../frontend-gates.cjs');

const tmp = (filesMap) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui4-gate-'));
  for (const [rel, body] of Object.entries(filesMap)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
};

test('P3-7 输入框读屏名称门禁：没有 aria-label/placeholder 的输入框被拦下，当前代码全部通过', () => {
  const dir = tmp({
    'a/a.wxml':
      '<view><text class="field-label">邮费</text><input value="{{x}}" bindinput="on" />\n' +
      '<input aria-label="说明" />\n<textarea placeholder="备注"></textarea><!-- <input /> --></view>',
  });
  assert.deepEqual(gates.unlabeledInputs(dir), ['a/a.wxml:1']);
  assert.deepEqual(gates.unlabeledInputs(), []);
});

test('P3-8 资金页“查看订单”是 .op 链接（88rpx 热区），回首页书签保持不压卡片内容的取舍', () => {
  const read = (rel) => fs.readFileSync(path.join(gates.ROOT, rel), 'utf8');
  // 评审5 P2-2 起资金页有三处“查看订单”（需要处理的退款、结案后微信仍成功、需要核实的付款），每一处都必须是 .op 链接
  const w = read('admin/finance/finance.wxml');
  const links = (w.match(/class="op" [^>]*bindtap="openOrder"[^>]*>查看订单 ›/g) || []).length;
  assert.equal(links, 3);
  assert.equal(links, (w.match(/查看订单/g) || []).length);
  assert.ok(
    /right: calc\(54rpx - var\(--gutter, 32rpx\) - var\(--sp-4, 32rpx\)\)/.test(
      read('components/home-btn/home-btn.wxss'),
    ),
  );
});

test('P3-10 动态桌名印章不用手写字体：.stamp.dyn 改系统字体，所有显示 tableName 的印章都带 dyn', () => {
  const css = fs.readFileSync(path.join(gates.ROOT, 'app.wxss'), 'utf8');
  const dyn = (css.match(/\.stamp\.dyn \{([^}]*)\}/) || [])[1] || '';
  assert.ok(/PingFang SC/.test(dyn) && !/ShiyiHand/.test(dyn));
  let n = 0;
  for (const file of gates.files(gates.ROOT).filter((f) => f.endsWith('.wxml'))) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/<text[^>]*class="([^"]*)"[^>]*>\{\{[^}]*tableName/g)) {
      n++;
      if (/\bstamp\b/.test(m[1])) assert.ok(/\bdyn\b/.test(m[1]), path.relative(gates.ROOT, file) + ': 桌名印章缺 dyn');
    }
  }
  assert.ok(n >= 5);
});

test('P3-14 文案统一门禁：旧写法被拦下，当前代码全部通过', () => {
  const dir = tmp({
    'a/a.wxml':
      '<view>再试一次</view>\n<view>订单没刷新成功 · 点这里再试</view>\n' +
      '<text>{{n}} 人接龙</text>\n<text>{{n}} 人已接龙</text>\n<empty text="菜单没拿到，{{e}}"/>\n' +
      '<text class="chip">还剩 {{item.cd}}</text>\n<text>余额没拿到 · 重试</text>',
  });
  assert.deepEqual(
    gates.copyIssues(dir).map((x) => x.split(' ')[0]),
    ['a/a.wxml:1', 'a/a.wxml:2', 'a/a.wxml:3', 'a/a.wxml:5', 'a/a.wxml:6', 'a/a.wxml:7'],
  );
  assert.deepEqual(gates.copyIssues(), []);
});

test('P3-9 手写字体覆盖门禁：读 WOFF2 cmap，新增文案缺字被拦下；原字体没有的符号按文件头豁免；注释里的字不收', () => {
  const font = fs.readFileSync(path.join(gates.ROOT, 'styles/hand-font.js'), 'utf8');
  const cps = gates.woff2Codepoints(Buffer.from(font.match(/base64,([A-Za-z0-9+/=]+)/)[1], 'base64'));
  assert.ok(cps.has('私'.codePointAt(0)), '“隐私保护提示”的“私”已收进子集');
  assert.ok(cps.size > 500);
  assert.throws(() => gates.woff2Codepoints(Buffer.from('nope')), /WOFF2/);
  const dir = tmp({
    'styles/hand-font.js': font,
    'a/a.wxml': '<view class="hand">隐私</view><!-- 注释里的字不收：鑫 -->',
    'a/a.js': "const t = '饕'; // 注释：鬣\n/* 块注释：麤 */",
  });
  assert.deepEqual(gates.missingHandGlyphs(dir), ['饕']);
  assert.ok(
    !gates.handFontChars(dir).has('鑫') && !gates.handFontChars(dir).has('鬣') && !gates.handFontChars(dir).has('麤'),
  );
  assert.deepEqual(gates.missingHandGlyphs(), []);
});

test('P3-11 包体预算门禁：按分包与 packOptions.ignore 计算，超预算的主包/分包/单图被拦下；当前代码在预算内', () => {
  const big = 'x'.repeat(3000);
  const dir = tmp({
    'project.config.json': JSON.stringify({ packOptions: { ignore: [{ type: 'file', value: 'images/raw.jpg' }] } }),
    'mp/app.json': JSON.stringify({ pages: ['p/p'], subPackages: [{ root: 'admin', pages: ['a/a'] }] }),
    'mp/p/p.js': big,
    'mp/images/raw.jpg': big + big,
    'mp/images/a.png': big,
    'mp/admin/a/a.js': big + big,
  });
  const s = gates.packageSizes(path.join(dir, 'mp'));
  assert.equal(s.subs.admin, 6000);
  assert.ok(!s.images.some(([r]) => r === 'images/raw.jpg'), '排除的原图不计入');
  assert.deepEqual(
    gates.packageIssues(path.join(dir, 'mp'), { main: 1000, sub: 5000, image: 2000 }).map((x) => x.split(' ')[0]),
    ['主包', '分包', 'images/a.png'],
  );
  assert.deepEqual(gates.packageIssues(path.join(dir, 'mp'), { main: 1e6, sub: 1e6, image: 1e6 }), []);
  assert.deepEqual(gates.packageIssues(), []);
});

test('P3-11 品牌故事默认图换成包内压缩图，云端默认值/旧设置里的原图路径也映射过去', async () => {
  const { harness } = require('./mp-harness');
  const h = harness();
  h.app.refreshSettings = async () => ({ brandStoryImage: '/images/story.jpg' });
  const p = h.page('pages/story/story');
  await p.onLoad();
  assert.equal(p.data.image, '/images/story-1080.jpg');
  assert.equal(p.data.canPreview, false);
  h.app.refreshSettings = async () => ({ brandStoryImage: 'cloud://env/s.jpg' });
  await p.onLoad();
  assert.equal(p.data.image, 'cloud://env/s.jpg');
});
