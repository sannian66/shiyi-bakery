#!/usr/bin/env node
// 把 tools/cloud-shared/ 下的共用代码复制到每个云函数的 shared/ 目录（评审4-code P3-2）。
// 云函数各自独立上传部署、不能跨目录 require，所以副本要提交进仓库；改共用代码只改 tools/cloud-shared/，再运行：
//   node tools/sync-shared.cjs           生成/更新全部副本
//   node tools/sync-shared.cjs --check   只检查副本是否与源文件一致（CI、deploy.sh 用；不一致退出码 1）
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(__dirname, 'cloud-shared');
const FUNCTIONS = ['api', 'payNotify', 'fulfillmentWorker', 'logisticsNotify', 'printBridge'];
const HEADER = '// 自动生成，请勿手改：源文件 tools/cloud-shared/{file}，改完运行 node tools/sync-shared.cjs\n';

/** 返回 [{ target, content }]：每个云函数 shared/ 下应有的文件与内容。 */
function expected() {
  const files = fs
    .readdirSync(SRC)
    .filter((f) => f.endsWith('.js'))
    .sort();
  const out = [];
  for (const fn of FUNCTIONS) {
    for (const file of files) {
      const body = fs.readFileSync(path.join(SRC, file), 'utf8');
      out.push({
        target: path.join(ROOT, 'cloudfunctions', fn, 'shared', file),
        content: HEADER.replace('{file}', file) + body,
      });
    }
  }
  return out;
}

function stale() {
  return expected().filter(
    ({ target, content }) => !fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== content,
  );
}

if (require.main === module) {
  const check = process.argv.includes('--check');
  const bad = stale();
  if (check) {
    if (bad.length) {
      console.error('✗ 云函数共用代码副本与 tools/cloud-shared/ 不一致，请运行 node tools/sync-shared.cjs：');
      for (const { target } of bad) console.error('  · ' + path.relative(ROOT, target));
      process.exit(1);
    }
    console.log('✓ 云函数共用代码副本一致（' + expected().length + ' 份）');
  } else {
    for (const { target, content } of bad) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      console.log('写入 ' + path.relative(ROOT, target));
    }
    if (!bad.length) console.log('副本已是最新');
  }
}
module.exports = { FUNCTIONS, expected, stale };
