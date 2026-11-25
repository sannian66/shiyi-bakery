// 从店主原图 miniprogram/images/hero.png 派生首页左上角小 logo：miniprogram/images/hero-logo.png。
// 只读原图，不覆盖。首页显示框 46×48rpx（aspectFit），按约 3 倍高度 144px 输出，大屏手机也清晰。
//   cd tools && npm ci && node build-hero-logo.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const images = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../miniprogram/images');
const info = await sharp(path.join(images, 'hero.png'))
  .resize({ height: 144, fit: 'inside', kernel: 'lanczos3' })
  .png({ palette: true, quality: 100, effort: 10, compressionLevel: 9 })
  .toFile(path.join(images, 'hero-logo.png'));
console.log(`hero-logo.png ${info.width}×${info.height}，${(info.size / 1024).toFixed(1)}KB`);
