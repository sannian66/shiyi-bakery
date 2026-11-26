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

module.exports = { ROOT, files, unlabeledInputs, copyIssues };
