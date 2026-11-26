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

module.exports = { ROOT, files, unlabeledInputs };
