// 前端静态门禁（评审4-UI）：check-frontend.cjs 与 tools/test/ui4-gates.test.js 共用。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../miniprogram');
const files = (dir) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((d) => (d.isDirectory() ? files(path.join(dir, d.name)) : [path.join(dir, d.name)]));
const TAG = (name) => new RegExp('<(' + name + ')\\b(?:[^<>"\']|"[^"]*"|\'[^\']*\')*>', 'g');

/** P3-7：输入框（input/textarea）必须有读屏名称：aria-label 或 placeholder */
function unlabeledInputs(root = ROOT) {
  const out = [];
  for (const file of files(root).filter((f) => f.endsWith('.wxml'))) {
    const code = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    for (const m of code.matchAll(TAG('input|textarea'))) {
      if (!/\saria-label="[^"]+"/.test(m[0]) && !/\splaceholder="[^"]+"/.test(m[0])) {
        out.push(path.relative(root, file) + ':' + code.slice(0, m.index).split('\n').length);
      }
    }
  }
  return out;
}

/** P3-14：界面文案统一。整页重试用“重新加载”、失败条用“点这里重试”；接龙人数用“X 人已接龙”、倒计时用“距截团”；“没拿到：”用全角冒号 */
const COPY_RULES = [
  [/再试一次/, '整页重试按钮统一写“重新加载”'],
  [/点这里再试/, '失败条统一写“点这里重试”'],
  [/ · 重试</, '失败条统一写“· 点这里重试”'],
  [/没拿到，/, '“没拿到”后统一用全角冒号'],
  [/\}\} 人接龙/, '接龙人数统一写“X 人已接龙”'],
  [/还剩 \{\{item\.cd\}\}/, '团购倒计时统一写“距截团”'],
];
function copyIssues(root = ROOT) {
  const out = [];
  for (const file of files(root).filter((f) => f.endsWith('.wxml'))) {
    const code = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    code.split('\n').forEach((line, i) => {
      for (const [re, why] of COPY_RULES) if (re.test(line)) out.push(path.relative(root, file) + ':' + (i + 1) + ' ' + why);
    });
  }
  return out;
}

/**
 * P3-9：手写字体子集要收的字。build-assets.mjs --fonts-only 与下面的覆盖门禁共用这一个口径：
 * miniprogram 下 wxml/js 去掉注释后的全角字符（含中文）+ 数字、常用符号与英文字母。
 * 去注释只为不把注释里的字打进字体（包体更小）；界面上实际显示的字都在代码正文里。
 */
const BASE_CHARS = '0123456789¥.:-–—~·×+→›«»%/ ,，。！？、（）()「」ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const stripComments = (code, ext) =>
  ext === '.wxml'
    ? code.replace(/<!--[\s\S]*?-->/g, '')
    : code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/(?!\/)[^\n]*/gm, '$1');
function handFontChars(root = ROOT) {
  const chars = new Set(BASE_CHARS);
  for (const file of files(root).filter((f) => /\.(wxml|js)$/.test(f) && !/styles[\\/]hand-font\.js$/.test(f))) {
    for (const c of stripComments(fs.readFileSync(file, 'utf8'), path.extname(file))) if (/[\u3000-\u9fff\uff00-\uffef]/.test(c)) chars.add(c);
  }
  return chars;
}

/** 读 WOFF2（styles/hand-font.js 里的 Data URL）的 cmap，返回收录的 Unicode 码位集合。cmap 在 WOFF2 里不做变换，用内置 brotli 解压即可 */
function woff2Codepoints(buf) {
  const zlib = require('zlib');
  if (buf.toString('latin1', 0, 4) !== 'wOF2') throw new Error('不是 WOFF2');
  const numTables = buf.readUInt16BE(12);
  let o = 48;
  const base128 = () => { let v = 0; for (let i = 0; i < 5; i++) { const b = buf[o++]; v = v * 128 + (b & 0x7f); if (!(b & 0x80)) return v; } throw new Error('坏的 UIntBase128'); };
  const KNOWN = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill'];
  let at = 0, cmap = null;
  for (let i = 0; i < numTables; i++) {
    const flags = buf[o++];
    let tag = KNOWN[flags & 0x3f];
    if ((flags & 0x3f) === 63) { tag = buf.toString('latin1', o, o + 4); o += 4; }
    const orig = base128(), ver = (flags >> 6) & 3;
    const transformed = tag === 'glyf' || tag === 'loca' ? ver !== 3 : ver !== 0;
    const len = transformed ? base128() : orig;
    if (tag === 'cmap') cmap = [at, len];
    at += len;
  }
  if (!cmap) throw new Error('没有 cmap');
  const data = zlib.brotliDecompressSync(buf.subarray(o, o + buf.readUInt32BE(20)));
  const t = data.subarray(cmap[0], cmap[0] + cmap[1]), out = new Set();
  for (let i = 0, n = t.readUInt16BE(2); i < n; i++) {
    const sub = t.subarray(t.readUInt32BE(4 + i * 8 + 4)), fmt = sub.readUInt16BE(0);
    if (fmt === 4) {
      const seg = sub.readUInt16BE(6) / 2;
      for (let k = 0; k < seg; k++) {
        const end = sub.readUInt16BE(14 + k * 2), start = sub.readUInt16BE(16 + seg * 2 + k * 2);
        const delta = sub.readInt16BE(16 + seg * 4 + k * 2), roOff = 16 + seg * 6 + k * 2, ro = sub.readUInt16BE(roOff);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          const g = ro ? sub.readUInt16BE(roOff + ro + (c - start) * 2) : (c + delta) & 0xffff;
          if (g) out.add(c);
        }
      }
    } else if (fmt === 12) {
      for (let k = 0, m = sub.readUInt32BE(12); k < m; k++) {
        const b = 16 + k * 12;
        for (let c = sub.readUInt32BE(b); c <= sub.readUInt32BE(b + 4); c++) out.add(c);
      }
    }
  }
  return out;
}
/** 子集里缺的字（应为空：新增文案后要运行 node tools/build-assets.mjs --fonts-only） */
function missingHandGlyphs(root = ROOT) {
  const src = fs.readFileSync(path.join(root, 'styles/hand-font.js'), 'utf8');
  const cps = woff2Codepoints(Buffer.from(src.match(/base64,([A-Za-z0-9+/=]+)/)[1], 'base64'));
  const lacks = (src.match(/^\/\/ 原字体没有的字（回退楷体）：(.*)$/m) || [])[1] || '';
  return [...handFontChars(root)].filter((c) => c.trim() && !cps.has(c.codePointAt(0)) && !lacks.includes(c));
}

module.exports = { ROOT, files, unlabeledInputs, copyIssues, handFontChars, woff2Codepoints, missingHandGlyphs };
