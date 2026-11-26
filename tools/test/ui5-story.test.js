// 评审5-UI P2-3 / P3-11 回归：品牌故事默认长图的读屏文字是图上文字的逐句转写（店主换图后不再读默认图的字），
// 上线指南列出替换素材与改写宣传语的待办；包内默认图 1080px 宽、可复制到本地后放大预览。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { harness } = require('./mp-harness');
const { render, find, text, hasClass } = require('./wxml-render');

const srText = (data) => text(find(render('pages/story/story.wxml', data), (n) => hasClass(n, 'sr-only')));

test('P2-3 默认长图：读屏文字逐句转写图上文字（含宣传语原文），不再是与图不符的“每天只烤一炉”', async () => {
  const h = harness();
  h.app.refreshSettings = async () => ({});
  const p = h.page('pages/story/story');
  await p.onLoad();
  const sr = srText(p.data);
  for (const s of [
    '十一是一个快三岁的小姑娘',
    '她从小就是一个小吃货',
    '特别对于可颂更是没有什么抵抗能力',
    '为了让她能吃到最新鲜最健康的面包',
    '老母亲老父亲到处学习、研究',
    '于是就有了这一家“十一的面包”',
    '我们的所有材料都是0添加的',
    '拒绝科技与狠活',
    '所有产品都是纯天然材料，纯手工制作',
    'The best for you',
    '我们希望大家和十一小朋友一样',
    '吃到真正新鲜健康的面包',
    '因为是给家人的，所以我们选择最好的',
  ])
    assert.ok(sr.includes(s), '转写缺：' + s);
  assert.ok(!sr.includes('每天只烤一炉'), '旧替代文字与图片不符');
  // 读屏顺序：图片 aria-label 指向下方文字，不重复念一遍标题
  const img = find(render('pages/story/story.wxml', p.data), (n) => n.tag === 'image');
  assert.match(img.attrs['aria-label'], /图上文字见下方/);
});

test('P2-3 店主换了自己的长图：不读默认图的转写；用图文块时不显示长图与转写', async () => {
  const h = harness();
  h.app.refreshSettings = async () => ({ brandStoryImage: 'cloud://env/shop/own.jpg' });
  const p = h.page('pages/story/story');
  await p.onLoad();
  const sr = srText(p.data);
  assert.ok(!sr.includes('0添加') && sr.includes('详细内容请联系店家'), sr);
  h.app.refreshSettings = async () => ({ brandStoryBlocks: [{ type: 'p', text: '自家烘焙' }] });
  await p.onLoad();
  const root = render('pages/story/story.wxml', p.data);
  assert.equal(
    find(root, (n) => hasClass(n, 'sr-only')),
    null,
  );
  assert.ok(find(root, (n) => n.tag === 'rich-blocks'));
});

test('P2-3 上线指南有“替换素材、改写宣传语”的待办；素材原图仍在、未被覆盖', () => {
  const guide = fs.readFileSync(path.resolve(__dirname, '../../docs/上线指南.md'), 'utf8');
  const sec = guide.slice(guide.indexOf('### 上线前待办：品牌故事素材与宣传语'));
  assert.ok(sec.length > 100, '缺待办小节');
  assert.ok(/- \[ \] \*\*替换品牌故事长图里的人物形象\*\*/.test(sec) && /- \[ \] \*\*改写宣传语\*\*/.test(sec));
  const original = path.resolve(__dirname, '../../miniprogram/images/story.jpg');
  assert.equal(fs.statSync(original).size, 165838, '店主原图 story.jpg 不改');
});

test('P3-11 包内默认图 1080px 宽（3x 屏不糊）且不超单图预算；复制到本地用户目录后可放大预览', async () => {
  const file = path.resolve(__dirname, '../../miniprogram/images/story-1080.jpg');
  const buf = fs.readFileSync(file);
  // JPEG SOF 段读宽度
  let i = 2,
    width = 0;
  while (i < buf.length) {
    const marker = buf[i + 1],
      len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc2) {
      width = buf.readUInt16BE(i + 7);
      break;
    }
    i += 2 + len;
  }
  assert.equal(width, 1080);
  assert.ok(buf.length <= 100 * 1024);

  const h = harness();
  const files = new Map();
  h.wx.env = { USER_DATA_PATH: 'wxfile://usr' };
  h.wx.getFileSystemManager = () => ({
    readFileSync: (p) => {
      if (p !== '/images/story-1080.jpg') throw new Error('no such file');
      return buf;
    },
    writeFileSync: (p, d) => files.set(p, d),
  });
  const previews = [];
  h.wx.previewImage = (r) => previews.push(r.urls[0]);
  h.app.refreshSettings = async () => ({});
  const p = h.page('pages/story/story');
  await p.onLoad();
  assert.equal(p.data.canPreview, true);
  const img = find(render('pages/story/story.wxml', p.data), (n) => n.tag === 'image');
  assert.equal(img.attrs['aria-role'], 'button');
  p.preview();
  p.preview();
  assert.deepEqual(previews, ['wxfile://usr/story-preview.jpg', 'wxfile://usr/story-preview.jpg']);
  assert.equal(files.size, 1, '只复制一次');
  // 复制失败：提示文字已在页面中，不打开空预览
  const h2 = harness();
  h2.wx.env = { USER_DATA_PATH: 'wxfile://usr' };
  h2.wx.getFileSystemManager = () => ({
    readFileSync: () => {
      throw new Error('denied');
    },
    writeFileSync() {},
  });
  h2.wx.previewImage = () => assert.fail('不应预览');
  h2.app.refreshSettings = async () => ({});
  const p2 = h2.page('pages/story/story');
  await p2.onLoad();
  const warn = console.warn;
  console.warn = () => {};
  p2.preview();
  console.warn = warn;
  assert.deepEqual(h2.toasts(), ['这张图暂时不能放大，图上文字已在页面中']);
});
