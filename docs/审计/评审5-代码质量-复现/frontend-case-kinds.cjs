// 粗分类 tools/check-frontend.cjs 的 test(name, fn) 用例：
// 行为型 = 用例体里加载页面/组件/工具模块并调用（harness、loadPage、launchApp、require 小程序 utils 后调用）；
// 文本型 = 用例体只对源码/WXML/WXSS 文本做正则或 includes 断言。启发式，仅作量级参考。
const fs = require('fs');
const path = require('path');
const s = fs.readFileSync(path.join(__dirname, '../../../tools/check-frontend.cjs'), 'utf8');
const starts = [...s.matchAll(/\n\s*(?:await\s+)?test\(\s*\n?\s*(['`])([^'`]+)\1/g)].map((m) => [m.index, m[2]]);
let beh = 0,
  txt = 0,
  other = 0;
const textOnly = [];
starts.forEach(([at, name], i) => {
  const body = s.slice(at, i + 1 < starts.length ? starts[i + 1][0] : s.length);
  const behavior =
    /harness\(|load(Page|Component|App|Module|Util)\w*\(|launchApp|\bpage\.\w+\(|instance\.|\.onLoad\(|\.onShow\(|runPage|mount\(|vm\.run/.test(
      body,
    );
  const text = /\.(test|match|includes)\(|assert\.(match|doesNotMatch)\(/.test(body);
  if (behavior) beh++;
  else if (text) {
    txt++;
    textOnly.push(name);
  } else other++;
});
console.log(`check-frontend 用例 ${starts.length}：行为型 ${beh}，纯文本断言 ${txt}，其他（JSON/包体/结构）${other}`);
console.log(textOnly.map((n) => '  - ' + n).join('\n'));
