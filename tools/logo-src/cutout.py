# 把店主给的 logo 原图（白底 JPG）抠成透明背景的 miniprogram/images/hero.png
#   python3 tools/logo-src/cutout.py
# 只去掉「和图片四边连通的白」：女孩的白衣服、脸这些被墨线围住的白色会保留。
import os
from PIL import Image, ImageDraw, ImageChops, ImageFilter, ImageOps

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, 'logo-original.jpg')
OUT = os.path.abspath(os.path.join(HERE, '../../miniprogram/images/hero.png'))
# 原图里底部「十一的面包」字样单独占一条，裁掉（页面顶部店招已经有店名）
CUT_BOTTOM = 714          # 基于原图裁出来的 754×868 图；换原图时要重新量
INK_MIN = 244             # 最小通道 >= 这个值算白底
SENT = (255, 0, 255)

im = Image.open(SRC).convert('RGB')
w, h = im.size
work = im.copy()
for pt in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1),
           (w // 2, 0), (0, h // 2), (w - 1, h // 2), (w // 2, h - 1)]:
    ImageDraw.floodfill(work, pt, SENT, thresh=24)

diff = ImageChops.difference(work, Image.new('RGB', (w, h), SENT)).convert('L')
bg = diff.point(lambda v: 255 if v < 8 else 0)

r, g, b = im.split()
minrgb = ImageChops.darker(ImageChops.darker(r, g), b)
nearwhite = minrgb.point(lambda v: 255 if v >= INK_MIN else 0)
bg = ImageChops.lighter(bg, ImageChops.multiply(bg.filter(ImageFilter.MaxFilter(5)), nearwhite))

alpha = ImageChops.invert(bg)
alpha = alpha.filter(ImageFilter.MinFilter(3))       # 往画里收 1px，去掉灰白描边
alpha = alpha.filter(ImageFilter.GaussianBlur(0.7))  # 边缘柔化

bbox = alpha.point(lambda v: 255 if v > 10 else 0).getbbox()
print('content bbox', bbox)
m = 14
bbox = (max(0, bbox[0] - m), max(0, bbox[1] - m), min(w, bbox[2] + m), min(h, bbox[3] + m))
im, alpha = im.crop(bbox), alpha.crop(bbox)
print('cropped', im.size)

im = im.crop((0, 0, im.size[0], CUT_BOTTOM))
alpha = alpha.crop((0, 0, alpha.size[0], CUT_BOTTOM))
box = alpha.point(lambda v: 255 if v > 10 else 0).getbbox()
im = im.crop(box)
alpha = alpha.crop(box)

out = im.convert('RGBA')
out.putalpha(alpha)
# 保留原版店标四周的透明留白，按首页 46×48rpx 导出。
out = ImageOps.expand(out, border=(16, 14, 16, 16), fill=(255, 255, 255, 0))
out.thumbnail((112, 132), Image.Resampling.LANCZOS)
out.save(OUT, optimize=True)
print('saved', OUT, out.size)
