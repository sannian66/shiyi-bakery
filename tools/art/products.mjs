// 商品占位插画：给每个面包画一张正方形的手绘「商品图」
// 生成 SVG：node tools/art/products.mjs tmp/products
// 再转 PNG：node tools/build-product-images.mjs（输出到 tmp/products/*.jpg）
import fs from 'node:fs';
import path from 'node:path';
import { svg, ink, wash, ellipseD } from './kit.mjs';

const W = 560,
  H = 560;
const PAPER = '#f6f1e8';

// 背景：纸底 + 一抹水彩 + 桌面阴影
function stage(bg = '#bcd6ee', shadowW = 300) {
  return (
    `<rect width="${W}" height="${H}" fill="${PAPER}"/>` +
    `<g filter="url(#cloud)"><circle cx="${W / 2}" cy="${H * 0.46}" r="${shadowW * 0.78}" fill="${bg}" opacity="0.55"/></g>` +
    wash(ellipseD(W / 2, H * 0.78, shadowW * 0.62, 26), '#b98a5e', { opacity: 0.28 })
  );
}

// 可颂：月牙形 + 横向层纹
function croissant(cx, cy, s) {
  const body =
    'M-74,0 C-80,-14 -66,-22 -54,-18 C-46,-50 -20,-62 0,-62 C20,-62 46,-50 54,-18 ' +
    'C66,-22 80,-14 74,0 C60,8 44,0 30,-6 C14,-12 -14,-12 -30,-6 C-44,0 -60,8 -74,0Z';
  let g = wash(body, '#d99a4e');
  g += wash('M-26,-40 C-10,-54 12,-54 26,-40 C12,-34 -12,-34 -26,-40Z', '#f3cf8a', { opacity: 0.9 });
  g += ink(body, { w: 2.6 });
  g += ink(
    'M-52,-20 C-46,-12 -40,-8 -34,-6 M-30,-50 C-26,-32 -24,-20 -22,-10 M0,-62 C2,-44 2,-26 0,-12 M30,-50 C26,-32 24,-20 22,-10 M52,-20 C46,-12 40,-8 34,-6',
    { w: 1.7 },
  );
  return `<g transform="translate(${cx} ${cy}) scale(${s})">${g}</g>`;
}

// 吐司块：外皮 + 里面浅色的心
function toast(cx, cy, s) {
  const outer =
    'M130,410 C120,372 148,348 182,350 C196,338 230,338 244,350 C280,350 300,378 284,410 L280,470 L134,470Z';
  const inner =
    'M148,414 C142,386 162,368 188,370 C200,362 226,362 236,370 C262,372 274,390 266,414 L264,456 L150,456Z';
  let g = wash(outer, '#e9b36a');
  g += wash(inner, '#f6e0b5', { opacity: 0.95 });
  g += ink(outer, { w: 2.6 });
  g += ink('M150,446 L266,446', { w: 1.2, opacity: 0.5 });
  return `<g transform="translate(${cx - 207 * s} ${cy - 400 * s}) scale(${s})">${g}</g>`;
}

// 肉桂卷：圆盘 + 螺旋线
function cinnamonRoll(cx, cy, r) {
  let g = wash(ellipseD(cx, cy, r, r * 0.96), '#cf9350');
  g += wash(ellipseD(cx, cy - r * 0.1, r * 0.72, r * 0.68), '#e0a967', { opacity: 0.9 });
  g += ink(ellipseD(cx, cy, r, r * 0.96), { w: 2.6 });
  // 螺旋
  const turns = 3.4;
  let d = '';
  for (let i = 0; i <= 220; i++) {
    const t = (i / 220) * turns * Math.PI * 2;
    const rr = r * 0.82 * (1 - i / 260);
    const x = cx + Math.cos(t) * rr,
      y = cy + Math.sin(t) * rr * 0.94;
    d += (i ? ' L' : 'M') + x.toFixed(1) + ',' + y.toFixed(1);
  }
  g += ink(d, { w: 1.7, opacity: 0.85 });
  // 糖霜
  g += wash(
    `M${cx - r * 0.5},${cy - r * 0.55} q${r * 0.4},${-r * 0.2} ${r * 0.9},${r * 0.1} q${-r * 0.5},${r * 0.16} ${-r * 0.9},${-r * 0.1}Z`,
    '#fbf3df',
    { opacity: 0.85 },
  );
  return g;
}

