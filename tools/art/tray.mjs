import { svg, ink, wash, ellipseD } from './kit.mjs';
import fs from 'node:fs';
// 托盘（购物车图标）：木托盘 + 一个小圆面包
let b = '';
b += wash(ellipseD(80, 118, 62, 14), '#b98a5e', { opacity: 0.85 });
b += ink('M18,112 C18,128 142,128 142,112 M18,112 C18,100 142,100 142,112', { w: 2.4 });
b += wash('M50,108 C50,70 110,70 110,108Z', '#d4914e');
b += ink('M50,108 C50,70 110,70 110,108', { w: 2.4 });
b += wash('M66,86 q14,-8 28,0 l-2,6 q-12,-6 -24,0Z', '#f6dca8', { opacity: 0.9 });
b += ink('M66,86 q14,-8 28,0', { w: 1.6 });
fs.writeFileSync(process.argv[2], svg(160, 160, b));
