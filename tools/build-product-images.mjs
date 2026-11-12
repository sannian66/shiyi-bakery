// 把 tools/art/products.mjs 画好的商品占位图导出成 JPG
//   node tools/build-product-images.mjs
// 输出：tmp/products/<名字>.jpg（800×800，约 40–80 KB，可直接当小程序商品图上传）
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const here = path.dirname(fileURLToPath(import.meta.url));
const svgDir = path.join(here, '../tmp/products');
const outDir = path.join(here, '../tmp/products/jpg');
fs.mkdirSync(svgDir, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });

execFileSync(process.execPath, [path.join(here, 'art/products.mjs'), svgDir], { stdio: 'inherit' });

for (const f of fs.readdirSync(svgDir).filter((n) => n.endsWith('.svg'))) {
  const name = f.replace(/\.svg$/, '');
  const out = path.join(outDir, name + '.jpg');
  await sharp(path.join(svgDir, f), { density: 300 })
    .resize(800, 800, { fit: 'contain', background: '#f6f1e8' })
    .flatten({ background: '#f6f1e8' })
    .jpeg({ quality: 88, mozjpeg: true })
    .toFile(out);
  console.log(name, (fs.statSync(out).size / 1024).toFixed(0) + ' KB');
}
console.log('输出目录：' + path.relative(process.cwd(), outDir));
