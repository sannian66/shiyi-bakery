// 生成小程序用的手绘素材 PNG + 手写字体子集
//   node tools/build-assets.mjs
//   node tools/build-assets.mjs --fonts-only（只更新固定文案字体，保留现有图片）
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import subsetFont from 'subset-font';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const img = path.join(root, 'miniprogram/images');
const adminImg = path.join(root, 'miniprogram/admin/images');
const ADMIN_ONLY = ['upload', 'stats'];
const tmp = path.join(root, 'tmp/svg');
const fontsOnly = process.argv.includes('--fonts-only');
if (!fontsOnly) {
  fs.mkdirSync(img, { recursive: true });
  fs.mkdirSync(adminImg, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
}

const run = (script, out) =>
  execFileSync(process.execPath, [path.join(here, 'art', script), out], { stdio: 'inherit' });

// 1. SVG → PNG（砍掉透明边）。宽度按最大显示尺寸 ×3 屏导出（评审5-UI P3-10）：图标显示 ≤110rpx ≈ 60pt → 180px，
//    “我的”页 logo 130rpx → 220px；bread（商品占位、详情大图兜底）与 empty（空态 240rpx）保留 320px。
//    上限由 tools/frontend-gates.cjs 的 ICON_MAX_PX 门禁校验
const ICON_PX = 180;
const jobs = [
  ['logo.mjs', 'logo', 220],
  ['tray.mjs', 'tray', ICON_PX],
];
for (const [script, name, width] of fontsOnly ? [] : jobs) {
  const f = path.join(tmp, name + '.svg');
  run(script, f);
  await png(f, path.join(img, name + '.png'), width);
}
if (!fontsOnly) run('icons.mjs', tmp);
for (const name of fontsOnly
  ? []
  : [
      'dinein',
      'pickup',
      'mail',
      'group',
      'order',
      'shop',
      'manage',
      'contact',
      'address',
      'empty',
      'bread',
      'upload',
      'home',
      'stats',
    ]) {
  // 只给后台用的图放进 admin 分包（评审4-UI P3-11），不占主包
  const dir = ADMIN_ONLY.includes(name) ? adminImg : img;
  await png(
    path.join(tmp, name + '.svg'),
    path.join(dir, name + '.png'),
    ['empty', 'bread'].includes(name) ? 320 : ICON_PX,
  );
}

async function png(src, out, width) {
  await sharp(src, { density: 72 * (width / Number(fs.readFileSync(src, 'utf8').match(/width="(\d+)"/)[1])) })
    .resize({ width })
    .png({ palette: true, quality: 85, effort: 10, compressionLevel: 9 })
    .toFile(out);
}

// 2. 手写字体子集：只包含 .hand / .num / price 等用到的固定文字和数字
const fontSrc = path.join(here, 'fonts-src/LongCang-Regular.ttf');
if (!fs.existsSync(fontSrc)) {
  console.warn('⚠ 没有找到 tools/fonts-src/LongCang-Regular.ttf，跳过字体子集。先运行 sh tools/fetch-fonts.sh');
} else {
  // 收字口径与 check-frontend 的字形覆盖门禁共用 tools/frontend-gates.cjs（评审4-UI P3-9）：
  // wxml/js 去注释后的全角字符 + 数字、常用符号与英文字母（手写体只用于固定标题，动态商品名不使用手写体）
  const gates = createRequire(import.meta.url)('./frontend-gates.cjs');
  const chars = gates.handFontChars();
  const text = [...chars].join('');
  const woff2 = await subsetFont(fs.readFileSync(fontSrc), text, { targetFormat: 'woff2' });
  const b64 = woff2.toString('base64');
  // 原字体本身没有的字（多为符号）记在文件头，门禁据此不把它们算作“子集过期”
  const got = gates.woff2Codepoints(woff2);
  const lacks = [...chars].filter((c) => c.trim() && !got.has(c.codePointAt(0))).join('');
  // 不再内联进 app.wxss（评审2-UI #10）：写成 JS 模块，由 utils/font.js 启动时 wx.loadFontFace 全局加载一次
  fs.writeFileSync(
    path.join(root, 'miniprogram/styles/hand-font.js'),
    `// 自动生成：tools/build-assets.mjs —— 龙藏体 Long Cang（SIL OFL 1.1）子集，${chars.size} 字。\n` +
      `// 原字体没有的字（回退楷体）：${lacks}\n` +
      `// 由 utils/font.js 在启动时用 wx.loadFontFace 全局加载一次，不再内联进 app.wxss（评审2-UI #10）\n` +
      // 按 Prettier 的换行写出（超长字符串单独一行），生成后不必再格式化即可过 format:check
      `/* eslint-disable max-len -- 生成的字体数据，单行 base64 */\n` +
      `module.exports =\n  'data:font/woff2;base64,${b64}';\n`,
  );
  // 同一份子集另存为 woff2 文件（评审5-UI P3-10），供店主上传云存储后填 config.HAND_FONT_URL；outputs/ 不入库
  fs.mkdirSync(path.join(root, 'outputs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'outputs/hand-font.woff2'), woff2);
  console.log(`字体子集：${chars.size} 字，${(woff2.length / 1024).toFixed(1)} KB（另存 outputs/hand-font.woff2）`);
}

const total = fs.readdirSync(img).reduce((s, f) => s + fs.statSync(path.join(img, f)).size, 0);
console.log(`图片：${fs.readdirSync(img).length} 张，共 ${(total / 1024).toFixed(0)} KB`);
