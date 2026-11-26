// 从店主原图 miniprogram/images/story.jpg 派生品牌故事页用图：miniprogram/images/story-750.jpg（评审4-UI P3-11）。
// 只读原图，不覆盖；原图在 project.config.json 的 packOptions.ignore 中排除、不进包。
// 故事页图片宽 750rpx（满屏），750px 宽在常见手机上足够；预览大图也用这张。
//   cd tools && npm ci && node build-story-image.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const images = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../miniprogram/images');
const info = await sharp(path.join(images, 'story.jpg'))
  .resize({ width: 750, withoutEnlargement: true, kernel: 'lanczos3' })
  .jpeg({ quality: 82, mozjpeg: true, progressive: true })
  .toFile(path.join(images, 'story-750.jpg'));
console.log(`story-750.jpg ${info.width}×${info.height}，${(info.size / 1024).toFixed(1)}KB`);
