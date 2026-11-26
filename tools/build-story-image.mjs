// 从店主原图 miniprogram/images/story.jpg 派生品牌故事页用图：miniprogram/images/story-1080.jpg。
// 只读原图，不覆盖；原图在 project.config.json 的 packOptions.ignore 中排除、不进包。
// 故事页图片宽约 686rpx，3 倍屏约 1030 物理像素：导出 1080px 宽，图上文字在 3x 屏不糊（评审5-UI P3-11；
// 评审4-UI P3-11 时为 750px）。仍须在包内单图 100KB 预算内（check-frontend 校验）。
//   cd tools && npm ci && node build-story-image.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const images = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../miniprogram/images');
const info = await sharp(path.join(images, 'story.jpg'))
  .resize({ width: 1080, withoutEnlargement: true, kernel: 'lanczos3' })
  .jpeg({ quality: 80, mozjpeg: true, progressive: true })
  .toFile(path.join(images, 'story-1080.jpg'));
console.log(`story-1080.jpg ${info.width}×${info.height}，${(info.size / 1024).toFixed(1)}KB`);
