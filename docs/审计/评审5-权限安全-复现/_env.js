// 评审5 权限安全复现脚本公用样板：复用仓库的内存 SDK（tools/test/helpers.js），不改业务代码。
// 每个 *.test.js 「通过 = 问题仍然存在」；修复后对应用例应失败，届时请把它改写成回归用例放进 tools/test/。
'use strict';
const path = require('path');
const helpers = require(path.join(__dirname, '../../../tools/test/helpers.js'));
const ROOT = helpers.ROOT;
const req = (p) => require(path.join(ROOT, p));
const db = () => helpers.mock.database();
const put = (c, id, data) => db().collection(c).doc(id).set({ data });
const read = async (c, id) => {
  try {
    return (await db().collection(c).doc(id).get()).data;
  } catch (_) {
    return null;
  }
};
const as = (openid, source) => {
  helpers.mock.__state.openid = openid;
  helpers.mock.__state.source = source;
};
module.exports = { ...helpers, req, db, put, read, as };
