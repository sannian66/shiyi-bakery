import { svg, ink, wash } from './kit.mjs';
import fs from 'node:fs';
// Logo：两根竖立的法棍拼成「11」+ 一缕热气
const W = 200,
  H = 200;
function baguette(x, y, h, seed) {
  const w = 30;
  const body = `M${x},${y + 14} C${x},${y - 2} ${x + w},${y - 2} ${x + w},${y + 14} L${x + w},${y + h - 14} C${x + w},${y + h + 2} ${x},${y + h + 2} ${x},${y + h - 14}Z`;
  let s = wash(body, '#d29455');
  // 割口
  let cuts = '',
    cutsFill = '';
  for (let i = 0; i < 4; i++) {
    const cy = y + 26 + i * ((h - 44) / 3.2);
    cutsFill += `M${x + 7},${cy + 8} q8,-12 17,-10 l-1,6 q-8,0 -14,8Z `;
    cuts += `M${x + 7},${cy + 8} q8,-12 17,-10 `;
  }
  s += wash(cutsFill, '#f4d89f', { opacity: 0.95 });
  s += ink(body, { w: 2.6, seed });
  s += ink(cuts, { w: 1.6, seed: seed + 1 });
  return s;
}
let b = '';
b += `<g transform="rotate(-6 100 110)">${baguette(52, 44, 128, 3)}</g>`;
b += `<g transform="rotate(5 100 110)">${baguette(112, 34, 138, 9)}</g>`;
b += ink('M74,30 q-8,-8 0,-16 q8,-8 0,-16 M140,20 q-8,-8 0,-14', { w: 1.6, color: '#9a8c7c' });
fs.writeFileSync(process.argv[2], svg(W, H, b));