// 可露丽：带竖棱的深色小筒
function canele(cx, cy, w, h) {
  const body = `M${cx - w / 2},${cy + h / 2} C${cx - w / 2 - 6},${cy - h * 0.1} ${cx - w * 0.34},${cy - h * 0.52} ${cx - w * 0.26},${cy - h / 2} L${cx + w * 0.26},${cy - h / 2} C${cx + w * 0.34},${cy - h * 0.52} ${cx + w / 2 + 6},${cy - h * 0.1} ${cx + w / 2},${cy + h / 2}Z`;
  let g = wash(body, '#8a5a34');
  g += wash(
    `M${cx - w * 0.26},${cy - h / 2} L${cx + w * 0.26},${cy - h / 2} C${cx + w * 0.3},${cy - h * 0.4} ${cx - w * 0.3},${cy - h * 0.4} ${cx - w * 0.26},${cy - h / 2}Z`,
    '#5b381f',
    { opacity: 0.95 },
  );
  // 侧面高光，让圆筒有点体积感
  g += wash(
    `M${cx - w * 0.3},${cy - h * 0.3} C${cx - w * 0.34},${cy + h * 0.05} ${cx - w * 0.36},${cy + h * 0.25} ${cx - w * 0.3},${cy + h * 0.4} L${cx - w * 0.16},${cy + h * 0.42} C${cx - w * 0.22},${cy + h * 0.1} ${cx - w * 0.2},${cy - h * 0.12} ${cx - w * 0.14},${cy - h * 0.34}Z`,
    '#b9825a',
    { opacity: 0.6 },
  );
  g += ink(body, { w: 2.6 });
  // 竖棱（跟着筒身微微外鼓）
  const ribs = [-0.32, -0.16, 0, 0.16, 0.32]
    .map(
      (k) =>
        `M${cx + w * k},${cy - h * 0.47} C${cx + w * (k * 1.1)},${cy - h * 0.14} ${cx + w * (k * 1.14)},${cy + h * 0.16} ${cx + w * (k * 1.04)},${cy + h * 0.47}`,
    )
    .join(' ');
  g += ink(ribs, { w: 1.5, opacity: 0.55 });
  // 顶部凹口
  g += ink(`M${cx - w * 0.2},${cy - h * 0.44} q${w * 0.2},${-h * 0.09} ${w * 0.4},0`, { w: 1.4, opacity: 0.7 });
  return g;
}

// 圆面包：半圆 + 割口
function boule(cx, cy, r, c = '#c98a4f') {
  let g = wash(`M${cx - r},${cy} C${cx - r},${cy - r * 1.32} ${cx + r},${cy - r * 1.32} ${cx + r},${cy} Z`, c);
  g += wash(
    `M${cx - r * 0.55},${cy - r * 0.5} C${cx - r * 0.2},${cy - r * 1.1} ${cx + r * 0.2},${cy - r * 1.1} ${cx + r * 0.55},${cy - r * 0.5} Z`,
    '#e0a967',
    { opacity: 0.55 },
  );
  g += ink(`M${cx - r},${cy} C${cx - r},${cy - r * 1.32} ${cx + r},${cy - r * 1.32} ${cx + r},${cy}`, { w: 2.6 });
  g += ink(`M${cx - r},${cy} L${cx + r},${cy}`, { w: 1.8, opacity: 0.5 });
  // 十字割口
  g += ink(
    `M${cx - r * 0.5},${cy - r * 0.52} q${r * 0.5},${-r * 0.42} ${r * 1.0},0 M${cx},${cy - r * 1.02} q${r * 0.06},${r * 0.26} ${r * 0.02},${r * 0.6}`,
    { w: 2.1 },
  );
  // 割口里露出的浅色面
  g += wash(
    `M${cx - r * 0.34},${cy - r * 0.72} C${cx - r * 0.1},${cy - r * 0.92} ${cx + r * 0.12},${cy - r * 0.92} ${cx + r * 0.3},${cy - r * 0.74} C${cx + r * 0.1},${cy - r * 0.66} ${cx - r * 0.12},${cy - r * 0.66} ${cx - r * 0.34},${cy - r * 0.72}Z`,
    '#f6dca8',
    { opacity: 0.8 },
  );
  // 表面撒粉
  g += ink(
    `M${cx - r * 0.62},${cy - r * 0.3} l0.1,0.1 M${cx + r * 0.5},${cy - r * 0.24} l0.1,0.1 M${cx - r * 0.1},${cy - r * 0.32} l0.1,0.1`,
    { w: 1.2, opacity: 0.5 },
  );
  return g;
}

// 杏仁瓦片：几片薄脆叠在一起
function wafers(cx, cy) {
  const chip = (x, y, rot, rx = 118, ry = 44) =>
    `<g transform="translate(${x} ${y}) rotate(${rot})">` +
    wash(ellipseD(0, 0, rx, ry), '#e0b57a') +
    ink(ellipseD(0, 0, rx, ry), { w: 2.4 }) +
    [0, 1, 2]
      .map((i) => wash(ellipseD(-40 + i * 46, -6 + (i % 2) * 14, 22, 9), '#fbf3df', { opacity: 0.75 }))
      .join('') +
    '</g>';
  return chip(cx - 30, cy + 60, -8) + chip(cx + 26, cy + 10, 7) + chip(cx - 16, cy - 46, -3);
}

const pieces = {
  'sea-salt-roll': () => stage('#bcd6ee', 340) + croissant(280, 330, 2.5),
  'milk-toast': () => stage('#f0d8ae', 360) + toast(280, 300, 3.1),
  'cinnamon-roll': () => stage('#bcd6ee', 330) + cinnamonRoll(280, 310, 152),
  canelet: () => stage('#f0d8ae', 300) + canele(280, 330, 250, 210),
  sourdough: () => stage('#bcd6ee', 340) + boule(280, 400, 168),
  'almond-tile': () => stage('#f0d8ae', 330) + wafers(280, 320),
};

const outDir = process.argv[2];
if (!outDir) {
  console.error('用法：node tools/art/products.mjs <输出目录>');
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });
for (const [name, draw] of Object.entries(pieces)) {
  fs.writeFileSync(path.join(outDir, name + '.svg'), svg(W, H, draw()));
}
console.log('已生成：' + Object.keys(pieces).join('、'));
