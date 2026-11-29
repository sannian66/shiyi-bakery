// 生成小程序用的手绘素材 PNG + 手写字体子集
//   node tools/build-assets.mjs
//   node tools/build-assets.mjs --fonts-only（只更新固定文案字体，保留现有图片）
//   node tools/build-assets.mjs --images-only（只更新图标和品牌故事图）
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import subsetFont from 'subset-font';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const img = path.join(root, 'miniprogram/images');
const tmp = path.join(root, 'tmp/svg');
const fontsOnly = process.argv.includes('--fonts-only');
if (!fontsOnly) {
  fs.mkdirSync(img, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
}

const run = (script, out) => execFileSync(process.execPath, [path.join(here, 'art', script), out], { stdio: 'inherit' });

// 1. 按页面显示尺寸导出透明 PNG，给整页的品牌故事图留出包内空间。
const jobs = [
  ['logo.mjs', 'logo', 208],
  ['tray.mjs', 'tray', 128],
];
for (const [script, name, width] of fontsOnly ? [] : jobs) {
  const f = path.join(tmp, name + '.svg');
  run(script, f);
  await png(f, path.join(img, name + '.png'), width);
}
if (!fontsOnly) run('icons.mjs', tmp);
const iconWidths = { bread: 256, empty: 256, home: 72 };
for (const name of fontsOnly ? [] : ['dinein', 'pickup', 'mail', 'group', 'order', 'shop', 'manage', 'contact', 'address', 'empty', 'bread', 'upload', 'home', 'stats']) {
  await png(path.join(tmp, name + '.svg'), path.join(img, name + '.png'), iconWidths[name] || 128);
}
if (!fontsOnly) {
  await sharp(path.join(here, 'art/story-original.jpg'))
    .resize({ width: 900, withoutEnlargement: true })
    .jpeg({ quality: 75, mozjpeg: true })
    .toFile(path.join(img, 'story.jpg'));
}

async function png(src, out, width) {
  await sharp(src, { density: 144 })
    .resize({ width })
    .png({ palette: true, colours: 64, dither: 0, effort: 10, compressionLevel: 9 })
    .toFile(out);
}

// 2. 手写字体子集：只包含 .hand / .num / price 等用到的固定文字和数字
const fontSrc = path.join(here, 'fonts-src/LongCang-Regular.ttf');
if (!process.argv.includes('--images-only') && !fs.existsSync(fontSrc)) {
  console.warn('⚠ 没有找到 tools/fonts-src/LongCang-Regular.ttf，跳过字体子集。先运行 sh tools/fetch-fonts.sh');
} else if (!process.argv.includes('--images-only')) {
  // 扫描所有 wxml/js 里的中文 + 常用字符（手写体只用于固定标题，动态商品名不使用手写体）
  const chars = new Set('0123456789¥.:-–—~·×+→›«»%/ ,，。！？、（）()「」');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(wxml|js)$/.test(e.name)) for (const c of fs.readFileSync(p, 'utf8')) if (/[　-鿿＀-￯]/.test(c)) chars.add(c);
  });
  walk(path.join(root, 'miniprogram'));
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'.split('').forEach((c) => chars.add(c));
  const text = [...chars].join('');
  const woff2 = await subsetFont(fs.readFileSync(fontSrc), text, { targetFormat: 'woff2' });
  const b64 = woff2.toString('base64');
  fs.writeFileSync(path.join(root, 'miniprogram/styles/font.wxss'),
    `/* 自动生成：tools/build-assets.mjs —— 龙藏体 Long Cang（SIL OFL 1.1）子集，${chars.size} 字 */\n` +
    `@font-face { font-family: "ShiyiHand"; src: url("data:font/woff2;base64,${b64}") format("woff2"); font-display: swap; }\n`);
  console.log(`字体子集：${chars.size} 字，${(woff2.length / 1024).toFixed(1)} KB`);
}

const total = fs.readdirSync(img).reduce((s, f) => s + fs.statSync(path.join(img, f)).size, 0);
console.log(`图片：${fs.readdirSync(img).length} 张，共 ${(total / 1024).toFixed(0)} KB`);
